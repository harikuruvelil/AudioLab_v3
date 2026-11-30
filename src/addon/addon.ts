import type { EngineAction, TapeAudioEngine } from "../audioEngine";
import type { PlaybackState } from "../types";
import {
  endReasonForNextStart,
  RELIABILITY,
  SCHEMA_VERSION,
  type EndReason,
  type ExposureRange,
  type ListenRecord,
  type Mode,
  type Snapshot,
  type StartHow,
  type StemState,
} from "./events";
import { ExposureTracker, type OpenRange } from "./exposure";
import { uuid, sha256Hex } from "./ids";
import { resolveSession, DEFAULT_SESSION_GAP_MIN, type SessionState } from "./session";
import type { ListeningStore, SongEntry } from "./store";
import { gridAt, type Analysis } from "./timeline";

export const APP_VERSION = "3.0.0";

interface PlayState {
  play_id: string;
  track_id: string;
  file_hash: string | null;
  how: StartHow;
  start_position: number;
  started_ms: number;
  paused_ms: number | null;
  ended: boolean;
}

interface Persisted {
  play: PlayState | null;
  range: OpenRange<Snapshot> | null;
}

export interface AddonView {
  mode: Mode;
  stems: StemState | null;
  loop: { start: number; end: number } | null;
  hitsThisPlay: number;
  lastRecordMs: number;
}

export interface AddonOptions {
  now?: () => number;
  sessionGapMin?: number;
  getTrackBlob?: (trackId: string) => Promise<Blob | undefined>;
  win?: Pick<Window, "addEventListener" | "setInterval" | "clearInterval" | "setTimeout" | "clearTimeout">;
  doc?: Pick<Document, "hidden" | "addEventListener">;
}

const COALESCE_MS = 700;

/**
 * The listening logger. Observes the existing engine (never drives it except
 * for stem mode, loops and A/B clips) and writes raw records to IndexedDB
 * first, always, whether or not the PC is reachable.
 */
export class ListeningAddon {
  readonly now: () => number;
  private session: SessionState | null = null;
  private play: PlayState | null = null;
  private lastPlay: PlayState | null = null;
  private intent: { track_id: string; how: StartHow; at: number } | null = null;
  private pauseHint: { by: string; at: number } | null = null;
  private exposure: ExposureTracker<Snapshot>;
  private view: AddonView = {
    mode: "normal",
    stems: null,
    loop: null,
    hitsThisPlay: 0,
    lastRecordMs: 0,
  };
  private listeners = new Set<(view: AddonView) => void>();
  private recordListeners = new Set<(record: ListenRecord) => void>();
  private analyses = new Map<string, Analysis | null>();
  private songs = new Map<string, SongEntry>();
  private coalesce = new Map<string, { timer: number; from: unknown; to: unknown }>();
  private lastState: PlaybackState;
  private heartbeat: number | null = null;
  private loopTimer: number | null = null;
  private variation: Record<string, unknown> | null = null;
  private abTrialId: string | null = null;
  private suppressSeek: string | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private detach: (() => void)[] = [];
  private win: NonNullable<AddonOptions["win"]>;
  private doc: NonNullable<AddonOptions["doc"]>;
  sessionGapMin: number;

  constructor(
    readonly engine: TapeAudioEngine,
    readonly store: ListeningStore,
    private options: AddonOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.sessionGapMin = options.sessionGapMin ?? DEFAULT_SESSION_GAP_MIN;
    this.win = options.win ?? window;
    this.doc = options.doc ?? document;
    this.exposure = new ExposureTracker<Snapshot>((range, snapshot) =>
      this.writeRange(range, snapshot),
    );
    this.lastState = engine.getSnapshot();
  }

