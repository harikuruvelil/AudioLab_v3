import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({ entryPoints: ["src/addon/stems/align.ts"], bundle: true, write: false, format: "esm", platform: "node" });
const { estimateLag } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));

const noise = (n, seed) => {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Float32Array.from({ length: n }, () => next() * 2 - 1);
};

test("finds AAC-style encoder delay between stems and the original", () => {
  const rate = 44100, n = rate * 12, delay = 2112;
  const a = noise(n, 1), b = noise(n, 2);
  const mix = Float32Array.from(a, (v, i) => v + b[i]);
  const late = (src) => Float32Array.from({ length: n }, (_, i) => (i >= delay ? src[i - delay] : 0));
  const { lag, score } = estimateLag(mix, [late(a), late(b)], rate, 5);
  assert.equal(Math.round(lag * rate), delay);
  assert.ok(score > 0.99);
});

test("aligned stems measure zero lag", () => {
  const rate = 44100, n = rate * 12;
  const a = noise(n, 3), b = noise(n, 4);
  const mix = Float32Array.from(a, (v, i) => v + b[i]);
  assert.equal(estimateLag(mix, [a, b], rate, 5).lag, 0);
});
