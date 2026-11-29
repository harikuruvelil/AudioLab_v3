"""SQLite metadata, events and job queue. One file, WAL mode, safe across restarts."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable

SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
  file_hash TEXT PRIMARY KEY,
  song_id TEXT,
  filename TEXT,
  ext TEXT,
  size_bytes INTEGER,
  track_id TEXT,
  received_ms INTEGER
);
CREATE TABLE IF NOT EXISTS songs (
  song_id TEXT PRIMARY KEY,
  pcm_hash TEXT UNIQUE,
  fingerprint TEXT,
  duration REAL,
  title TEXT, artist TEXT, album TEXT,
  tags_json TEXT,
  created_ms INTEGER
);
CREATE TABLE IF NOT EXISTS jobs (
  file_hash TEXT PRIMARY KEY,
  song_id TEXT,
  status TEXT NOT NULL,          -- queued | running | done | failed
  stage TEXT,
  steps_done TEXT NOT NULL DEFAULT '[]',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  not_before_ms INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER, updated_ms INTEGER
);
CREATE TABLE IF NOT EXISTS outputs (
  song_id TEXT, step TEXT, model TEXT, version TEXT, path TEXT,
  seconds REAL, created_ms INTEGER, extra_json TEXT,
  PRIMARY KEY (song_id, step, model)
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  kind TEXT, type TEXT, reliability TEXT, schema INTEGER, app_version TEXT,
  t_wall_ms INTEGER,
  track_id TEXT, file_hash TEXT, play_id TEXT, session_id TEXT,
  position_s REAL,
  received_ms INTEGER,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_time ON events(t_wall_ms);
CREATE INDEX IF NOT EXISTS events_track ON events(track_id);
"""


class Database:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._local = threading.local()
        with self.connect() as conn:
            conn.executescript(SCHEMA)

    def connect(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = sqlite3.connect(self.path, timeout=30, isolation_level=None, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            self._local.conn = conn
        return conn

    # ---------- events (idempotent) ----------
    def ingest(self, records: Iterable[dict[str, Any]]) -> tuple[list[str], list[str]]:
        """Insert records once. Re-sent records come back as duplicates."""
        accepted: list[str] = []
        duplicates: list[str] = []
        now = now_ms()
        conn = self.connect()
        conn.execute("BEGIN IMMEDIATE")
        try:
            for r in records:
                rid = str(r.get("id", ""))
                if not rid:
                    continue
                snap = r.get("snapshot") or {}
                cur = conn.execute(
                    """INSERT OR IGNORE INTO events
                    (id, kind, type, reliability, schema, app_version, t_wall_ms, track_id, file_hash,
                     play_id, session_id, position_s, received_ms, body)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        rid, r.get("kind"), r.get("type"), r.get("reliability"), r.get("schema"),
                        r.get("app_version"), r.get("t_wall_ms"), snap.get("track_id"), snap.get("file_hash"),
                        snap.get("play_id"), snap.get("session_id"), snap.get("position_s"), now,
                        json.dumps(r, separators=(",", ":")),
                    ),
                )
                (accepted if cur.rowcount == 1 else duplicates).append(rid)
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        return accepted, duplicates

    def all_events(self) -> list[dict[str, Any]]:
        rows = self.connect().execute("SELECT body FROM events ORDER BY t_wall_ms").fetchall()
        return [json.loads(row["body"]) for row in rows]

    # ---------- files and songs ----------
    def get_file(self, file_hash: str):
        return self.connect().execute("SELECT * FROM files WHERE file_hash=?", (file_hash,)).fetchone()

    def add_file(self, file_hash: str, filename: str, ext: str, size: int, track_id: str | None) -> bool:
        cur = self.connect().execute(
            "INSERT OR IGNORE INTO files (file_hash, filename, ext, size_bytes, track_id, received_ms) VALUES (?,?,?,?,?,?)",
            (file_hash, filename, ext, size, track_id, now_ms()),
        )
        return cur.rowcount == 1

    def link_file(self, file_hash: str, song_id: str) -> None:
        self.connect().execute("UPDATE files SET song_id=? WHERE file_hash=?", (song_id, file_hash))

    def get_song(self, song_id: str):
        return self.connect().execute("SELECT * FROM songs WHERE song_id=?", (song_id,)).fetchone()

    def song_by_pcm(self, pcm_hash: str):
        return self.connect().execute("SELECT * FROM songs WHERE pcm_hash=?", (pcm_hash,)).fetchone()

    def songs_near_duration(self, duration: float, tolerance: float = 2.0):
        return self.connect().execute(
            "SELECT * FROM songs WHERE duration BETWEEN ? AND ?", (duration - tolerance, duration + tolerance)
        ).fetchall()

    def add_song(self, song_id: str, pcm_hash: str, fingerprint: str | None, duration: float, tags: dict) -> None:
        self.connect().execute(
            """INSERT OR IGNORE INTO songs (song_id, pcm_hash, fingerprint, duration, title, artist, album, tags_json, created_ms)
            VALUES (?,?,?,?,?,?,?,?,?)""",
            (song_id, pcm_hash, fingerprint, duration, tags.get("title"), tags.get("artist"), tags.get("album"),
             json.dumps(tags), now_ms()),
        )

    def all_files(self):
        return self.connect().execute("SELECT * FROM files").fetchall()

    def all_songs(self):
        return self.connect().execute("SELECT * FROM songs").fetchall()

    # ---------- outputs (every result records model + version) ----------
    def add_output(self, song_id: str, step: str, model: str, version: str, path: str, seconds: float, extra: dict | None = None):
        self.connect().execute(
            "INSERT OR REPLACE INTO outputs VALUES (?,?,?,?,?,?,?,?)",
            (song_id, step, model, version, path, seconds, now_ms(), json.dumps(extra or {})),
        )

    def outputs(self, song_id: str):
        return self.connect().execute("SELECT * FROM outputs WHERE song_id=? ORDER BY created_ms", (song_id,)).fetchall()


def now_ms() -> int:
    return int(time.time() * 1000)
