import { build } from "esbuild";
export const compile = async (path) => {
  const result = await build({
    entryPoints: [path],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    loader: { ".css": "empty" },
    define: { "import.meta.env.BASE_URL": '"./"' },
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
};

/** Manual clock + timers so tests control wall time. */
export class Clock {
  now = 1_764_400_000_000;
  timers = new Map();
  seq = 1;
  setTimeout = (fn, ms) => {
    const id = this.seq++;
    this.timers.set(id, { fn, at: this.now + ms, every: null });
    return id;
  };
  setInterval = (fn, ms) => {
    const id = this.seq++;
    this.timers.set(id, { fn, at: this.now + ms, every: ms });
    return id;
  };
  clearTimeout = (id) => this.timers.delete(id);
  clearInterval = (id) => this.timers.delete(id);
  addEventListener() {}
  removeEventListener() {}
  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      let next = null;
      for (const [id, t] of this.timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [id, t];
      if (!next) break;
      const [id, t] = next;
      this.now = t.at;
      if (t.every) t.at += t.every;
      else this.timers.delete(id);
      t.fn();
    }
    this.now = end;
  }
}

/** Minimal engine double with tape-style position math and the v3 action hooks. */
export class FakeEngine {
  constructor(clock) {
    this.clock = clock;
    this.actions = new Set();
    this.anchorPos = 0;
    this.anchorWall = clock.now;
    this.external = null;
    this.state = {
      trackId: null, isReady: false, isPlaying: false, loading: false, rate: 1,
      currentTime: 0, duration: 200, reverbEnabled: false, reverbPresetId: "off",
      reverbWet: 0.25, volume: 1, eqEnabled: false, eqBands: [], eqPresetName: "Flat",
      quality: {}, clipWarning: false, headroomDb: 1, backend: "buffer",
    };
  }
  onAction(fn) { this.actions.add(fn); return () => this.actions.delete(fn); }
  act(a) { this.actions.forEach((fn) => fn(a)); }
  getContext() { return { state: "running", currentTime: 0 }; }
  hasExternalSource() { return !!this.external; }
  getPosition() {
    return Math.min(this.state.duration, this.anchorPos + (this.state.isPlaying ? ((this.clock.now - this.anchorWall) / 1000) * this.state.rate : 0));
  }
  getSnapshot() { return { ...this.state, currentTime: this.getPosition() }; }
  load(trackId) {
    if (this.state.isPlaying) this.pause();
    this.act({ type: "load", trackId });
    this.state.trackId = trackId; this.state.isReady = true; this.anchorPos = 0;
    this.act({ type: "loaded", trackId, duration: this.state.duration });
  }
  play() {
    this.anchorWall = this.clock.now; this.state.isPlaying = true;
    this.act({ type: "play", position: this.anchorPos });
  }
  pause() {
    if (!this.state.isPlaying) return;
    this.anchorPos = this.getPosition(); this.state.isPlaying = false;
    this.act({ type: "pause", position: this.anchorPos });
  }
  seek(to) {
    const from = this.getPosition();
    this.anchorPos = to; this.anchorWall = this.clock.now;
    this.act({ type: "seek", from, to });
  }
  setRate(rate) {
    const from = this.state.rate;
    this.anchorPos = this.getPosition(); this.anchorWall = this.clock.now; this.state.rate = rate;
    this.act({ type: "rate", from, to: rate, position: this.anchorPos });
  }
  setVolume(v) { const from = this.state.volume; this.state.volume = v; this.act({ type: "volume", from, to: v }); }
  end() {
    this.anchorPos = this.state.duration; this.state.isPlaying = false;
    this.act({ type: "ended", position: this.state.duration });
  }
}
export const fakeDoc = () => ({ hidden: false, addEventListener() {}, removeEventListener() {} });