  // ---------- lifecycle ----------
  async init() {
    this.session = (await this.store.get<SessionState>("session")) ?? null;
    const gap = await this.store.get<number>("session_gap_min");
    if (typeof gap === "number" && gap > 0) this.sessionGapMin = gap;
    for (const song of await this.store.allSongs()) this.songs.set(song.track_id, song);
    await this.recover();
    this.detach.push(this.engine.onAction((action) => this.onAction(action)));
    const visibility = () => this.onVisibility(!this.doc.hidden);
    const pagehide = () => this.onPageHide();
    const pageshow = () => this.onVisibility(true);
    this.doc.addEventListener("visibilitychange", visibility);
    this.win.addEventListener("pagehide", pagehide);
    this.win.addEventListener("pageshow", pageshow);
    this.detach.push(() => {
      (this.doc as Document).removeEventListener?.("visibilitychange", visibility);
      (this.win as Window).removeEventListener?.("pagehide", pagehide);
      (this.win as Window).removeEventListener?.("pageshow", pageshow);
    });
  }
  dispose() {
    this.detach.forEach((off) => off());
    this.detach = [];
    this.stopHeartbeat();
    this.stopLoopTimer();
  }
  /** Wait for every queued IndexedDB write (tests, pagehide). */
  flush() {
    return this.writeChain;
  }

  /** A page killed while playing leaves an open play/range in kv. Close them, marked estimated. */
  private async recover() {
    const open = await this.store.get<Persisted>("open");
    if (!open) return;
    await this.store.del("open");
    if (open.range) {
      const range = ExposureTracker.recover(open.range);
      if (range) this.writeRange(range, open.range.snapshot);
    }
    if (open.play && !open.play.ended) {
      const snapshot = open.range?.snapshot ?? this.snapshot();
      this.write("event", "play_end", {
        reason: open.play.paused_ms ? "paused_never_resumed" : "app_closed",
        end_position: open.range?.checkpoint_s ?? null,
        end_estimated: true,
        recovered: true,
        started_ms: open.play.started_ms,
      }, { ...snapshot, play_id: open.play.play_id, track_id: open.play.track_id });
      this.lastPlay = { ...open.play, ended: true };
    }
  }

  // ---------- hints from the app (how things happened) ----------
  noteIntent(trackId: string, how: StartHow) {
    this.intent = { track_id: trackId, how, at: this.now() };
  }
  notePauseSource(by: "user" | "lock_screen" | "system") {
    this.pauseHint = { by, at: this.now() };
  }

  // ---------- engine observation ----------
  private onAction(action: EngineAction) {
    const now = this.now();
    const state = this.engine.getSnapshot();
    switch (action.type) {
      case "load": {
        if (this.play && !this.play.ended && this.play.track_id !== action.trackId) {
          const how =
            this.intent?.track_id === action.trackId ? this.intent.how : "unknown";
          this.endPlay(endReasonForNextStart(how), this.lastState.currentTime, now);
        }
        this.setMode("normal", false);
        break;
      }
      case "play": {
        this.checkStalePause(now);
        if (!this.play || this.play.ended || this.play.track_id !== state.trackId) {
          this.startPlay(state, action.position, now);
        } else {
          const pausedFor = this.play.paused_ms ? (now - this.play.paused_ms) / 1000 : null;
          this.play.paused_ms = null;
          this.write("event", "resume", { position: action.position, paused_for_s: pausedFor });
        }
        this.exposure.start(action.position, now, this.snapshot(action.position), this.doc.hidden);
        this.startHeartbeat();
        this.persistOpen();
        break;
      }
      case "pause": {
        this.exposure.close(action.position, now, "pause");
        const hint = this.pauseHint && now - this.pauseHint.at < 1500 ? this.pauseHint.by : null;
        this.pauseHint = null;
        const contextState = this.engine.getContext()?.state;
        const by = hint ?? (contextState && contextState !== "running" ? "system" : "user");
        if (this.play && !this.play.ended) {
          this.play.paused_ms = now;
          this.write("event", "pause", { position: action.position, by });
        }
        this.stopHeartbeat();
        this.persistOpen();
        break;
      }
      case "seek": {
        if (state.isPlaying) {
          this.exposure.close(action.from, now, "seek");
          this.exposure.start(action.to, now, this.snapshot(action.to), this.doc.hidden);
        }
        if (this.suppressSeek) {
          const kind = this.suppressSeek;
          this.suppressSeek = null;
          if (kind === "loop") this.write("event", "loop_wrap", { from: action.from, to: action.to });
          break;
        }
        this.logSeek(action.from, action.to);
        break;
      }
      case "rate":
        this.splitRange(action.position, now, "speed_change");
        this.coalesced("speed_change", action.from, action.to);
        break;
      case "volume":
        this.splitRange(state.currentTime, now, "volume_change");
        this.coalesced("volume_change", action.from, action.to);
        break;
      case "eq":
        this.splitRange(state.currentTime, now, "eq_change");
        this.coalesced("eq_change", eqOf(this.lastState), eqOf(state));
        break;
      case "reverb":
        this.splitRange(state.currentTime, now, "reverb_change");
        this.coalesced("reverb_change", reverbOf(this.lastState), reverbOf(state));
        break;
      case "source":
        this.splitRange(action.position, now, "source_change");
        break;
      case "context":
        if (state.isPlaying && action.state !== "running")
          this.write("event", "audio_interruption", { context_state: action.state });
        break;
      case "ended":
        this.exposure.close(action.position, now, "ended");
        this.endPlay("finished", action.position, now);
        this.stopHeartbeat();
        this.persistOpen();
        break;
      case "cleared":
        this.exposure.close(this.lastState.currentTime, now, "cleared");
        if (this.play && !this.play.ended)
          this.endPlay("track_removed", this.lastState.currentTime, now);
        this.setMode("normal", false);
        this.stopHeartbeat();
        this.persistOpen();
        break;
    }
    this.lastState = this.engine.getSnapshot();
  }

