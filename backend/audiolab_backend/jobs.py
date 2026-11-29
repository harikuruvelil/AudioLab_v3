"""Persistent job queue in SQLite. Jobs survive restarts and resume where they stopped."""
from __future__ import annotations

import json
from typing import Optional

from .db import Database, now_ms

STEPS = ["identify", "separate", "structure", "features", "embed", "tags", "phone"]
OPTIONAL_STEPS = {"embed", "tags"}


class JobQueue:
    def __init__(self, db: Database, max_attempts: int = 3):
        self.db = db
        self.max_attempts = max_attempts

    def enqueue(self, file_hash: str) -> None:
        now = now_ms()
        self.db.connect().execute(
            "INSERT OR IGNORE INTO jobs (file_hash, status, created_ms, updated_ms) VALUES (?, 'queued', ?, ?)",
            (file_hash, now, now),
        )

    def recover(self) -> int:
        """After a crash or reboot, running jobs go back to the queue (finished steps are kept)."""
        cur = self.db.connect().execute(
            "UPDATE jobs SET status='queued', updated_ms=? WHERE status='running'", (now_ms(),)
        )
        return cur.rowcount

    def claim(self) -> Optional[dict]:
        conn = self.db.connect()
        conn.execute("BEGIN IMMEDIATE")
        try:
            row = conn.execute(
                "SELECT * FROM jobs WHERE status='queued' AND not_before_ms<=? ORDER BY created_ms LIMIT 1",
                (now_ms(),),
            ).fetchone()
            if row is None:
                conn.execute("COMMIT")
                return None
            conn.execute(
                "UPDATE jobs SET status='running', attempts=attempts+1, updated_ms=? WHERE file_hash=?",
                (now_ms(), row["file_hash"]),
            )
            conn.execute("COMMIT")
        except Exception:
            conn.execute("ROLLBACK")
            raise
        job = dict(row)
        job["attempts"] += 1
        job["steps_done"] = json.loads(job["steps_done"] or "[]")
        return job

    def set_stage(self, file_hash: str, stage: str, song_id: Optional[str] = None) -> None:
        if song_id:
            self.db.connect().execute(
                "UPDATE jobs SET stage=?, song_id=?, updated_ms=? WHERE file_hash=?", (stage, song_id, now_ms(), file_hash)
            )
        else:
            self.db.connect().execute("UPDATE jobs SET stage=?, updated_ms=? WHERE file_hash=?", (stage, now_ms(), file_hash))

    def step_done(self, file_hash: str, steps_done: list[str]) -> None:
        self.db.connect().execute(
            "UPDATE jobs SET steps_done=?, updated_ms=? WHERE file_hash=?", (json.dumps(steps_done), now_ms(), file_hash)
        )

    def finish(self, file_hash: str) -> None:
        self.db.connect().execute(
            "UPDATE jobs SET status='done', stage=NULL, error=NULL, updated_ms=? WHERE file_hash=?", (now_ms(), file_hash)
        )

    def fail(self, file_hash: str, error: str, attempts: int) -> str:
        if attempts >= self.max_attempts:
            status, delay = "failed", 0
        else:
            status, delay = "queued", 30_000 * attempts
        self.db.connect().execute(
            "UPDATE jobs SET status=?, error=?, not_before_ms=?, updated_ms=? WHERE file_hash=?",
            (status, error[:2000], now_ms() + delay, now_ms(), file_hash),
        )
        return status

    def retry_failed(self) -> int:
        cur = self.db.connect().execute(
            "UPDATE jobs SET status='queued', attempts=0, not_before_ms=0, updated_ms=? WHERE status='failed'", (now_ms(),)
        )
        return cur.rowcount

    def get(self, file_hash: str):
        return self.db.connect().execute("SELECT * FROM jobs WHERE file_hash=?", (file_hash,)).fetchone()

    def summary(self) -> dict:
        conn = self.db.connect()
        waiting = conn.execute("SELECT COUNT(*) FROM jobs WHERE status='queued'").fetchone()[0]
        running = conn.execute("SELECT file_hash, stage FROM jobs WHERE status='running' LIMIT 1").fetchone()
        failed = conn.execute("SELECT COUNT(*) FROM jobs WHERE status='failed'").fetchone()[0]
        done = conn.execute("SELECT COUNT(*) FROM jobs WHERE status='done'").fetchone()[0]
        return {
            "waiting": waiting,
            "running": running["stage"] if running else None,
            "failed": failed,
            "done": done,
        }

    def all(self):
        return self.db.connect().execute("SELECT * FROM jobs ORDER BY created_ms DESC").fetchall()
