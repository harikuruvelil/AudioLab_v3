/** Decoded PCM is 4 bytes per sample per channel. */
export const decodedBytes = (seconds: number, sampleRate: number, channels: number) =>
  Math.ceil(seconds * sampleRate) * channels * 4;

/** Stem mode budget on iPhone: v2 caps one decoded track at 256 MiB. */
export const STEM_BUDGET_BYTES = 400 * 1024 * 1024;
/** v3: the original stays decoded during stem mode (for crossfades), so budget both together. */
export const STEM_TOTAL_BUDGET_BYTES = 560 * 1024 * 1024;

/**
 * Plan how to decode stems within the budget. Bass is folded to mono first
 * (low end is near-mono in most mixes), then the song is refused.
 */
export function planStemDecode(
  names: string[],
  seconds: number,
  sampleRate: number,
  budget = STEM_BUDGET_BYTES,
): { ok: boolean; mono: string[]; bytes: number } {
  const stereo = decodedBytes(seconds, sampleRate, 2);
  const mono = decodedBytes(seconds, sampleRate, 1);
  let bytes = stereo * names.length;
  if (bytes <= budget) return { ok: true, mono: [], bytes };
  const fold = names.filter((n) => n === "bass");
  bytes -= (stereo - mono) * fold.length;
  return { ok: bytes <= budget, mono: fold, bytes };
}
