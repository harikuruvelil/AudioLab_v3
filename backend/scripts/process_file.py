"""Process one local audio file through the full pipeline now (for testing and timing).

    .venv\\Scripts\\python scripts\\process_file.py "C:\\path\\song.mp3"
"""
from __future__ import annotations

import hashlib
import shutil
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from audiolab_backend.config import Settings  # noqa: E402
from audiolab_backend.db import Database  # noqa: E402
from audiolab_backend.jobs import JobQueue  # noqa: E402
from audiolab_backend.worker import Worker  # noqa: E402


def main(path: str) -> None:
    import logging

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    settings = Settings()
    settings.ensure_dirs()
    db = Database(settings.db_path)
    queue = JobQueue(db)
    src = Path(path)
    file_hash = hashlib.sha256(src.read_bytes()).hexdigest()
    dest = settings.originals / f"{file_hash}{src.suffix.lower()}"
    if not dest.exists():
        shutil.copyfile(src, dest)
    db.add_file(file_hash, src.name, src.suffix.lower(), src.stat().st_size, None)
    queue.enqueue(file_hash)
    db.connect().execute("UPDATE jobs SET status='queued', not_before_ms=0 WHERE file_hash=? AND status<>'done'", (file_hash,))
    started = time.time()
    Worker(settings, db, queue).run_one()
    job = queue.get(file_hash)
    print(f"\nstatus={job['status']} song_id={job['song_id']} total={time.time() - started:.1f}s")
    for row in db.outputs(job["song_id"] or ""):
        print(f"  {row['step']:10s} {row['seconds']:7.1f}s  {row['model']}  {row['extra_json'][:160]}")
    if job["error"]:
        print(job["error"])


if __name__ == "__main__":
    main(sys.argv[1])
