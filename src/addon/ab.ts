import type { ListenRecord } from "./events";
import type { Analysis } from "./timeline";
import { lastAtOrBefore } from "./timeline";

export interface Moment {
  start: number;
  end: number;
  peak: number;
  score: number;
  evidence: Record<string, number>;
}

/** Weight per engagement signal when choosing a moment to test. */
export const MOMENT_WEIGHTS: Record<string, number> = {
  hit: 3,
  replay_section: 2,
  seek_back: 2,
  loop_set: 2,
};

/**
 * Find the song's highest-engagement moment from the raw records on this
 * phone: taps, backward seeks/replays (credited to where they landed) and
 * loops. Scores are summed in 2 s bins, smoothed over neighbours.
 */
export function pickMoment(
  records: readonly ListenRecord[],
  trackId: string,
  duration: number,
  analysis: Analysis | null,
  clipSeconds = 8,
): Moment | null {
  if (!(duration > clipSeconds)) return null;
  const bin = 2;
  const scores = new Array(Math.ceil(duration / bin) + 1).fill(0);
  const evidence: Record<string, number> = {};
  for (const record of records) {
    if (record.snapshot.track_id !== trackId) continue;
    const weight = MOMENT_WEIGHTS[record.type];
    if (!weight) continue;
    const t =
      record.type === "hit"
        ? Number(record.data.position ?? record.snapshot.position_s)
        : record.type === "loop_set"
          ? Number(record.data.start)
          : Number(record.data.to);
    if (!Number.isFinite(t)) continue;
    const index = Math.min(scores.length - 1, Math.max(0, Math.floor(t / bin)));
    scores[index] += weight;
    evidence[record.type] = (evidence[record.type] ?? 0) + 1;
  }
  let best = -1,
    bestScore = 0;
  for (let i = 0; i < scores.length; i++) {
    const smoothed = scores[i] + 0.5 * ((scores[i - 1] ?? 0) + (scores[i + 1] ?? 0));
    if (smoothed > bestScore) {
      bestScore = smoothed;
      best = i;
    }
  }
  if (best < 0) return null;
  const peak = best * bin + bin / 2;
  let start = Math.max(0, peak - clipSeconds / 4);
  const downbeats = analysis?.downbeats ?? [];
  const db = lastAtOrBefore(downbeats, start);
  if (db >= 0 && start - downbeats[db] < 2.5) start = downbeats[db];
  start = Math.min(start, duration - clipSeconds);
  return { start, end: start + clipSeconds, peak, score: bestScore, evidence };
}

/** Which stem the listener leans toward: most solos and boosts, else loudest at the moment. */
export function preferredStem(
  records: readonly ListenRecord[],
  stems: string[],
  analysis: Analysis | null,
  moment: Moment,
): { stem: string; why: string } {
  const lean: Record<string, number> = {};
  for (const record of records) {
    const stem = record.data.stem as string | undefined;
    if (!stem || !stems.includes(stem)) continue;
    if (record.type === "stem_solo" && record.data.to) lean[stem] = (lean[stem] ?? 0) + 2;
    if (record.type === "stem_change" && record.data.action === "gain") {
      const delta = Number(record.data.to_db) - Number(record.data.from_db);
      if (delta > 0) lean[stem] = (lean[stem] ?? 0) + 1;
    }
  }
  const ranked = Object.entries(lean).sort((a, b) => b[1] - a[1]);
  if (ranked.length) return { stem: ranked[0][0], why: "stem_history" };
  const rms = stemRmsAt(analysis, stems, moment);
  const loudest = Object.entries(rms).sort((a, b) => b[1] - a[1])[0];
  return loudest ? { stem: loudest[0], why: "loudest_at_moment" } : { stem: stems[0], why: "default" };
}

export function stemRmsAt(analysis: Analysis | null, stems: string[], moment: Moment) {
  const out: Record<string, number> = {};
  const frames = analysis?.frames;
  if (!frames) return out;
  const a = Math.floor(moment.start / frames.hop),
    b = Math.ceil(moment.end / frames.hop);
  for (const stem of stems) {
    const series = frames.series[stem]?.rms;
    if (!series) continue;
    let sum = 0,
      n = 0;
    for (let i = a; i < b && i < series.length; i++) {
      sum += series[i] ** 2;
      n++;
    }
    if (n) out[stem] = Math.sqrt(sum / n);
  }
  return out;
}

/**
 * Overall trim (dB) that keeps the enhanced clip at the original's level, so
 * "louder" is not mistaken for "hits harder". Assumes stems add in power.
 */
export function loudnessTrimDb(rms: Record<string, number>, boostsDb: Record<string, number>) {
  let original = 0,
    boosted = 0;
  for (const [stem, value] of Object.entries(rms)) {
    original += value ** 2;
    boosted += (value * 10 ** ((boostsDb[stem] ?? 0) / 20)) ** 2;
  }
  if (!(original > 0) || !(boosted > 0)) return 0;
  return -10 * Math.log10(boosted / original);
}

export interface Enhancement {
  kind: "stem_boost" | "drum_emphasis";
  offsets_db: Record<string, number>;
  trim_db: number;
  stem: string;
  why: string;
}

export function makeEnhancement(
  records: readonly ListenRecord[],
  stems: string[],
  analysis: Analysis | null,
  moment: Moment,
  random = Math.random,
): Enhancement {
  const useDrums = stems.includes("drums") && random() < 0.5;
  const pick = useDrums ? { stem: "drums", why: "drum_emphasis" } : preferredStem(records, stems, analysis, moment);
  const offsets = { [pick.stem]: useDrums ? 4 : 3 };
  return {
    kind: useDrums ? "drum_emphasis" : "stem_boost",
    offsets_db: offsets,
    trim_db: Math.round(loudnessTrimDb(stemRmsAt(analysis, stems, moment), offsets) * 100) / 100,
    stem: pick.stem,
    why: pick.why,
  };
}
