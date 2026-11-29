/**
 * Find how far the stems are shifted against the original track, in seconds
 * (positive = stems are late). Phone AAC stems can carry encoder delay that a
 * browser may or may not trim, so we measure it instead of assuming it.
 * Coarse search on a decimated signal, then a sample-exact refinement.
 */
export function estimateLag(
  mix: Float32Array,
  stems: Float32Array[],
  sampleRate: number,
  atSeconds: number,
  windowSeconds = 1.5,
  maxLagSeconds = 0.12,
): { lag: number; score: number } {
  const window = Math.floor(windowSeconds * sampleRate);
  const maxLag = Math.floor(maxLagSeconds * sampleRate);
  const length = Math.min(mix.length, ...stems.map((s) => s.length));
  let start = Math.floor(atSeconds * sampleRate);
  start = Math.max(maxLag, Math.min(start, length - window - maxLag - 1));
  if (start < maxLag || window <= 0) return { lag: 0, score: 0 };
  const sum = (i: number) => {
    let v = 0;
    for (const s of stems) v += s[i];
    return v;
  };
  const from = start - maxLag;
  const to = start + window + maxLag;
  const stemSum = new Float32Array(to - from);
  for (let i = from; i < to; i++) stemSum[i - from] = sum(i);
  const corr = (lag: number, step: number, data: Float32Array, base: Float32Array, n: number, offset: number) => {
    let xy = 0, xx = 0, yy = 0;
    for (let i = 0; i < n; i += 1) {
      const x = base[i];
      const y = data[i + offset + lag / step];
      xy += x * y;
      xx += x * x;
      yy += y * y;
    }
    return xx > 0 && yy > 0 ? xy / Math.sqrt(xx * yy) : 0;
  };
  // Coarse: average blocks of 8 samples.
  const step = 8;
  const decimate = (src: Float32Array, begin: number, count: number) => {
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      let v = 0;
      for (let k = 0; k < step; k++) v += src[begin + i * step + k];
      out[i] = v / step;
    }
    return out;
  };
  const mixWindow = mix.subarray(start, start + window);
  const coarseMix = decimate(mixWindow, 0, Math.floor(window / step));
  const coarseStems = decimate(stemSum, 0, Math.floor(stemSum.length / step));
  const coarseMax = Math.floor(maxLag / step);
  let best = 0, bestScore = -Infinity;
  for (let l = -coarseMax; l <= coarseMax; l++) {
    const score = corr(l * step, step, coarseStems, coarseMix, coarseMix.length, coarseMax);
    if (score > bestScore) [best, bestScore] = [l * step, score];
  }
  // Fine: exact samples around the coarse peak.
  let fine = best, fineScore = -Infinity;
  for (let l = best - step; l <= best + step; l++) {
    if (Math.abs(l) > maxLag) continue;
    const score = corr(l, 1, stemSum, mixWindow, window, maxLag);
    if (score > fineScore) [fine, fineScore] = [l, score];
  }
  return { lag: fine / sampleRate, score: fineScore };
}
