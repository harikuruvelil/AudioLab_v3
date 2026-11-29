import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const compile = async (path) => {
  const result = await build({
    entryPoints: [path], bundle: true, write: false, format: "esm", platform: "node",
    loader: { ".js": "text" }, define: { "import.meta.env.BASE_URL": '"./"' },
  });
  return import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));
};

const param = (log, label) => ({
  value: 0,
  setValueAtTime(v, t) { this.value = v; log.push([label, "rate", v, t]); },
  setTargetAtTime(v) { this.value = v; },
  linearRampToValueAtTime(v, t) { this.value = v; log.push([label, "ramp", v, t]); },
  cancelScheduledValues() {},
});
let sourceSeq = 0;
class Ctx {
  state = "running"; currentTime = 3.25; sampleRate = 44100; log = [];
  destination = this.node("dest");
  audioWorklet = { addModule: async () => {} };
  node(label) {
    const log = this.log;
    return {
      label, context: this, gain: param(log, label), frequency: param(log, label), Q: param(log, label),
      playbackRate: param(log, label), connections: [],
      connect(t) { this.connections.push(t); }, disconnect() { this.connections = []; },
      start(when, offset) { log.push([label, "start", when, offset]); },
      stop() { log.push([label, "stop"]); },
      getFrequencyResponse(f, m) { m.fill(1); },
    };
  }
  createGain() { return this.node("gain"); }
  createAnalyser() { return { ...this.node("an"), fftSize: 1024 }; }
  createConvolver() { return { ...this.node("conv"), buffer: null }; }
  createBiquadFilter() { return this.node("bq"); }
  createBufferSource() { return this.node(`src${++sourceSeq}`); }
  decodeAudioData() { return Promise.resolve({ duration: 100, sampleRate: 44100, length: 4410000, numberOfChannels: 2 }); }
  async resume() {} async suspend() {} async close() {}
}
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "iPhone", platform: "iPhone", maxTouchPoints: 5 }, configurable: true });
globalThis.document = { hidden: false, baseURI: "https://example.test/AudioLab_v3/" };
globalThis.window = { setTimeout: () => 1, setInterval: () => 1 };
globalThis.clearTimeout = () => {}; globalThis.clearInterval = () => {};
globalThis.AudioContext = Ctx;
globalThis.AudioWorkletNode = class { port = {}; connect() {} disconnect() {} };

const { TapeAudioEngine } = await compile("src/audioEngine.ts");
const { StemSource, effectiveGains } = await compile("src/addon/stems/StemSource.ts");
const buffer = (d = 100) => ({ duration: d, sampleRate: 44100, length: d * 44100, numberOfChannels: 2 });
const starts = (log) => log.filter((e) => e[1] === "start");

test("all stems start at one shared time and offset", () => {
  const ctx = new Ctx();
  const stems = new StemSource(["vocals", "drums", "bass", "other"], [buffer(), buffer(), buffer(), buffer()]);
  stems.start(ctx, ctx.destination, 3.25, 42.5, 0.8, () => {});
  const s = starts(ctx.log);
  assert.equal(s.length, 4);
  for (const e of s) assert.deepEqual([e[2], e[3]], [3.25, 42.5]);
});

test("speed changes are scheduled at the same instant on every stem", () => {
  const ctx = new Ctx();
  const stems = new StemSource(["vocals", "drums"], [buffer(), buffer()]);
  stems.start(ctx, ctx.destination, 3.25, 0, 1, () => {});
  ctx.log.length = 0;
  stems.setRate(0.7, 9.5);
  const rates = ctx.log.filter((e) => e[1] === "rate");
  assert.equal(rates.length, 2);
  for (const e of rates) assert.deepEqual([e[2], e[3]], [0.7, 9.5]);
});

test("engine keeps stems locked through play, speed change and seek", async () => {
  const engine = new TapeAudioEngine();
  await engine.playTrack("t1", new Blob([new Uint8Array(8)]));
  await new Promise((r) => setImmediate(r));
  const ctx = engine.getContext();
  const stems = new StemSource(["vocals", "drums", "bass", "other"], [buffer(), buffer(), buffer(), buffer()]);
  ctx.log.length = 0;
  assert.equal(await engine.setExternalSource(stems), true);
  // Switch happened mid-play: all four stems restart at the same song position.
  const first = starts(ctx.log).filter((e) => e[0] !== "dest");
  assert.equal(first.length, 4);
  assert.ok(first.every((e) => e[2] === first[0][2] && e[3] === first[0][3]));
  // Crossfade: original fades to 0 and stems to 1, starting when the stems start.
  const ramps = ctx.log.filter((e) => e[1] === "ramp");
  assert.deepEqual(ramps.map((e) => e[2]).sort(), [0, 1]);
  assert.ok(ramps.every((e) => e[3] > first[0][2]));
  // The original keeps playing during the fade, then stops: no reload, no gap.
  await new Promise((r) => setTimeout(r, 520));
  assert.ok(ctx.log.some((e) => e[0].startsWith("src") && e[1] === "stop"));
  ctx.log.length = 0;
  ctx.currentTime += 2;
  engine.setRate(0.75);
  const rates = ctx.log.filter((e) => e[1] === "rate");
  assert.equal(rates.length, 4);
  assert.ok(rates.every((e) => e[2] === 0.75 && e[3] === rates[0][3]));
  ctx.log.length = 0;
  engine.seek(30);
  const again = starts(ctx.log);
  assert.equal(again.length, 4);
  assert.ok(again.every((e) => e[3] === 30 && e[2] === again[0][2]));
  assert.equal(engine.getPosition(), 30);
  // Back to the original: it restarts at the same position under a fade, the stems fade out.
  ctx.log.length = 0;
  assert.equal(await engine.setExternalSource(null), true);
  const back = starts(ctx.log);
  assert.equal(back.length, 1);
  assert.ok(Math.abs(back[0][3] - 30.045) < 1e-6);
  assert.equal(engine.getSnapshot().loading, false);
  await new Promise((r) => setTimeout(r, 520));
  assert.equal(ctx.log.filter((e) => e[1] === "stop").length >= 4, true);
});

test("stem shift lines stems up with the original", () => {
  const ctx = new Ctx();
  const stems = new StemSource(["vocals"], [buffer()], {}, 0.048);
  stems.start(ctx, ctx.destination, 3.25, 10, 1, () => {});
  assert.deepEqual(starts(ctx.log)[0].slice(2), [3.25, 10.048]);
});

test("solo, mute and gain map to linear stem levels", () => {
  const base = { names: ["vocals", "drums"], gains_db: { vocals: 0, drums: -6 }, solo: null, muted: [] };
  const g = effectiveGains(base);
  assert.equal(g.vocals, 1);
  assert.ok(Math.abs(g.drums - 0.501) < 0.001);
  assert.deepEqual(effectiveGains({ ...base, solo: "drums" }).vocals, 0);
  assert.deepEqual(effectiveGains({ ...base, muted: ["vocals"] }).vocals, 0);
  assert.ok(Math.abs(effectiveGains(base, { vocals: 6 }, -3).vocals - 10 ** (3 / 20)) < 1e-9);
});
