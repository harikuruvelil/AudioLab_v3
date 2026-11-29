import { useEffect, useState, type CSSProperties } from "react";
import type { Listening } from "../index";
import { writeAddonFlag } from "../flag";
import { useSource } from "./hooks";
import type { SyncConfig } from "../sync";
import type { SongEntry } from "../store";
import "./addon.css";

const ago = (ms: number | null) => {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

/** Listening lab: status, stem player, A/B test and add-on settings. */
export function LabSheet({
  listening,
  tracks,
  notify,
}: {
  listening: Listening;
  tracks: { id: string; displayName: string }[];
  notify: (message: string) => void;
}) {
  const { addon, sync, stems, ab, variations } = listening;
  const view = useSource(addon.subscribe.bind(addon), addon.getView());
  const status = useSource(sync.subscribe.bind(sync), sync.status);
  const trial = useSource(ab.subscribe.bind(ab), ab.trial);
  const [songs, setSongs] = useState<SongEntry[]>(addon.allSongs());
  useEffect(() => {
    const t = window.setInterval(() => setSongs(addon.allSongs()), 1000);
    return () => clearInterval(t);
  }, [addon]);
  const config = sync.getConfig();
  const [url, setUrl] = useState(config?.url ?? "");
  const [key, setKey] = useState(config?.key ?? "");
  const [autoUpload, setAutoUpload] = useState(config?.autoUpload ?? true);
  const [vary, setVary] = useState(variations.enabled);
  const [gap, setGap] = useState(addon.sessionGapMin);
  const name = (trackId: string) => tracks.find((t) => t.id === trackId)?.displayName ?? trackId.slice(0, 8);
  const pc = !status.configured
    ? "Not set up"
    : status.online === true
      ? "Online"
      : status.online === false
        ? "Offline"
        : "Checking…";
  const save = async () => {
    const next: SyncConfig = { url, key, autoUpload };
    await sync.setConfig(next);
    notify("PC settings saved.");
  };
  const exportLocal = async () => {
    const records = await addon.store.allRecords();
    const blob = new Blob([JSON.stringify(records)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `audiolab-v3-listening-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  return (
    <>
      <section className="fx-section">
        <div className="fx-heading">
          <h4>
            <span className="lab-dot" data-state={status.online ? "online" : status.online === false ? "offline" : "unset"} />
            PC {pc}
          </h4>
          <button type="button" className="glass-button is-compact" onClick={() => void sync.run()}>
            Sync now
          </button>
        </div>
        <div className="group group--padded">
          <dl className="lab-kv">
            <dt>Events waiting</dt>
            <dd>{status.pendingRecords}</dd>
            <dt>Songs to send</dt>
            <dd>{status.pendingSongs}</dd>
            <dt>Processing on PC</dt>
            <dd>
              {status.processing}
              {status.queue ? ` (queue ${status.queue.waiting}${status.queue.running ? ", 1 running" : ""})` : ""}
            </dd>
            <dt>Last contact</dt>
            <dd>{ago(status.lastOkMs)}</dd>
            {status.lastError && (
              <>
                <dt>Last problem</dt>
                <dd>{status.lastError}</dd>
              </>
            )}
          </dl>
        </div>
        {songs.length > 0 && (
          <ul className="group group--padded lab-song-list">
            {songs.map((song) => (
              <li key={song.track_id}>
                <span>{name(song.track_id)}</span>
                <span>
                  {song.assets_ready ? "stems ready" : song.status === "processing" && song.stage ? `processing: ${song.stage}` : song.status}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="footnote">
          Everything is saved on this phone first. It syncs by itself whenever your PC answers.
        </p>
      </section>

      {view.stems && (
        <section className="fx-section">
          <div className="fx-heading">
            <h4>Stem player</h4>
            <button type="button" className="glass-button is-compact" onClick={() => void stems.exit()}>
              Back to full mix
            </button>
          </div>
          <div className="group group--padded">
            {view.stems.names.map((stem) => {
              const db = view.stems!.gains_db[stem] ?? 0;
              return (
                <div className="lab-stem-row" key={stem}>
                  <span>{stem}</span>
                  <button
                    type="button"
                    className="glass-button is-compact"
                    aria-pressed={view.stems!.solo === stem}
                    onClick={() => stems.setSolo(stem)}
                  >
                    S
                  </button>
                  <button
                    type="button"
                    className="glass-button is-compact"
                    aria-pressed={view.stems!.muted.includes(stem)}
                    onClick={() => stems.toggleMute(stem)}
                  >
                    M
                  </button>
                  <input
                    className="range"
                    type="range"
                    min={-12}
                    max={6}
                    step={0.5}
                    value={db}
                    aria-label={`${stem} gain`}
                    style={{ "--p": (db + 12) / 18 } as CSSProperties}
                    onChange={(e) => stems.setGain(stem, Number(e.target.value), false)}
                    onPointerUp={(e) => stems.setGain(stem, Number((e.target as HTMLInputElement).value), true)}
                    onKeyUp={(e) => stems.setGain(stem, Number((e.target as HTMLInputElement).value), true)}
                  />
                  <span>{db > 0 ? "+" : ""}{db} dB</span>
                </div>
              );
            })}
          </div>
          <p className="footnote">S = solo, M = mute. Stems follow speed, reverb and EQ like the full mix.</p>
        </section>
      )}

      <section className="fx-section">
        <div className="fx-heading">
          <h4>Blind A/B test</h4>
        </div>
        <div className="group group--padded">
          {!trial || trial.phase === "done" ? (
            <>
              {trial?.phase === "done" && <p className="footnote">Saved. Thanks. Start another any time.</p>}
              <button
                type="button"
                className="glass-button is-block"
                onClick={async () => {
                  ab.close();
                  const error = await ab.prepare();
                  if (error) notify(error);
                }}
              >
                Start a test on this song
              </button>
            </>
          ) : (
            <>
              <p className="footnote">
                One moment you engaged with, played twice. One version is changed. Which hit harder?
              </p>
              <div className="lab-ab-buttons">
                <button type="button" className="glass-button is-wide" onClick={() => ab.play()}>
                  {trial.phase === "playing_A" ? "Playing A…" : trial.phase === "playing_B" ? "Playing B…" : "Play A then B"}
                </button>
                <button type="button" className="glass-button" onClick={() => ab.play("A")}>Replay A</button>
                <button type="button" className="glass-button" onClick={() => ab.play("B")}>Replay B</button>
                <button type="button" className="glass-button is-prominent" onClick={() => ab.pick("A")}>A hit harder</button>
                <button type="button" className="glass-button is-prominent" onClick={() => ab.pick("B")}>B hit harder</button>
                <button type="button" className="glass-button is-wide" onClick={() => ab.pick("none")}>No difference</button>
              </div>
            </>
          )}
        </div>
        <p className="footnote">Needs stems for this song. Levels are matched so the louder one doesn't win by default.</p>
      </section>

      <section className="fx-section">
        <div className="fx-heading">
          <h4>PC connection</h4>
        </div>
        <div className="group group--padded">
          <label className="row row--stack">
            <span className="row-label">PC address (Tailscale HTTPS)</span>
            <input
              className="lab-input"
              type="url"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              placeholder="https://your-pc.your-tailnet.ts.net"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
            />
          </label>
          <label className="row row--stack">
            <span className="row-label">Secret key</span>
            <input
              className="lab-input"
              type="password"
              autoCapitalize="off"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
          <label className="row">
            <span className="row-label">Send new songs to PC</span>
            <input type="checkbox" role="switch" className="switch" checked={autoUpload} onChange={(e) => setAutoUpload(e.target.checked)} />
          </label>
          <button type="button" className="glass-button is-prominent is-block" onClick={() => void save()}>
            Save and connect
          </button>
        </div>
      </section>

      <section className="fx-section">
        <div className="fx-heading">
          <h4>Experiment settings</h4>
        </div>
        <div className="group group--padded">
          <label className="row">
            <span className="row-label">Small random variations (stem mode)</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={vary}
              onChange={(e) => {
                setVary(e.target.checked);
                void variations.setEnabled(e.target.checked);
              }}
            />
          </label>
          <label className="row">
            <span className="row-label">New session after (minutes)</span>
            <input
              className="lab-input"
              style={{ maxWidth: "5em" }}
              type="number"
              min={1}
              max={240}
              value={gap}
              onChange={(e) => {
                const value = Math.max(1, Math.min(240, Number(e.target.value) || 20));
                setGap(value);
                addon.sessionGapMin = value;
                void addon.store.set("session_gap_min", value);
              }}
            />
          </label>
          <button type="button" className="glass-button is-block" onClick={() => void exportLocal()}>
            Save a copy of my listening data
          </button>
          <button
            type="button"
            className="glass-button is-destructive is-block"
            onClick={() => {
              writeAddonFlag(false);
              location.reload();
            }}
          >
            Turn the add-on off
          </button>
        </div>
        <p className="footnote">
          Off makes v3 behave exactly like v2. Turn it back on by opening the app with ?addon=on. Hardware volume
          buttons can't be read by a web app, so the volume slider above is logged instead.
        </p>
      </section>
    </>
  );
}
