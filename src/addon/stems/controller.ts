import type { TapeAudioEngine } from "../../audioEngine";
import type { ListeningAddon } from "../addon";
import type { StemState } from "../events";
import { decodedBytes, planStemDecode, STEM_TOTAL_BUDGET_BYTES } from "../memory";
import { estimateLag } from "./align";
import { effectiveGains, StemSource } from "./StemSource";

const ORDER = ["vocals", "drums", "bass", "other", "guitar", "piano"];

interface Loaded {
  trackId: string;
  names: string[];
  buffers: AudioBuffer[];
  shift: number;
}

/**
 * Loads cached stems for the current song and crossfades the engine between
 * the original track and the stems. With every stem on at 0 dB the original
 * plays (best quality); any change fades to the stems, and back again.
 */
export class StemController {
  private source: StemSource | null = null;
  private loaded: Loaded | null = null;
  private loading: Promise<string | null> | null = null;
  private state: StemState | null = null;
  private offsets: Record<string, number> = {};
  private trimDb = 0;
  private busy = false;
  private listeners = new Set<() => void>();
  constructor(
    private engine: TapeAudioEngine,
    private addon: ListeningAddon,
  ) {}
  get active() {
    return !!this.source && this.engine.hasExternalSource();
  }
  /** Decoded stem PCM currently held in memory. */
  decodedBytes() {
    return (this.loaded?.buffers ?? []).reduce((sum, b) => sum + b.length * b.numberOfChannels * 4, 0);
  }
  get isLoading() {
    return !!this.loading;
  }
  getState() {
    return this.state;
  }
  /** Every stem on at 0 dB with no temporary offsets: the original sounds the same. */
  atDefault() {
    return !this.state || (isDefault(this.state) && !Object.keys(this.offsets).length);
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private notify() {
    this.listeners.forEach((l) => l());
  }
  async available(trackId: string | null) {
    const song = this.addon.songFor(trackId);
    if (!song?.assets_ready || !song.song_id) return null;
    const analysis = await this.addon.analysisFor(song.track_id);
    return analysis?.stems?.length ? { song, analysis } : null;
  }
  /** Stem names for the current song, in display order (empty if none yet). */
  async namesFor(trackId: string | null) {
    const found = await this.available(trackId);
    return found ? sortNames(found.analysis.stems!) : [];
  }
  /** Decode the current song's stems once and keep them until the track changes. */
  private load(): Promise<string | null> {
    const trackId = this.engine.getSnapshot().trackId;
    if (this.loaded && this.loaded.trackId === trackId) return Promise.resolve(null);
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const found = await this.available(trackId);
      if (!found || !trackId) return "This song has no stems on this phone yet.";
      const context = this.engine.getContext();
      if (!context) return "Start playback first.";
      const names = sortNames(found.analysis.stems!);
      const seconds = found.analysis.duration || this.engine.getSnapshot().duration;
      const mix = this.engine.getTrackBuffer();
      const mixBytes = mix ? decodedBytes(mix.duration, mix.sampleRate, mix.numberOfChannels) : 0;
      const plan = planStemDecode(names, seconds, context.sampleRate, STEM_TOTAL_BUDGET_BYTES - mixBytes);
      if (!plan.ok) return "This song is too long for stem mode on this phone.";
      const buffers: AudioBuffer[] = [];
      for (const name of names) {
        const blob = await this.addon.store.getAsset<Blob>(`${found.song.song_id}:stem:${name}`);
        if (!blob) return `Stem "${name}" is missing. It will download again on the next sync.`;
        const bytes = await blob.arrayBuffer();
        const decoder = plan.half.includes(name) ? halfRateContext(context.sampleRate) ?? context : context;
        let buffer = await decoder.decodeAudioData(bytes);
        if (plan.mono.includes(name) && buffer.numberOfChannels > 1) buffer = toMono(decoder, buffer);
        buffers.push(buffer);
        if (this.engine.getSnapshot().trackId !== trackId) return null;
      }
      let shift = 0;
      const sameRate = buffers.filter((b) => mix && b.sampleRate === mix.sampleRate);
      if (mix && sameRate.length && typeof mix.getChannelData === "function") {
        const at = Math.min(mix.duration * 0.35, Math.max(5, this.engine.getPosition()));
        const result = estimateLag(mix.getChannelData(0), sameRate.map((b) => b.getChannelData(0)), mix.sampleRate, at);
        if (result.score > 0.5) shift = result.lag;
      }
      this.loaded = { trackId, names, buffers, shift };
      return null;
    })().finally(() => {
      this.loading = null;
      this.notify();
    });
    this.notify();
    return this.loading;
  }
  /** Fade from the original to the stems (keeps the current stem settings). */
  async enter(): Promise<string | null> {
    if (this.busy || this.active) return null;
    this.busy = true;
    try {
      const error = await this.load();
      if (error) return error;
      const loaded = this.loaded;
      if (!loaded || loaded.trackId !== this.engine.getSnapshot().trackId) return null;
      if (!this.state || this.state.names.join() !== loaded.names.join()) this.state = defaultState(loaded.names);
      this.state = { ...this.state, active: true };
      this.source = new StemSource(loaded.names, loaded.buffers, effectiveGains(this.state, this.offsets, this.trimDb), loaded.shift);
      this.addon.setStemState(this.state);
      this.addon.setMode("stems");
      await this.engine.setExternalSource(this.source);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "Could not load stems.";
    } finally {
      this.busy = false;
      this.notify();
    }
  }
  /**
   * Fade back to the original track, then free the decoded stems: iPhone
   * Safari reloads the page when a tab holds too much audio memory.
   */
  async exit() {
    if (!this.source) return;
    const leaving = this.source;
    this.source = null;
    this.offsets = {};
    this.trimDb = 0;
    this.state = this.loaded ? defaultState(this.loaded.names) : null;
    this.addon.setStemState(null);
    this.addon.setMode("normal");
    await this.engine.setExternalSource(null);
    const loaded = this.loaded;
    window.setTimeout(() => {
      // Only if stems weren't re-entered meanwhile.
      if (!this.source && this.loaded === loaded) {
        leaving.release();
        if (loaded) loaded.buffers.length = 0;
        this.loaded = null;
        this.notify();
      }
    }, 1500);
    this.notify();
  }
  /** Engine dropped stems (new track loaded): free them quietly. */
  reset() {
    this.source?.release();
    this.source = null;
    if (this.loaded) this.loaded.buffers.length = 0;
    this.loaded = null;
    this.state = null;
    this.offsets = {};
    this.trimDb = 0;
    this.addon.setStemState(null);
    this.notify();
  }
  /**
   * Main-screen toggle: turn one stem off or on. Fades into stems on the first
   * change and back to the original when every stem is on again.
   */
  async toggle(name: string): Promise<string | null> {
    if (!this.active) {
      const error = await this.load();
      if (error) return error;
      if (!this.loaded) return null;
      this.state = defaultState(this.loaded.names);
      this.state = { ...this.state, muted: [name] };
      this.addon.logStemChange("stem_change", { stem: name, action: "mute" });
      return this.enter();
    }
    this.toggleMute(name);
    if (this.state && isDefault(this.state) && !Object.keys(this.offsets).length) await this.exit();
    return null;
  }
  setSolo(name: string | null) {
    if (!this.state) return;
    const from = this.state.solo;
    this.state = { ...this.state, solo: from === name ? null : name };
    this.apply();
    this.addon.logStemChange("stem_solo", { stem: name, from, to: this.state.solo, action: this.state.solo ? "solo" : "unsolo" });
  }
  toggleMute(name: string) {
    if (!this.state) return;
    const muted = this.state.muted.includes(name);
    this.state = {
      ...this.state,
      muted: muted ? this.state.muted.filter((n) => n !== name) : [...this.state.muted, name],
    };
    this.apply();
    this.addon.logStemChange("stem_change", { stem: name, action: muted ? "unmute" : "mute" });
  }
  setGain(name: string, db: number, commit: boolean) {
    if (!this.state) return;
    const from = this.state.gains_db[name] ?? 0;
    this.state = { ...this.state, gains_db: { ...this.state.gains_db, [name]: db } };
    this.apply();
    if (commit) this.addon.logStemChange("stem_change", { stem: name, action: "gain", to_db: db, from_db: from });
  }
  /** Temporary, logged offsets used by A/B clips and variations. */
  setOffsets(offsets: Record<string, number>, trimDb = 0) {
    this.offsets = { ...offsets };
    this.trimDb = trimDb;
    this.apply(false);
  }
  private apply(publish = true) {
    if (!this.state) return;
    this.source?.setLevels(effectiveGains(this.state, this.offsets, this.trimDb));
    if (publish) this.addon.setStemState(this.state);
    this.notify();
  }
}

const sortNames = (names: string[]) =>
  [...names].sort((a, b) => ((ORDER.indexOf(a) + 99) % 99) - ((ORDER.indexOf(b) + 99) % 99));

const defaultState = (names: string[]): StemState => ({
  active: false,
  names,
  gains_db: Object.fromEntries(names.map((n) => [n, 0])),
  solo: null,
  muted: [],
});

const isDefault = (state: StemState) =>
  !state.solo && !state.muted.length && Object.values(state.gains_db).every((db) => db === 0);

/** A throwaway context that decodes at half the rate (Safari resamples while decoding). */
function halfRateContext(rate: number): BaseAudioContext | null {
  const Offline =
    (globalThis as { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext ??
    (globalThis as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  try {
    return Offline ? new Offline(1, 1, Math.round(rate / 2)) : null;
  } catch {
    return null;
  }
}

function toMono(context: BaseAudioContext, buffer: AudioBuffer) {
  const mono = context.createBuffer(1, buffer.length, buffer.sampleRate);
  const out = mono.getChannelData(0);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i];
    out[i] = sum / channels.length;
  }
  return mono;
}
