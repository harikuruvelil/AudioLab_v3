import type { ExternalSource } from "../../audioEngine";
import type { StemState } from "../events";

export const dbToGain = (db: number) => (db <= -60 ? 0 : 10 ** (db / 20));

/** Linear gain per stem from solo / mute / gain, plus temporary offsets (A/B, variations). */
export function effectiveGains(
  state: Pick<StemState, "names" | "gains_db" | "solo" | "muted">,
  offsetsDb: Record<string, number> = {},
  trimDb = 0,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of state.names) {
    const audible = state.solo ? state.solo === name : !state.muted.includes(name);
    out[name] = audible
      ? dbToGain((state.gains_db[name] ?? 0) + (offsetsDb[name] ?? 0) + trimDb)
      : 0;
  }
  return out;
}

/**
 * Several stems played as one sample-locked source. Every stem starts at the
 * same AudioContext time with the same offset and the same playbackRate, and
 * every rate change is scheduled at the same instant on all of them, so they
 * cannot drift apart (tape-style, like the main player).
 */
export class StemSource implements ExternalSource {
  readonly duration: number;
  private sources: AudioBufferSourceNode[] = [];
  private gains = new Map<string, GainNode>();
  private context: AudioContext | null = null;
  private levels: Record<string, number>;
  constructor(
    readonly names: string[],
    private buffers: AudioBuffer[],
    levels: Record<string, number> = {},
    /** Seconds the stems run late against the original track (measured). */
    readonly shift = 0,
  ) {
    this.duration = Math.min(...buffers.map((b) => b.duration));
    this.levels = { ...levels };
  }
  start(
    context: AudioContext,
    destination: AudioNode,
    when: number,
    offset: number,
    rate: number,
    onEnded: () => void,
  ) {
    this.stop();
    this.context = context;
    let remaining = this.buffers.length;
    this.buffers.forEach((buffer, index) => {
      const name = this.names[index];
      let gain = this.gains.get(name);
      if (!gain || gain.context !== context) {
        gain = context.createGain();
        this.gains.set(name, gain);
      }
      gain.gain.value = this.levels[name] ?? 1;
      gain.connect(destination);
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;
      source.connect(gain);
      source.onended = () => {
        if (--remaining === 0 && this.sources.includes(source)) {
          this.stop();
          onEnded();
        }
      };
      this.sources.push(source);
    });
    // Start after every node exists, all with one shared timestamp.
    let at = offset + this.shift;
    let start = when;
    if (at < 0) {
      start = when - at / rate;
      at = 0;
    }
    for (const source of this.sources) source.start(start, at);
  }
  stop() {
    const sources = this.sources;
    this.sources = [];
    for (const source of sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* never started */
      }
      source.disconnect();
    }
    this.gains.forEach((gain) => gain.disconnect());
  }
  setRate(rate: number, when: number) {
    for (const source of this.sources) source.playbackRate.setValueAtTime(rate, when);
  }
  /** Smoothly apply new linear gains (20 ms ramp, no clicks). */
  setLevels(levels: Record<string, number>) {
    this.levels = { ...levels };
    const now = this.context?.currentTime ?? 0;
    this.gains.forEach((gain, name) =>
      gain.gain.setTargetAtTime(this.levels[name] ?? 1, now, 0.02),
    );
  }
  /** Drop every reference to the decoded stems so the browser can free them now. */
  release() {
    this.stop();
    this.buffers = [];
    this.gains.clear();
  }
  get playingCount() {
    return this.sources.length;
  }
}
