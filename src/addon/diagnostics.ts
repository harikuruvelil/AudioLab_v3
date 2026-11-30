import type { TapeAudioEngine } from "../audioEngine";
import type { ListeningAddon } from "./addon";
import { uuid } from "./ids";
import type { StemController } from "./stems/controller";
import type { ListeningStore } from "./store";

interface Boot {
  id: string;
  started_ms: number;
  last_beat_ms: number;
  hidden: boolean;
  hidden_ms: number | null;
  mode: string;
  playing: boolean;
  track_mb: number;
  stems_mb: number;
  track_id: string | null;
}

const KEY = "boot";
const mb = (bytes: number) => Math.round(bytes / 1048576);

/**
 * Records one `app_boot` fact per page load, with what the previous page was
 * doing when it last checked in. A previous page that was visible and checked
 * in seconds ago, then never said goodbye, was killed (iOS reloads a page that
 * runs out of memory).
 */
export async function startDiagnostics(
  store: ListeningStore,
  addon: ListeningAddon,
  engine: TapeAudioEngine,
  stems: StemController,
): Promise<() => void> {
  const now = Date.now();
  const prev = await store.get<Boot>(KEY);
  const nav = (performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined)?.type ?? null;
  addon.logDiag("app_boot", {
    navigation: nav,
    standalone: !!window.matchMedia?.("(display-mode: standalone)").matches,
    user_agent: navigator.userAgent,
    prev: prev
      ? {
          ...prev,
          uptime_s: Math.round((prev.last_beat_ms - prev.started_ms) / 1000),
          silent_s: Math.round((now - prev.last_beat_ms) / 1000),
          likely_killed: !prev.hidden && now - prev.last_beat_ms < 20_000,
        }
      : null,
  });
  const boot: Boot = {
    id: uuid(),
    started_ms: now,
    last_beat_ms: now,
    hidden: document.hidden,
    hidden_ms: null,
    mode: addon.getView().mode,
    playing: false,
    track_mb: 0,
    stems_mb: 0,
    track_id: null,
  };
  const beat = () => {
    const snap = engine.getSnapshot();
    const track = engine.getTrackBuffer();
    boot.last_beat_ms = Date.now();
    boot.mode = addon.getView().mode;
    boot.playing = snap.isPlaying;
    boot.track_id = snap.trackId;
    boot.track_mb = track ? mb(track.length * track.numberOfChannels * 4) : 0;
    boot.stems_mb = mb(stems.decodedBytes());
    void store.set(KEY, { ...boot }).catch(() => {});
  };
  const visibility = () => {
    boot.hidden = document.hidden;
    boot.hidden_ms = document.hidden ? Date.now() : null;
    beat();
  };
  const goodbye = () => {
    boot.hidden = true;
    boot.hidden_ms = Date.now();
    beat();
  };
  beat();
  const timer = window.setInterval(beat, 3000);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", goodbye);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", visibility);
    window.removeEventListener("pagehide", goodbye);
  };
}
