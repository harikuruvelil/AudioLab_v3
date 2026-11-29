"""Shared loading for export and report: raw records + per-song analysis, joined in song time."""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .config import Settings
from .db import Database

FEATURE_COLS = ["rms_db", "lufs_m", "sub_db", "bass_db", "onset_mean", "onset_max", "centroid_hz", "flux", "novelty"]


class Dataset:
    def __init__(self, settings: Settings, db: Database):
        self.settings = settings
        self.db = db
        self.records = db.all_events()
        files = {r["file_hash"]: dict(r) for r in db.all_files()}
        self.track_to_hash: dict[str, str] = {}
        for f in files.values():
            if f.get("track_id"):
                self.track_to_hash[f["track_id"]] = f["file_hash"]
        for r in self.records:
            if r.get("type") == "track_imported":
                self.track_to_hash.setdefault(r["data"].get("track_id"), r["data"].get("file_hash"))
        self.hash_to_song = {h: f.get("song_id") for h, f in files.items()}
        self.songs = {r["song_id"]: dict(r) for r in db.all_songs()}

    def song_of(self, record: dict) -> tuple[str | None, str | None]:
        snap = record.get("snapshot") or {}
        file_hash = snap.get("file_hash") or self.track_to_hash.get(snap.get("track_id"))
        return file_hash, (snap.get("song_id") or self.hash_to_song.get(file_hash))

    @lru_cache(maxsize=None)
    def structure(self, song_id: str) -> dict | None:
        path = self.settings.song_dir(song_id) / "analysis" / "structure.json"
        return json.loads(path.read_text()) if path.exists() else None

    @lru_cache(maxsize=None)
    def frames(self, song_id: str) -> pd.DataFrame | None:
        path = self.settings.song_dir(song_id) / "analysis" / "features.parquet"
        return pd.read_parquet(path) if path.exists() else None

    @lru_cache(maxsize=None)
    def embeddings(self, song_id: str) -> dict[str, np.ndarray] | None:
        path = self.settings.song_dir(song_id) / "analysis" / "embeddings.npz"
        if not path.exists():
            return None
        with np.load(path) as data:
            return {k: data[k] for k in data.files}

    def section_at(self, song_id: str | None, t: float | None) -> tuple[int | None, str | None, int | None]:
        s = self.structure(song_id) if song_id else None
        if not s or t is None:
            return None, None, None
        section = next((i for i, x in enumerate(s["sections"]) if x["start"] <= t < x["end"] + 1e-6), None)
        downbeats = np.asarray(s.get("downbeats") or [])
        bar = int(np.searchsorted(downbeats, t, side="right")) if len(downbeats) else None
        return section, (s["sections"][section]["label"] if section is not None else None), (bar or None)

    def features_at(self, song_id: str | None, t: float | None) -> dict[str, Any]:
        f = self.frames(song_id) if song_id else None
        if f is None or t is None:
            return {}
        hop = float(f["frame_time"].iloc[1] - f["frame_time"].iloc[0]) if len(f) > 1 else 0.5
        idx = int(t // hop)
        out: dict[str, Any] = {}
        for stem, group in f.groupby("stem"):
            row = group[group["frame_time"] == idx * hop]
            if row.empty:
                continue
            for col in FEATURE_COLS + (["vocal_rel_db", "vocal_present"] if stem == "mix" else []):
                if col in row:
                    out[f"f_{stem}_{col}"] = float(row[col].iloc[0])
        return out

    def features_over(self, song_id: str | None, a: float, b: float) -> dict[str, Any]:
        f = self.frames(song_id) if song_id else None
        if f is None:
            return {}
        sel = f[(f["frame_time"] >= a - 1e-6) & (f["frame_time"] < b)]
        out: dict[str, Any] = {}
        for stem, group in sel.groupby("stem"):
            for col in ("rms_db", "onset_mean", "bass_db", "centroid_hz"):
                out[f"mean_{stem}_{col}"] = float(group[col].mean())
        return out
