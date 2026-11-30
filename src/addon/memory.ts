/** Decoded PCM is 4 bytes per sample per channel. */
export const decodedBytes = (seconds: number, sampleRate: number, channels: number) =>
  Math.ceil(seconds * sampleRate) * channels * 4;

/** Kept for reference: v2 caps one decoded track at 256 MiB. */
export const STEM_BUDGET_BYTES = 400 * 1024 * 1024;
/**
 * v3: everything decoded at once in stem mode (original + stems). iPhone
 * Safari reloads the page when a tab holds too much audio, which happened
 * repeatedly at 560 MiB, so stay well under that.
 */
export const STEM_TOTAL_BUDGET_BYTES = 380 * 1024 * 1024;

export interface StemPlan {
  ok: boolean;
  /** Stems folded to one channel. */
  mono: string[];
  /** Stems stored at half the sample rate (bass: nothing up there to lose). */
  half: string[];
  bytes: number;
}

/**
 * Plan how to decode stems within `budget`. Bass is always mono at half rate
 * (low end is near-mono and under 1 kHz). Then "other", then "drums", fold to
 * mono; then the song is refused.
 */
export function planStemDecode(
  names: string[],
  seconds: number,
  sampleRate: number,
  budget = STEM_TOTAL_BUDGET_BYTES,
): StemPlan {
  const half: string[] = names.filter((n) => n === "bass");
  const mono: string[] = [...half];
  const size = () =>
    names.reduce(
      (sum, n) => sum + decodedBytes(seconds, half.includes(n) ? sampleRate / 2 : sampleRate, mono.includes(n) ? 1 : 2),
      0,
    );
  for (const next of ["other", "drums"]) {
    if (size() <= budget) break;
    if (names.includes(next)) mono.push(next);
  }
  const bytes = size();
  return { ok: bytes <= budget, mono, half, bytes };
}
