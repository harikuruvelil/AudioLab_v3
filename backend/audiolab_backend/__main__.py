"""Start the API and the worker together: `python -m audiolab_backend`."""
from __future__ import annotations

import argparse
import logging
import os

import uvicorn

from .api import create_app
from .config import Settings
from .db import Database
from .jobs import JobQueue
from .worker import Worker


def main() -> None:
    parser = argparse.ArgumentParser(description="AudioLab v3 backend")
    parser.add_argument("--fake", action="store_true", help="run without ML models (for testing the pipeline)")
    parser.add_argument("--no-worker", action="store_true")
    parser.add_argument("--show-key", action="store_true", help="print the phone key and exit")
    args = parser.parse_args()
    if args.fake:
        os.environ["AUDIOLAB_FAKE_PIPELINE"] = "1"
    settings = Settings()
    settings.ensure_dirs()
    if args.show_key:
        print(settings.secret_key())
        return
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        handlers=[logging.StreamHandler(), logging.FileHandler(settings.data_dir / "backend.log", encoding="utf-8")],
    )
    db = Database(settings.db_path)
    queue = JobQueue(db, settings.max_attempts)
    worker = None
    if not args.no_worker:
        worker = Worker(settings, db, queue)
        worker.start()
    logging.getLogger("audiolab").info("data in %s, listening on %s:%s", settings.data_dir, settings.host, settings.port)
    try:
        uvicorn.run(create_app(settings, db, queue), host=settings.host, port=settings.port, log_level="warning")
    finally:
        if worker:
            worker.stop()


if __name__ == "__main__":
    main()
