"""One-song-at-a-time worker. Each finished step is saved, so a restart resumes mid-song."""
from __future__ import annotations

import logging
import threading
import time
import traceback
from pathlib import Path
from typing import Callable

from .config import Settings
from .db import Database
from .jobs import OPTIONAL_STEPS, STEPS, JobQueue
from .pipeline.common import StepContext, StepResult

log = logging.getLogger("audiolab.worker")


def load_steps(fake: bool) -> dict[str, Callable[[StepContext], StepResult]]:
    if fake:
        from .pipeline import fake as m

        return {s: getattr(m, s) for s in STEPS}
    from .pipeline import embed, features, identify, phone, separate, structure, tags

    return {
        "identify": identify.identify,
        "separate": separate.separate,
        "structure": structure.structure,
        "features": features.features,
        "embed": embed.embed,
        "tags": tags.tags,
        "phone": phone.phone,
    }


class Worker:
    def __init__(self, settings: Settings, db: Database, queue: JobQueue, steps=None):
        self.settings = settings
        self.db = db
        self.queue = queue
        self.steps = steps or load_steps(settings.fake_pipeline)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def original_for(self, file_hash: str) -> Path:
        row = self.db.get_file(file_hash)
        return self.settings.originals / f"{file_hash}{row['ext'] if row else ''}"

    def run_one(self) -> bool:
        """Process one queued job. Returns False when the queue is empty."""
        job = self.queue.claim()
        if job is None:
            return False
        file_hash = job["file_hash"]
        ctx = StepContext(self.settings, self.db, file_hash, self.original_for(file_hash), job["song_id"])
        done: list[str] = list(job["steps_done"])
        try:
            for step in STEPS:
                if step in done and not (step == "identify" and not ctx.song_id):
                    continue
                self.queue.set_stage(file_hash, step, ctx.song_id)
                started = time.time()
                try:
                    result = self.steps[step](ctx)
                except Exception as error:
                    if step not in OPTIONAL_STEPS:
                        raise
                    log.warning("optional step %s skipped for %s: %s", step, file_hash[:10], error)
                    result = StepResult(model="skipped", version="", path="", extra={"error": f"{type(error).__name__}: {error}"[:500]})
                seconds = time.time() - started
                self.db.add_output(ctx.song_id or "", step, result.model, result.version, result.path, seconds, result.extra)
                log.info("%s %s %.1fs %s", file_hash[:10], step, seconds, result.model)
                done.append(step)
                self.queue.step_done(file_hash, done)
                if step == "identify":
                    self.queue.set_stage(file_hash, step, ctx.song_id)
                    if self._song_already_done(ctx.song_id, file_hash):
                        break  # same song uploaded before (renamed/re-tagged): reuse its results
            self.queue.finish(file_hash)
        except Exception as error:
            status = self.queue.fail(file_hash, f"{type(error).__name__}: {error}\n{traceback.format_exc()[-1500:]}", job["attempts"])
            log.error("job %s failed at %s (%s): %s", file_hash[:10], self.queue.get(file_hash)["stage"], status, error)
        return True

    def _song_already_done(self, song_id: str | None, file_hash: str) -> bool:
        if not song_id:
            return False
        row = self.db.connect().execute(
            "SELECT 1 FROM jobs WHERE song_id=? AND status='done' AND file_hash<>? LIMIT 1", (song_id, file_hash)
        ).fetchone()
        return row is not None and (self.settings.song_dir(song_id) / "analysis_phone.json").exists()

    def loop(self) -> None:
        recovered = self.queue.recover()
        if recovered:
            log.info("resumed %d interrupted job(s)", recovered)
        while not self._stop.is_set():
            try:
                worked = self.run_one()
            except Exception:
                log.exception("worker loop error")
                worked = False
            if not worked:
                self._stop.wait(2.0)

    def start(self) -> None:
        self._thread = threading.Thread(target=self.loop, name="audiolab-worker", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=10)