  private startPlay(state: PlaybackState, position: number, now: number) {
    const trackId = state.trackId!;
    let how: StartHow =
      this.intent && this.intent.track_id === trackId && now - this.intent.at < 60_000
        ? this.intent.how
        : this.lastPlay?.track_id === trackId
          ? "replay"
          : "unknown";
    this.intent = null;
    const previous = this.lastPlay;
    const session = this.touchSession(now);
    session.plays += 1;
    this.play = {
      play_id: uuid(),
      track_id: trackId,
      file_hash: this.songs.get(trackId)?.file_hash ?? null,
      how,
      start_position: position,
      started_ms: now,
      paused_ms: null,
      ended: false,
    };
    this.view = { ...this.view, hitsThisPlay: 0 };
    this.write("event", how === "replay" ? "replay_song" : "play_start", {
      how,
      start_position: position,
      previous_play_id: previous?.play_id ?? null,
      previous_track_id: previous?.track_id ?? null,
      previous_file_hash: previous?.file_hash ?? null,
    });
    if (how === "replay")
      this.write("event", "play_start", {
        how,
        start_position: position,
        previous_play_id: previous?.play_id ?? null,
        previous_track_id: previous?.track_id ?? null,
        previous_file_hash: previous?.file_hash ?? null,
      });
    void this.loadAnalysis(trackId);
  }

  private endPlay(reason: EndReason, position: number, now: number) {
    const play = this.play;
    if (!play || play.ended) return;
    this.exposure.close(position, now, "play_end");
    this.flushCoalesced();
    this.write("event", "play_end", {
      reason,
      end_position: position,
      was_paused: play.paused_ms !== null,
      paused_for_s: play.paused_ms ? (now - play.paused_ms) / 1000 : null,
      listened_wall_s: (now - play.started_ms) / 1000,
      start_position: play.start_position,
      how_started: play.how,
    });
    play.ended = true;
    this.lastPlay = play;
    this.clearLoop(false);
  }

  /** A paused play whose session has expired was never resumed. */
  private checkStalePause(now: number) {
    const play = this.play;
    if (play && !play.ended && play.paused_ms && now - play.paused_ms >= this.sessionGapMin * 60_000) {
      play.ended = true;
      this.lastPlay = play;
      this.write("event", "play_end", {
        reason: "paused_never_resumed",
        end_position: this.lastState.currentTime,
        was_paused: true,
        paused_for_s: (now - play.paused_ms) / 1000,
        paused_at_ms: play.paused_ms,
        start_position: play.start_position,
        how_started: play.how,
      }, { ...this.snapshot(), play_id: play.play_id });
    }
  }

  private logSeek(from: number, to: number) {
    const delta = to - from;
    const analysis = this.currentAnalysis();
    if (delta <= -1) {
      const grid = gridAt(analysis, to);
      const nearSectionStart =
        grid.section_start !== null && Math.abs(to - grid.section_start) < 1.5;
      this.write("event", nearSectionStart ? "replay_section" : "seek_back", {
        from,
        to,
        delta,
        backward: true,
        target_section: grid.section_index,
      });
    } else if (delta >= 1) {
      this.write("event", "seek_forward", { from, to, delta, backward: false });
    } else {
      this.write("event", "seek_forward", { from, to, delta, backward: delta < 0, small: true });
    }
  }

