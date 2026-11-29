import { useEffect, useState, type CSSProperties } from "react";
import type { PlaybackState } from "../../types";
import type { Listening } from "../index";
import { gridAt } from "../timeline";
import { useSource } from "./hooks";
import "./addon.css";

/** The add-on's strip on the Player screen: This hits, volume, quick toggles. */
export function PlayerAddon({
  listening,
  playback,
  onOpenLab,
  notify,
}: {
  listening: Listening;
  playback: PlaybackState;
  onOpenLab: () => void;
  notify: (message: string) => void;
}) {
  const { addon, sync, stems } = listening;
  const view = useSource(addon.subscribe.bind(addon), addon.getView());
  const status = useSource(sync.subscribe.bind(sync), sync.status);
  const [flash, setFlash] = useState(false);
  const [hasStems, setHasStems] = useState(false);
  useEffect(() => {
    let live = true;
    void stems.available(playback.trackId).then((found) => live && setHasStems(!!found));
    return () => {
      live = false;
    };
  }, [stems, playback.trackId, status.processing, view.mode]);
  const pc = !status.configured ? "unset" : status.online === true ? "online" : status.online === false ? "offline" : "unset";
  const toggleLoop = () => {
    if (view.loop) {
      addon.clearLoop();
      return;
    }
    const position = playback.currentTime;
    const grid = gridAt(addon.currentAnalysis(), position);
    const sections = addon.currentAnalysis()?.sections;
    if (grid.section_index !== null && sections) {
      const section = sections[grid.section_index];
      addon.setLoop(section.start, section.end);
    } else addon.setLoop(Math.max(0, position - 8), Math.max(position, 8));
  };
  return (
    <div className="glass lab-card">
      <button
        type="button"
        className={`glass-button is-prominent lab-hit ${flash ? "is-flash" : ""}`}
        disabled={!playback.isReady}
        onClick={() => {
          if (addon.hit()) {
            setFlash(true);
            window.setTimeout(() => setFlash(false), 140);
            navigator.vibrate?.(15);
          }
        }}
      >
        This hits
        {view.hitsThisPlay > 0 && <span className="lab-hit-count">×{view.hitsThisPlay}</span>}
      </button>
      <div className="lab-volume">
        <span className="eyebrow">Volume</span>
        <input
          className="range"
          type="range"
          min={0}
          max={100}
          aria-label="In-app volume"
          value={Math.round(playback.volume * 100)}
          style={{ "--p": playback.volume } as CSSProperties}
          onChange={(event) => listening.addon.engine.setVolume(Number(event.target.value) / 100)}
        />
        <span className="lab-volume-value">{Math.round(playback.volume * 100)}%</span>
      </div>
      <div className="lab-chips">
        <button type="button" className="glass-button is-compact" onClick={onOpenLab}>
          <span className="lab-dot" data-state={pc} />
          Lab
          {status.pendingRecords + status.pendingSongs > 0 ? ` · ${status.pendingRecords + status.pendingSongs} pending` : ""}
        </button>
        <button
          type="button"
          className="glass-button is-compact"
          aria-pressed={!!view.loop}
          disabled={!playback.isReady}
          onClick={toggleLoop}
        >
          {view.loop ? "Loop on" : "Loop"}
        </button>
        <button
          type="button"
          className="glass-button is-compact"
          aria-pressed={view.mode === "stems"}
          disabled={!playback.isReady || (!hasStems && view.mode !== "stems")}
          title={hasStems ? "Stem player" : "Stems appear after your PC processes this song"}
          onClick={async () => {
            if (view.mode === "stems") await stems.exit();
            else {
              const error = await stems.enter();
              if (error) notify(error);
              else onOpenLab();
            }
          }}
        >
          Stems
        </button>
      </div>
    </div>
  );
}
