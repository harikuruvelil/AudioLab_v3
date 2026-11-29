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
  const [names, setNames] = useState<string[]>([]);
  const [, setTick] = useState(0);
  useEffect(() => stems.subscribe(() => setTick((t) => t + 1)), [stems]);
  const song = addon.songFor(playback.trackId);
  useEffect(() => {
    let live = true;
    void stems.namesFor(playback.trackId).then((found) => live && setNames(found));
    return () => {
      live = false;
    };
  }, [stems, playback.trackId, status.processing, status.pendingSongs, status.lastOkMs, song?.assets_ready, view.mode]);
  const stemState = view.stems;
  const audible = (name: string) =>
    !stemState ? true : stemState.solo ? stemState.solo === name : !stemState.muted.includes(name);
  const stemNote = names.length
    ? stems.isLoading
      ? "Loading stems…"
      : stemState
        ? "Stem mix · tap a stem to bring it back"
        : "Original · tap a stem to turn it off"
    : !song
      ? "Stems: preparing this song"
      : song.status === "local" || song.status === "uploading"
        ? !status.configured
          ? "Stems: connect your PC in Lab"
          : status.online === false
            ? "Stems: waiting for your PC"
            : "Stems: sending to your PC"
        : song.status === "failed"
          ? "Stems: PC couldn't process this song"
          : song.assets_ready
            ? "Stems: none for this song"
            : song.status === "done"
              ? "Stems: downloading"
              : `Stems: processing on PC${song.stage ? ` (${song.stage})` : ""}`;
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
      </div>
      <div className="lab-stems" aria-label="Stems">
        <div className="lab-stem-chips">
          {(names.length ? names : ["vocals", "drums", "bass", "other"]).map((name) => (
            <button
              key={name}
              type="button"
              className="glass-button is-compact lab-stem-chip"
              aria-pressed={!!names.length && audible(name)}
              disabled={!names.length || !playback.isReady || stems.isLoading || view.mode === "ab_test"}
              onClick={async () => {
                const error = await stems.toggle(name);
                if (error) notify(error);
              }}
            >
              {name[0].toUpperCase() + name.slice(1)}
            </button>
          ))}
        </div>
        <p className="lab-stem-note">{stemNote}</p>
      </div>
    </div>
  );
}