  private splitRange(position: number, now: number, why: string) {
    if (!this.engine.getSnapshot().isPlaying || !this.exposure.current) return;
    this.exposure.close(position, now, why);
    this.exposure.start(position, now, this.snapshot(position), this.doc.hidden);
  }

  /** Slider drags fire many changes; log one event from the first value to the last. */
  private coalesced(type: string, from: unknown, to: unknown) {
    const existing = this.coalesce.get(type);
    if (existing) this.win.clearTimeout(existing.timer);
    const entry = { from: existing ? existing.from : from, to, timer: 0 };
    entry.timer = this.win.setTimeout(() => {
      this.coalesce.delete(type);
      this.write("event", type, { from: entry.from, to: entry.to });
    }, COALESCE_MS) as unknown as number;
    this.coalesce.set(type, entry);
  }
  private flushCoalesced() {
    for (const [type, entry] of this.coalesce) {
      this.win.clearTimeout(entry.timer);
      this.write("event", type, { from: entry.from, to: entry.to });
    }
    this.coalesce.clear();
  }

  // ---------- page lifecycle ----------
  private onVisibility(visible: boolean) {
    const now = this.now();
    const state = this.engine.getSnapshot();
    if (state.isPlaying && this.exposure.current) {
      const position = this.engine.getPosition();
      if (this.exposure.current.background === !visible) return;
      this.exposure.close(position, now, visible ? "foreground" : "background");
      this.exposure.start(position, now, this.snapshot(position), !visible);
    }
    this.write("event", visible ? "app_foreground" : "app_background", {
      position: state.isReady ? this.engine.getPosition() : null,
      playing: state.isPlaying,
    });
    if (!visible) this.flushCoalesced();
    this.persistOpen();
  }
  private onPageHide() {
    this.flushCoalesced();
    if (this.exposure.current) this.exposure.checkpoint(this.engine.getPosition(), this.now());
    this.persistOpen();
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeat = this.win.setInterval(() => {
      if (!this.exposure.current) return;
      this.exposure.checkpoint(this.engine.getPosition(), this.now());
      this.persistOpen();
      this.tickVariation();
    }, 5000) as unknown as number;
  }
  private stopHeartbeat() {
    if (this.heartbeat !== null) this.win.clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
  private persistOpen() {
    const value: Persisted = {
      play: this.play && !this.play.ended ? { ...this.play } : null,
      range: this.exposure.current ? { ...this.exposure.current } : null,
    };
    this.enqueue(() =>
      value.play || value.range ? this.store.set("open", value) : this.store.del("open"),
    );
  }

  // ---------- explicit signals ----------
  hit() {
    const state = this.engine.getSnapshot();
    if (!state.isReady) return false;
    this.view = { ...this.view, hitsThisPlay: this.view.hitsThisPlay + 1 };
    this.write("event", "hit", { position: this.engine.getPosition() });
    this.notify();
    return true;
  }

  // ---------- loops ----------
  setLoop(start: number, end: number) {
    if (end - start < 0.5) return;
    this.view = { ...this.view, loop: { start, end } };
    this.splitRange(this.engine.getPosition(), this.now(), "loop_set");
    this.write("event", "loop_set", { start, end, length: end - start });
    this.startLoopTimer();
    this.notify();
  }
  clearLoop(log = true) {
    if (!this.view.loop) return;
    const loop = this.view.loop;
    this.view = { ...this.view, loop: null };
    this.stopLoopTimer();
    if (log) {
      this.splitRange(this.engine.getPosition(), this.now(), "loop_clear");
      this.write("event", "loop_clear", { ...loop });
    }
    this.notify();
  }
  private startLoopTimer() {
    this.stopLoopTimer();
    this.loopTimer = this.win.setInterval(() => {
      const loop = this.view.loop;
      if (!loop || !this.engine.getSnapshot().isPlaying) return;
      if (this.engine.getPosition() >= loop.end) {
        this.suppressSeek = "loop";
        this.engine.seek(loop.start);
      }
    }, 100) as unknown as number;
  }
  private stopLoopTimer() {
    if (this.loopTimer !== null) this.win.clearInterval(this.loopTimer);
    this.loopTimer = null;
  }
  /** Programmatic seeks (A/B clips) are not user seeks. */
  seekQuietly(to: number, tag = "programmatic") {
    this.suppressSeek = tag;
    this.engine.seek(to);
  }

  // ---------- modes, stems, variations, A/B ----------
  setMode(mode: Mode, log = true) {
    if (this.view.mode === mode) return;
    const from = this.view.mode;
    this.view = { ...this.view, mode };
    if (log) this.write("event", "mode_change", { from, to: mode });
    this.notify();
  }
  setStemState(stems: StemState | null) {
    this.view = { ...this.view, stems };
    this.notify();
  }
  /** App health facts (boots, reloads, memory estimates). Not listening behaviour. */
  logDiag(type: "app_boot", data: Record<string, unknown>) {
    this.write("event", type, data);
  }
  logStemChange(type: "stem_solo" | "stem_change", data: Record<string, unknown>) {
    this.splitRange(this.engine.getPosition(), this.now(), type);
    this.write("event", type, data);
  }
  setVariation(variation: Record<string, unknown> | null) {
    const previous = this.variation;
    this.variation = variation;
    this.splitRange(this.engine.getPosition(), this.now(), "variation");
    if (variation) this.write("event", "variation_start", variation);
    else if (previous) this.write("event", "variation_end", previous);
  }
  variationTick: (() => void) | null = null;
  private tickVariation() {
    this.variationTick?.();
  }
  setAbTrial(id: string | null) {
    this.abTrialId = id;
  }
  logAb(type: "ab_present" | "ab_play" | "ab_pick", data: Record<string, unknown>) {
    this.write("event", type, data);
  }

  // ---------- library ----------
  /** Hash any track not yet known so events and uploads can name the song. */
  async syncLibrary(tracks: { id: string; filename: string; sizeBytes: number; addedAt: number }[]) {
    const ids = new Set(tracks.map((t) => t.id));
    for (const [trackId] of this.songs)
      if (!ids.has(trackId)) {
        this.songs.delete(trackId);
        await this.store.deleteSong(trackId);
      }
    for (const track of tracks) {
      if (this.songs.has(track.id)) continue;
      const blob = await this.options.getTrackBlob?.(track.id);
      if (!blob) continue;
      const entry: SongEntry = {
        track_id: track.id,
        file_hash: await sha256Hex(blob),
        filename: track.filename,
        size_bytes: track.sizeBytes,
        added_ms: track.addedAt,
        status: "local",
        song_id: null,
        stage: null,
        error: null,
        assets_ready: false,
        updated_ms: this.now(),
      };
      this.songs.set(track.id, entry);
      await this.store.putSong(entry);
      this.write("event", "track_imported", {
        track_id: track.id,
        file_hash: entry.file_hash,
        filename: track.filename,
        size_bytes: track.sizeBytes,
      });
      if (this.play && this.play.track_id === track.id) this.play.file_hash = entry.file_hash;
    }
    this.notify();
  }
  songFor(trackId: string | null) {
    return trackId ? this.songs.get(trackId) : undefined;
  }
  updateSong(entry: SongEntry) {
    this.songs.set(entry.track_id, entry);
    if (entry.assets_ready) this.analyses.delete(entry.track_id);
    this.notify();
  }
  allSongs() {
    return [...this.songs.values()];
  }
  private async loadAnalysis(trackId: string) {
    if (this.analyses.has(trackId)) return this.analyses.get(trackId) ?? null;
    const song = this.songs.get(trackId);
    const analysis =
      song?.assets_ready && song.song_id
        ? ((await this.store.getAsset<Analysis>(`${song.song_id}:analysis`)) ?? null)
        : null;
    this.analyses.set(trackId, analysis);
    return analysis;
  }
  currentAnalysis() {
    const id = this.engine.getSnapshot().trackId;
    return id ? (this.analyses.get(id) ?? null) : null;
  }
  async analysisFor(trackId: string) {
    return this.loadAnalysis(trackId);
  }

  // ---------- records ----------
  snapshot(position?: number): Snapshot {
    const state = this.engine.getSnapshot();
    const now = this.now();
    const pos = state.isReady ? (position ?? this.engine.getPosition()) : null;
    const grid = gridAt(this.currentAnalysis(), pos ?? 0);
    const song = state.trackId ? this.songs.get(state.trackId) : undefined;
    const date = new Date(now);
    const session = this.session;
    return {
      track_id: state.trackId,
      file_hash: song?.file_hash ?? null,
      song_id: song?.song_id ?? null,
      play_id: this.play && !this.play.ended ? this.play.play_id : null,
      session_id: session?.id ?? "none",
      position_s: pos === null ? null : Math.round(pos * 1000) / 1000,
      duration_s: state.isReady ? state.duration : null,
      section_index: pos === null ? null : grid.section_index,
      section_label: pos === null ? null : grid.section_label,
      bar: pos === null ? null : grid.bar,
      beat_in_bar: pos === null ? null : grid.beat_in_bar,
      is_playing: state.isPlaying,
      speed: state.rate,
      reverb: reverbOf(state),
      eq: eqOf(state),
      volume: state.volume,
      stems: this.view.stems ? structuredCloneSafe(this.view.stems) : null,
      mode: this.view.mode,
      loop: this.view.loop,
      variation: this.variation,
      ab_trial_id: this.abTrialId,
      context: {
        local_hour: date.getHours(),
        weekday: date.getDay(),
        tz_offset_min: -date.getTimezoneOffset(),
        session_elapsed_s: session ? (now - session.started_ms) / 1000 : 0,
        plays_in_session: session?.plays ?? 0,
        page_visible: !this.doc.hidden,
        standalone: isStandalone(),
        online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
      },
    };
  }

  private touchSession(now: number) {
    const { session, isNew } = resolveSession(this.session, now, this.sessionGapMin);
    this.session = session;
    if (isNew) this.writeRaw("event", "session_start", { gap_min: this.sessionGapMin }, this.snapshot());
    return session;
  }

  private write(
    kind: "event" | "range",
    type: string,
    data: Record<string, unknown>,
    snapshot?: Snapshot,
  ) {
    const now = this.now();
    this.checkStalePause(now);
    this.touchSession(now);
    this.writeRaw(kind, type, data, snapshot ?? this.snapshot());
  }
  private writeRange(range: ExposureRange, snapshot: Snapshot) {
    this.touchSession(range.wall_end_ms);
    this.writeRaw("range", "exposure", { ...range }, snapshot);
  }
  private writeRaw(
    kind: "event" | "range",
    type: string,
    data: Record<string, unknown>,
    snapshot: Snapshot,
  ) {
    const record: ListenRecord = {
      id: uuid(),
      kind,
      type,
      reliability: RELIABILITY[type] ?? "implicit_weak",
      schema: SCHEMA_VERSION,
      app_version: APP_VERSION,
      t_wall_ms: this.now(),
      snapshot: { ...snapshot, session_id: this.session?.id ?? snapshot.session_id },
      data,
    };
    this.view = { ...this.view, lastRecordMs: record.t_wall_ms };
    const session = this.session;
    this.enqueue(async () => {
      await this.store.add(record);
      if (session) await this.store.set("session", session);
    });
    this.recordListeners.forEach((listener) => listener(record));
  }
  private enqueue(task: () => Promise<unknown>) {
    this.writeChain = this.writeChain.then(task).then(
      () => undefined,
      () => undefined,
    );
  }

  // ---------- UI observation ----------
  subscribe(listener: (view: AddonView) => void) {
    this.listeners.add(listener);
    listener(this.view);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onRecord(listener: (record: ListenRecord) => void) {
    this.recordListeners.add(listener);
    return () => {
      this.recordListeners.delete(listener);
    };
  }
  getView() {
    return this.view;
  }
  private notify() {
    this.listeners.forEach((listener) => listener(this.view));
  }
}

function eqOf(state: PlaybackState): Snapshot["eq"] {
  return {
    enabled: state.eqEnabled,
    preset: state.eqPresetName,
    bands: state.eqBands.map((b) => ({
      id: b.id,
      type: b.type,
      f: b.frequency,
      gain_db: b.gainDb,
      q: b.q,
      on: b.enabled,
    })),
  };
}
function reverbOf(state: PlaybackState): Snapshot["reverb"] {
  return { enabled: state.reverbEnabled, preset: state.reverbPresetId, wet: state.reverbWet };
}
function isStandalone() {
  try {
    return (
      (navigator as Navigator & { standalone?: boolean }).standalone === true ||
      matchMedia("(display-mode: standalone)").matches
    );
  } catch {
    return false;
  }
}
function structuredCloneSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
