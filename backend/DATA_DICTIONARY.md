# AudioLab v3 dataset: data dictionary

Made by `scripts/export.py`. One folder per export, one Parquet file per table.
All song positions are **song time**: seconds into the original, unslowed audio.
Wall-clock times are UTC (`t_wall`) or milliseconds since 1970 (`*_ms`).

Raw records are facts, never conclusions. Interpretation (what you "liked") is left to later analysis.

## events.parquet (one row per event)

| Column | Meaning |
| --- | --- |
| `id` | Client-made UUID. Unique; re-sent records are dropped on the PC. |
| `type` | What happened. See event types below. |
| `reliability` | Default signal strength: `explicit`, `implicit_strong`, `implicit_weak`, `state`, `lifecycle`. Weak events are kept, never filtered. |
| `t_wall`, `t_wall_ms` | When it happened (phone clock). |
| `schema`, `app_version` | Record format and app version, for re-analysis later. |
| `file_hash` | SHA-256 of the exact file bytes on the phone. |
| `song_id` | Canonical song (decoded-audio hash, or Chromaprint match). Same song in a renamed or re-tagged file gets the same `song_id`. |
| `track_id` | The phone library's own id for the file. |
| `session_id` | Run of plays with gaps under the session gap (default 20 min). |
| `play_id` | One play of one song, start to end. |
| `position_s` | Playback position in song time when the record was made. |
| `event_position_s` | The position the event is about (tap position, seek target, loop start). |
| `section_index`, `section_label`, `bar` | Musical grid at `event_position_s`, from the PC's structure analysis. Labels are names (verse, chorus) with allin1, else letters A/B/C (same letter = similar sound). |
| `is_playing`, `mode` | Playing or not; `normal`, `stems` or `ab_test`. |
| `speed` | Tape speed (0.5 to 1.5). Pitch moves with speed. |
| `volume` | In-app volume slider, 0 to 1. Hardware volume buttons can't be read by a web app. |
| `reverb_enabled`, `reverb_preset`, `reverb_wet` | Reverb state. |
| `eq_enabled`, `eq_preset`, `eq_json` | EQ state; `eq_json` lists every band (type, Hz, dB, Q, on). |
| `stems_active`, `stem_solo`, `stems_json` | Stem player state: gains (dB), solo, muted list. |
| `loop_json` | Active loop `{start, end}` in song time, if any. |
| `variation_json` | Active random variation, if any (stem, dB, section). |
| `ab_trial_id` | A/B trial this event belongs to. |
| `client_section_index` | Section the phone knew at the time (null before analysis was downloaded). |
| `ctx_local_hour`, `ctx_weekday`, `ctx_tz_offset_min` | Local time context. Weekday 0 = Sunday. |
| `ctx_session_elapsed_s`, `ctx_plays_in_session` | How far into the session. |
| `ctx_page_visible`, `ctx_standalone`, `ctx_online` | App in foreground; opened from the Home Screen; network up. |
| `data_json` | The event's own fields (see below). |
| `f_<stem>_<feature>` | Frame features at `event_position_s` for `mix` and each stem (see features). |
| `emb_mert_mix_section` | MERT embedding (768 floats) of the full mix for that section. |

### Event types and their `data_json`

