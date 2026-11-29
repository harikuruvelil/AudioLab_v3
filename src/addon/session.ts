import { uuid } from "./ids";

export interface SessionState {
  id: string;
  started_ms: number;
  last_activity_ms: number;
  plays: number;
}

export const DEFAULT_SESSION_GAP_MIN = 20;

/**
 * A session is a run of plays whose gaps are under the threshold.
 * Returns the session to use at `now`, and whether it is new.
 */
export function resolveSession(
  previous: SessionState | null | undefined,
  now: number,
  gapMinutes = DEFAULT_SESSION_GAP_MIN,
  makeId: () => string = uuid,
): { session: SessionState; isNew: boolean } {
  if (previous && now - previous.last_activity_ms < gapMinutes * 60_000)
    return {
      session: { ...previous, last_activity_ms: Math.max(now, previous.last_activity_ms) },
      isNew: false,
    };
  return {
    session: { id: makeId(), started_ms: now, last_activity_ms: now, plays: 0 },
    isNew: true,
  };
}
