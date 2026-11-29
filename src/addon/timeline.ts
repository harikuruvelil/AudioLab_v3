/**
 * Song time vs wall-clock time.
 * Song time = seconds into the original, unslowed audio. Tape-style slowing
 * plays `rate` seconds of song per wall-clock second, so a range of song time
 * lasts (songSpan / rate) seconds on the clock.
 */
export const songToWall = (songSeconds: number, rate: number) =>
  songSeconds / clampRate(rate);
export const wallToSong = (wallSeconds: number, rate: number) =>
  wallSeconds * clampRate(rate);
/** Position after `wallSeconds` of playback from `startSong` at `rate`, clamped to the song. */
export const advance = (
  startSong: number,
  wallSeconds: number,
  rate: number,
  duration = Infinity,
) => Math.min(duration, Math.max(0, startSong + wallToSong(wallSeconds, rate)));
const clampRate = (rate: number) =>
  Number.isFinite(rate) && rate > 0 ? rate : 1;

export interface Analysis {
  song_id: string;
  duration: number;
  tempo?: number | null;
  key?: string | null;
  beats?: number[];
  downbeats?: number[];
  sections?: { start: number; end: number; label: string }[];
  stems?: string[];
  /** Coarse frame features for the phone: hop seconds + per-stem arrays. */
  frames?: {
    hop: number;
    series: Record<string, Record<string, number[]>>;
  };
  models?: Record<string, string>;
}

/** Index of the last value <= t, or -1. */
export function lastAtOrBefore(values: readonly number[], t: number) {
  let lo = 0,
    hi = values.length - 1,
    found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

export interface GridPosition {
  section_index: number | null;
  section_label: string | null;
  section_start: number | null;
  bar: number | null;
  beat_in_bar: number | null;
}

/** Map a song-time position onto the musical grid (when analysis exists). */
export function gridAt(analysis: Analysis | null | undefined, t: number): GridPosition {
  const empty: GridPosition = {
    section_index: null,
    section_label: null,
    section_start: null,
    bar: null,
    beat_in_bar: null,
  };
  if (!analysis) return empty;
  const out = { ...empty };
  const sections = analysis.sections ?? [];
  const si = lastAtOrBefore(
    sections.map((s) => s.start),
    t,
  );
  if (si >= 0 && t < sections[si].end + 1e-6) {
    out.section_index = si;
    out.section_label = sections[si].label;
    out.section_start = sections[si].start;
  }
  const downbeats = analysis.downbeats ?? [];
  const bi = lastAtOrBefore(downbeats, t);
  if (bi >= 0) {
    out.bar = bi + 1;
    const beats = analysis.beats ?? [];
    const first = lastAtOrBefore(beats, downbeats[bi] + 1e-3);
    const now = lastAtOrBefore(beats, t);
    if (first >= 0 && now >= first) out.beat_in_bar = now - first + 1;
  }
  return out;
}
