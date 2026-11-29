import type { ExposureRange } from "./events";

/**
 * Tracks continuous listened ranges in song time. A range is open only while
 * audio is playing with one fixed state. Any state change closes the current
 * range and opens a new one, so each range has exactly one state snapshot.
 */
export interface OpenRange<S> {
  start_s: number;
  wall_start_ms: number;
  background: boolean;
  snapshot: S;
  /** Last confirmed position (heartbeat), for recovery if the page is killed. */
  checkpoint_s: number;
  checkpoint_ms: number;
}

export class ExposureTracker<S> {
  private open: OpenRange<S> | null = null;
  constructor(
    private sink: (range: ExposureRange, snapshot: S) => void,
    private minSpan = 0.05,
  ) {}
  get current() {
    return this.open;
  }
  start(position: number, now: number, snapshot: S, background = false) {
    if (this.open) this.close(position, now, "restart");
    this.open = {
      start_s: position,
      wall_start_ms: now,
      background,
      snapshot,
      checkpoint_s: position,
      checkpoint_ms: now,
    };
  }
  checkpoint(position: number, now: number) {
    if (!this.open) return null;
    this.open.checkpoint_s = position;
    this.open.checkpoint_ms = now;
    return this.open;
  }
  close(position: number, now: number, closedBy: string, estimated = false) {
    const open = this.open;
    this.open = null;
    if (!open) return null;
    const end = Math.max(open.start_s, position);
    if (end - open.start_s < this.minSpan) return null;
    const range: ExposureRange = {
      start_s: round(open.start_s),
      end_s: round(end),
      wall_start_ms: open.wall_start_ms,
      wall_end_ms: now,
      background: open.background,
      end_estimated: estimated,
      closed_by: closedBy,
    };
    this.sink(range, open.snapshot);
    return range;
  }
  /** Rebuild a range left open by a page that was killed. */
  static recover<S>(open: OpenRange<S>): ExposureRange | null {
    if (open.checkpoint_s - open.start_s < 0.05) return null;
    return {
      start_s: round(open.start_s),
      end_s: round(open.checkpoint_s),
      wall_start_ms: open.wall_start_ms,
      wall_end_ms: open.checkpoint_ms,
      background: open.background,
      end_estimated: true,
      closed_by: "recovered",
    };
  }
}

const round = (value: number) => Math.round(value * 1000) / 1000;
