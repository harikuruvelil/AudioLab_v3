"""Export one analysis-ready dataset (Parquet) + a data dictionary.

    python scripts/export.py            -> <data>/exports/<timestamp>/
"""
from __future__ import annotations

import json
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from audiolab_backend.config import Settings  # noqa: E402
from audiolab_backend.dataset import Dataset  # noqa: E402
from audiolab_backend.db import Database  # noqa: E402


def flat_snapshot(snap: dict) -> dict:
    ctx = snap.get("context") or {}
    stems = snap.get("stems") or {}
    rev = snap.get("reverb") or {}
    eq = snap.get("eq") or {}
    return {
        "session_id": snap.get("session_id"),
        "play_id": snap.get("play_id"),
        "track_id": snap.get("track_id"),
        "position_s": snap.get("position_s"),
        "is_playing": snap.get("is_playing"),
        "mode": snap.get("mode"),
        "speed": snap.get("speed"),
        "volume": snap.get("volume"),
        "reverb_enabled": rev.get("enabled"),
        "reverb_preset": rev.get("preset"),
        "reverb_wet": rev.get("wet"),
        "eq_enabled": eq.get("enabled"),
        "eq_preset": eq.get("preset"),
        "eq_json": json.dumps(eq.get("bands")) if eq else None,
        "stems_active": bool(stems.get("active")) if stems else False,
        "stem_solo": stems.get("solo") if stems else None,
        "stems_json": json.dumps(stems) if stems else None,
        "loop_json": json.dumps(snap.get("loop")) if snap.get("loop") else None,
        "variation_json": json.dumps(snap.get("variation")) if snap.get("variation") else None,
        "ab_trial_id": snap.get("ab_trial_id"),
        "client_section_index": snap.get("section_index"),
        "ctx_local_hour": ctx.get("local_hour"),
        "ctx_weekday": ctx.get("weekday"),
        "ctx_tz_offset_min": ctx.get("tz_offset_min"),
        "ctx_session_elapsed_s": ctx.get("session_elapsed_s"),
        "ctx_plays_in_session": ctx.get("plays_in_session"),
        "ctx_page_visible": ctx.get("page_visible"),
        "ctx_standalone": ctx.get("standalone"),
        "ctx_online": ctx.get("online"),
    }


def event_position(record: dict) -> float | None:
    d = record.get("data") or {}
    for key in ("position", "to", "start", "end_position", "start_position"):
        if isinstance(d.get(key), (int, float)):
            return float(d[key])
    pos = (record.get("snapshot") or {}).get("position_s")
    return float(pos) if isinstance(pos, (int, float)) else None


