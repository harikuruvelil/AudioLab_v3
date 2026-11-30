/**
 * Raw, append-only listening records. They store facts (what was heard, the
 * full playback state, what was done), never interpretations.
 */
export const SCHEMA_VERSION = 1;

export type Reliability =
  | "explicit"
  | "implicit_strong"
  | "implicit_weak"
  | "exposure"
  | "state"
  | "lifecycle";

/** Default reliability tag per event type. Weak events are kept, never dropped. */
export const RELIABILITY: Record<string, Reliability> = {
  hit: "explicit",
  stem_solo: "explicit",
  ab_pick: "explicit",
  seek_back: "implicit_strong",
  replay_section: "implicit_strong",
  loop_set: "implicit_strong",
  replay_song: "implicit_strong",
  loop_clear: "implicit_weak",
  seek_forward: "implicit_weak",
  volume_change: "implicit_weak",
  pause: "implicit_weak",
  play_end: "implicit_weak",
  stem_change: "implicit_weak",
  exposure: "exposure",
  speed_change: "state",
  eq_change: "state",
  reverb_change: "state",
  mode_change: "state",
  variation_start: "state",
  variation_end: "state",
  ab_present: "state",
  ab_play: "state",
  loop_wrap: "state",
  resume: "lifecycle",
  play_start: "lifecycle",
  session_start: "lifecycle",
  app_foreground: "lifecycle",
  app_boot: "lifecycle",
  app_background: "lifecycle",
  audio_interruption: "lifecycle",
  track_imported: "lifecycle",
  recovered_open_play: "lifecycle",
};

export type Mode = "normal" | "stems" | "ab_test";

export interface StemState {
  active: boolean;
  names: string[];
  gains_db: Record<string, number>;
  solo: string | null;
  muted: string[];
}

export interface Snapshot {
  track_id: string | null;
  file_hash: string | null;
  song_id: string | null;
  play_id: string | null;
  session_id: string;
  position_s: number | null;
  duration_s: number | null;
  section_index: number | null;
  section_label: string | null;
  bar: number | null;
  beat_in_bar: number | null;
  is_playing: boolean;
  speed: number;
  reverb: { enabled: boolean; preset: string; wet: number };
  eq: {
    enabled: boolean;
    preset: string | null;
    bands: { id: string; type: string; f: number; gain_db: number; q: number; on: boolean }[];
  };
  volume: number;
  stems: StemState | null;
  mode: Mode;
  loop: { start: number; end: number } | null;
  variation: Record<string, unknown> | null;
  ab_trial_id: string | null;
  context: {
    local_hour: number;
    weekday: number;
    tz_offset_min: number;
    session_elapsed_s: number;
    plays_in_session: number;
    page_visible: boolean;
    standalone: boolean;
    online: boolean;
  };
}

export interface ListenRecord {
  id: string;
  kind: "event" | "range";
  type: string;
  reliability: Reliability;
  schema: number;
  app_version: string;
  /** Wall-clock ms since epoch when the record was made. */
  t_wall_ms: number;
  snapshot: Snapshot;
  data: Record<string, unknown>;
}

export interface ExposureRange {
  start_s: number;
  end_s: number;
  wall_start_ms: number;
  wall_end_ms: number;
  background: boolean;
  end_estimated: boolean;
  closed_by: string;
}

export type EndReason =
  | "finished"
  | "skipped_next"
  | "previous"
  | "chose_other"
  | "paused_never_resumed"
  | "app_closed"
  | "track_removed"
  | "unknown";

export type StartHow =
  | "picked"
  | "queue_pick"
  | "queue_next"
  | "auto_next"
  | "skip_next"
  | "previous"
  | "replay"
  | "lock_screen"
  | "unknown";

/** How the next play started tells us why the current one ended. */
export function endReasonForNextStart(how: StartHow): EndReason {
  switch (how) {
    case "skip_next":
    case "lock_screen":
      return "skipped_next";
    case "previous":
      return "previous";
    case "picked":
    case "queue_pick":
      return "chose_other";
    case "auto_next":
    case "queue_next":
      return "finished";
    default:
      return "unknown";
  }
}
