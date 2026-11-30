import type { TapeAudioEngine } from "../audioEngine";
import { ListeningAddon } from "./addon";
import { startDiagnostics } from "./diagnostics";
import { AbRunner } from "./abRunner";
import { ListeningStore } from "./store";
import { StemController } from "./stems/controller";
import { SyncQueue } from "./sync";
import { Variations } from "./variations";

export { ADDON_ENABLED, writeAddonFlag } from "./flag";

export interface Listening {
  addon: ListeningAddon;
  sync: SyncQueue;
  stems: StemController;
  ab: AbRunner;
  variations: Variations;
  dispose(): void;
}

/**
 * Wire the add-on to an existing engine. Everything is wrapped so that a
 * failure here (IndexedDB blocked, private mode) never affects playback.
 */
export function createListening(
  engine: TapeAudioEngine,
  getTrackBlob: (trackId: string) => Promise<Blob | undefined>,
): Listening {
  const store = new ListeningStore();
  const addon = new ListeningAddon(engine, store, { getTrackBlob });
  const stems = new StemController(engine, addon);
  const sync = new SyncQueue(store, () => addon.allSongs(), {
    getTrackBlob,
    onSongUpdate: (song) => addon.updateSong(song),
  });
  const ab = new AbRunner(addon, stems);
  const variations = new Variations(addon, stems);
  const offLoad = engine.onAction((action) => {
    if (action.type === "load" || action.type === "cleared") {
      stems.reset();
      ab.close();
      variations.end();
    }
  });
  let disposed = false;
  let stopDiagnostics: (() => void) | null = null;
  const wake = () => {
    if (!document.hidden) sync.kick(500);
  };
  void (async () => {
    try {
      await navigator.storage?.persist?.().catch(() => false);
      await addon.init();
      stopDiagnostics = await startDiagnostics(store, addon, engine, stems).catch(() => null);
      await sync.init();
      await variations.init();
      if (disposed) return;
      addon.onRecord(() => sync.kick(5000));
      document.addEventListener("visibilitychange", wake);
      window.addEventListener("online", wake);
      sync.kick(1000);
      void store.pruneSynced().catch(() => 0);
    } catch (error) {
      console.warn("[listening] add-on unavailable", error);
    }
  })();
  return {
    addon,
    sync,
    stems,
    ab,
    variations,
    dispose() {
      disposed = true;
      offLoad();
      stopDiagnostics?.();
      addon.dispose();
      sync.stop();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    },
  };
}
