import type { TapeAudioEngine } from "../../audioEngine";
import type { ListeningAddon } from "../addon";
import type { StemState } from "../events";
import { planStemDecode } from "../memory";
import { effectiveGains, StemSource } from "./StemSource";

const ORDER = ["vocals", "drums", "bass", "other", "guitar", "piano"];

/** Loads cached stems for the current song and drives the engine's external source. */
export class StemController {
  private source: StemSource | null = null;
  private state: StemState | null = null;
  private offsets: Record<string, number> = {};
  private trimDb = 0;
  private busy = false;
  constructor(
    private engine: TapeAudioEngine,
    private addon: ListeningAddon,
  ) {}
  get active() {
    return !!this.source && this.engine.hasExternalSource();
  }
  getState() {
    return this.state;
  }
  async available(trackId: string | null) {
    const song = this.addon.songFor(trackId);
    if (!song?.assets_ready || !song.song_id) return null;
    const analysis = await this.addon.analysisFor(song.track_id);
    return analysis?.stems?.length ? { song, analysis } : null;
  }
  async enter(): Promise<string | null> {
    if (this.busy || this.active) return null;
    const trackId = this.engine.getSnapshot().trackId;
    const found = await this.available(trackId);
    if (!found) return "This song has no stems on this phone yet.";
    const context = this.engine.getContext();
    if (!context) return "Start playback first.";
    this.busy = true;
    try {
      const names = [...found.analysis.stems!].sort(
        (a, b) => (ORDER.indexOf(a) + 99) % 99 - (ORDER.indexOf(b) + 99) % 99,
      );
      const plan = planStemDecode(names, found.analysis.duration || this.engine.getSnapshot().duration, context.sampleRate);
      if (!plan.ok) return "This song is too long for stem mode on this phone.";
      const buffers: AudioBuffer[] = [];
      for (const name of names) {
        const blob = await this.addon.store.getAsset<Blob>(`${found.song.song_id}:stem:${name}`);
        if (!blob) return `Stem "${name}" is missing. It will download again on the next sync.`;
        let buffer = await context.decodeAudioData(await blob.arrayBuffer());
        if (plan.mono.includes(name) && buffer.numberOfChannels > 1) buffer = toMono(context, buffer);
        buffers.push(buffer);
      }
      if (this.engine.getSnapshot().trackId !== trackId) return null;
      const previous = this.state;
      this.state = {
        active: true,
        names,
        gains_db: Object.fromEntries(names.map((n) => [n, previous?.names.includes(n) ? (previous.gains_db[n] ?? 0) : 0])),
        solo: null,
        muted: [],
      };
      this.source = new StemSource(names, buffers, effectiveGains(this.state));
      this.addon.setStemState(this.state);
      this.addon.setMode("stems");
      await this.engine.setExternalSource(this.source);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "Could not load stems.";
    } finally {
      this.busy = false;
    }
  }
  async exit() {
    if (!this.source) return;
    this.source = null;
    this.offsets = {};
    this.trimDb = 0;
    if (this.state) this.state = { ...this.state, active: false };
    this.addon.setStemState(null);
    this.addon.setMode("normal");
    await this.engine.setExternalSource(null);
  }
  /** Engine dropped stems (new track loaded): forget them quietly. */
  reset() {
    this.source = null;
    this.offsets = {};
    this.trimDb = 0;
    this.addon.setStemState(null);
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