| Type | Reliability | Fields |
| --- | --- | --- |
| `hit` | explicit | `position` |
| `stem_solo` | explicit | `stem`, `from`, `to`, `action` |
| `ab_pick` | explicit | `trial_id`, `choice` (A/B/none), `picked` (enhanced/original/no_difference), `enhanced_slot`, `enhancement` |
| `seek_back` | implicit_strong | `from`, `to`, `delta`, `target_section` |
| `replay_section` | implicit_strong | as seek_back, landing within 1.5 s of a section start |
| `loop_set` / `loop_clear` | strong / weak | `start`, `end` |
| `replay_song` | implicit_strong | same song started again right after its last play |
| `seek_forward` | implicit_weak | `from`, `to`, `delta`, `small` |
| `pause` | implicit_weak | `position`, `by` (user, lock_screen, system) |
| `play_end` | implicit_weak | `reason`, `end_position`, `was_paused`, `paused_for_s`, `end_estimated` |
| `volume_change`, `speed_change`, `eq_change`, `reverb_change` | weak / state | `from`, `to` (one row per slider drag) |
| `stem_change` | implicit_weak | `stem`, `action` (mute, unmute, gain), `from_db`, `to_db` |
| `play_start` | lifecycle | `how`, `start_position`, `previous_play_id`, `previous_track_id` |
| `resume` | lifecycle | `position`, `paused_for_s` |
| `ab_present`, `ab_play` | state | trial setup and each clip played (which slot, enhanced or not) |
| `variation_start` / `variation_end` | state | variation details |
| `loop_wrap` | state | automatic jump back to a loop start (not a user seek) |
| `mode_change` | state | `from`, `to` |
| `session_start`, `app_foreground`, `app_background`, `audio_interruption`, `track_imported` | lifecycle | context |

**End reasons:** `finished`, `skipped_next`, `previous`, `chose_other`, `paused_never_resumed`, `app_closed` (page killed; estimated), `track_removed`, `unknown`.

**How a play started:** `picked`, `queue_pick`, `queue_next`, `auto_next`, `skip_next`, `previous`, `replay`, `lock_screen`, `unknown`.

## exposure.parquet (what was actually heard)

One row per continuous listened range with one fixed state. Ranges you listened through without reacting are the comparison point for every signal.

| Column | Meaning |
| --- | --- |
| `start_s`, `end_s` | Song-time range heard. |
| `song_seconds` | `end_s - start_s`. |
| `wall_seconds` | Clock time it took (longer than `song_seconds` when slowed). |
| `background` | Screen locked or app in background during the range. |
| `end_estimated` | The page was killed; end is the last 5 s heartbeat. |
| `closed_by` | Why the range ended: pause, seek, speed_change, eq_change, ended, background, recovered... |
| `start_section_index`, `start_section_label` | Section at the start of the range. |
| `mean_<stem>_<feature>` | Mean feature over the range. |
| (plus every snapshot column from events) | State during the range. |

## plays.parquet

`play_id`, `session_id`, `song_id`, `started`, `how_started`, `start_position`, `end_reason`, `end_position`, `end_estimated`, `song_seconds_heard`, `previous_play_id`, `previous_track_id`, `next_track_id`. This is the listening path.

## songs.parquet, sections.parquet, embeddings.parquet, model_runs.parquet

- **songs**: `song_id`, tags from the file (`title`, `artist`, `album`), `duration`, `tempo`, `key`.
- **sections**: `song_id`, `section_index`, `start`, `end`, `label`, mean features per stem.
- **embeddings**: `song_id`, `model` (`mert` or `clap`), `stem`, `section_index` (-1 = whole song), `vector`.
- **model_runs**: every analysis step per song with `model`, `version`, `seconds` and details, so results can be re-made with better models and compared.

## Frame features (features.parquet on the PC, joined above)

Every 0.5 s, for `mix`, `vocals`, `drums`, `bass`, `other`:

| Feature | Meaning |
| --- | --- |
| `rms_db` | Level (dBFS). |
| `lufs_m` | Momentary loudness (LUFS-style, 0.4 s, mono approximation). |
| `sub_db`, `bass_db` | Energy 20-60 Hz and 60-250 Hz (dB). |
| `bass_ratio` | Share of total energy in 60-250 Hz. |
| `onset_mean`, `onset_max` | Onset strength: punch / attacks. |
| `centroid_hz` | Spectral centroid: brightness. |
| `flux` | Spectral flux: how fast the spectrum changes. |
| `novelty` | Timbre change from the previous frame (MFCC distance). |
| `vocal_rel_db`, `vocal_present` | (mix rows) vocal stem level relative to the mix, and a 0/1 presence flag. |