def build(ds: Dataset) -> dict[str, pd.DataFrame]:
    events, ranges = [], []
    for r in ds.records:
        file_hash, song_id = ds.song_of(r)
        base = {
            "id": r["id"], "type": r["type"], "reliability": r.get("reliability"),
            "t_wall": pd.to_datetime(r["t_wall_ms"], unit="ms", utc=True), "t_wall_ms": r["t_wall_ms"],
            "schema": r.get("schema"), "app_version": r.get("app_version"),
            "file_hash": file_hash, "song_id": song_id, **flat_snapshot(r.get("snapshot") or {}),
        }
        if r["kind"] == "range":
            d = r["data"]
            sec_a, label_a, _ = ds.section_at(song_id, d["start_s"])
            ranges.append({
                **base, "start_s": d["start_s"], "end_s": d["end_s"], "song_seconds": d["end_s"] - d["start_s"],
                "wall_seconds": (d["wall_end_ms"] - d["wall_start_ms"]) / 1000, "background": d.get("background"),
                "end_estimated": d.get("end_estimated"), "closed_by": d.get("closed_by"),
                "start_section_index": sec_a, "start_section_label": label_a,
                **ds.features_over(song_id, d["start_s"], d["end_s"]),
            })
            continue
        t = event_position(r)
        section, label, bar = ds.section_at(song_id, t)
        emb = ds.embeddings(song_id) if song_id else None
        mert = emb.get("mert_sections_mix")[section].astype(np.float32).tolist() if emb is not None and section is not None and "mert_sections_mix" in emb and section < len(emb["mert_sections_mix"]) else None
        events.append({
            **base, "event_position_s": t, "section_index": section, "section_label": label, "bar": bar,
            "data_json": json.dumps(r.get("data")), **ds.features_at(song_id, t), "emb_mert_mix_section": mert,
        })
    ev = pd.DataFrame(events)
    rg = pd.DataFrame(ranges)
    plays = []
    if not ev.empty:
        starts = ev[ev["type"] == "play_start"]
        ends = ev[ev["type"] == "play_end"].set_index("play_id") if "play_id" in ev else pd.DataFrame()
        for _, s in starts.iterrows():
            d = json.loads(s["data_json"])
            e = ends.loc[s["play_id"]] if s["play_id"] in ends.index else None
            if isinstance(e, pd.DataFrame):
                e = e.iloc[-1]
            ed = json.loads(e["data_json"]) if e is not None else {}
            heard = rg[rg["play_id"] == s["play_id"]]["song_seconds"].sum() if not rg.empty else 0.0
            plays.append({
                "play_id": s["play_id"], "session_id": s["session_id"], "song_id": s["song_id"], "file_hash": s["file_hash"],
                "track_id": s["track_id"], "started": s["t_wall"], "how_started": d.get("how"),
                "start_position": d.get("start_position"), "previous_play_id": d.get("previous_play_id"),
                "previous_track_id": d.get("previous_track_id"), "end_reason": ed.get("reason"),
                "end_position": ed.get("end_position"), "end_estimated": ed.get("end_estimated", False),
                "song_seconds_heard": heard,
            })
    pl = pd.DataFrame(plays)
    if not pl.empty:
        pl = pl.sort_values("started")
        nxt = pl.set_index("previous_play_id")["track_id"].to_dict()
        pl["next_track_id"] = pl["play_id"].map(nxt)
    songs, sections, embs = [], [], []
    for song_id, row in ds.songs.items():
        s = ds.structure(song_id) or {}
        songs.append({"song_id": song_id, "title": row.get("title"), "artist": row.get("artist"), "album": row.get("album"),
                      "duration": row.get("duration"), "tempo": s.get("tempo"), "key": s.get("key"),
                      "tags_json": row.get("tags_json")})
        for i, sec in enumerate(s.get("sections", [])):
            sections.append({"song_id": song_id, "section_index": i, **sec, **ds.features_over(song_id, sec["start"], sec["end"])})
        emb = ds.embeddings(song_id) or {}
        for key, arr in emb.items():
            if key.startswith(("mert_sections_", "clap_sections_")):
                model, _, stem = key.partition("_sections_")
                for i, vec in enumerate(arr):
                    embs.append({"song_id": song_id, "model": model, "stem": stem, "section_index": i,
                                 "vector": vec.astype(np.float32).tolist()})
            elif key in ("mert_song", "clap_song"):
                embs.append({"song_id": song_id, "model": key.split("_")[0], "stem": "mix", "section_index": -1,
                             "vector": arr.astype(np.float32).tolist()})
    outputs = pd.DataFrame([dict(r) for sid in ds.songs for r in ds.db.outputs(sid)])
    return {"events": ev, "exposure": rg, "plays": pl, "songs": pd.DataFrame(songs), "sections": pd.DataFrame(sections),
            "embeddings": pd.DataFrame(embs), "model_runs": outputs}


def main() -> Path:
    settings = Settings()
    ds = Dataset(settings, Database(settings.db_path))
    tables = build(ds)
    out = settings.exports / datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    out.mkdir(parents=True, exist_ok=True)
    for name, df in tables.items():
        df.to_parquet(out / f"{name}.parquet", index=False)
        print(f"{name:12s} {len(df):7d} rows")
    shutil.copyfile(Path(__file__).resolve().parents[1] / "DATA_DICTIONARY.md", out / "DATA_DICTIONARY.md")
    print(f"exported to {out}")
    return out


if __name__ == "__main__":
    main()
