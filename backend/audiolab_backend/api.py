"""FastAPI app: health, song upload, job status, stems/analysis download, batch event ingest."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import tempfile
from pathlib import Path

import logging

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import __version__
from .config import Settings
from .db import Database
from .jobs import JobQueue

HASH = re.compile(r"^[0-9a-f]{64}$")
SONG = re.compile(r"^[0-9a-f]{24}$")
STEM = re.compile(r"^(vocals|drums|bass|other|guitar|piano)$")
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus", ".aif", ".aiff", ".alac", ".caf", ".webm"}


class EventBatch(BaseModel):
    records: list[dict]


def create_app(settings: Settings | None = None, db: Database | None = None, queue: JobQueue | None = None) -> FastAPI:
    settings = settings or Settings()
    settings.ensure_dirs()
    db = db or Database(settings.db_path)
    queue = queue or JobQueue(db, settings.max_attempts)
    key = settings.secret_key()
    app = FastAPI(title="AudioLab v3 backend", version=__version__, docs_url=None, redoc_url=None)
    app.state.settings, app.state.db, app.state.queue = settings, db, queue
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.allowed_origins),
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization", "Content-Type"],
        max_age=86400,
    )

    log = logging.getLogger("audiolab.api")

    @app.exception_handler(RequestValidationError)
    async def bad_request(request: Request, exc: RequestValidationError):
        # Log what was missing (never the body) so phone upload problems are visible.
        problems = [{"loc": e.get("loc"), "msg": e.get("msg"), "type": e.get("type")} for e in exc.errors()]
        log.warning("422 %s %s content-type=%s length=%s problems=%s", request.method, request.url.path,
                    request.headers.get("content-type", "")[:60], request.headers.get("content-length"), problems)
        return JSONResponse({"detail": problems}, status_code=422)

    def auth(request: Request) -> None:
        header = request.headers.get("authorization", "")
        token = header[7:] if header.lower().startswith("bearer ") else ""
        if not hmac.compare_digest(token.encode(), key.encode()):
            raise HTTPException(status_code=401, detail="bad key")

    def file_status(file_hash: str) -> dict:
        row = db.get_file(file_hash)
        job = queue.get(file_hash)
        if row is None or job is None:
            raise HTTPException(404, "unknown file")
        song_id = job["song_id"] or row["song_id"]
        return {
            "file_hash": file_hash,
            "song_id": song_id,
            "status": job["status"],
            "stage": job["stage"],
            "error": (job["error"] or "").split("\n")[0] or None,
            "attempts": job["attempts"],
        }

    @app.get("/health")
    def health(_: None = Depends(auth)):
        return {"ok": True, "version": __version__, "queue": queue.summary()}

    @app.post("/v1/events")
    def ingest(batch: EventBatch, _: None = Depends(auth)):
        if len(batch.records) > 1000:
            raise HTTPException(413, "batch too large")
        accepted, duplicates = db.ingest(batch.records)
        return {"accepted": accepted, "duplicates": duplicates}

    @app.get("/v1/files/{file_hash}")
    def get_file(file_hash: str, _: None = Depends(auth)):
        if not HASH.match(file_hash):
            raise HTTPException(400, "bad hash")
        return file_status(file_hash)

    @app.post("/v1/songs")
    async def upload(meta: str = Form(...), file: UploadFile = File(...), _: None = Depends(auth)):
        info = json.loads(meta)
        file_hash = str(info.get("file_hash", ""))
        if not HASH.match(file_hash):
            raise HTTPException(400, "bad hash")
        if db.get_file(file_hash) and queue.get(file_hash):
            return file_status(file_hash)
        filename = os.path.basename(str(info.get("filename") or file.filename or "song"))
        ext = Path(filename).suffix.lower()
        if ext not in AUDIO_EXT:
            ext = ".bin"
        digest = hashlib.sha256()
        size = 0
        with tempfile.NamedTemporaryFile(dir=settings.originals, delete=False, suffix=".part") as tmp:
            while chunk := await file.read(1 << 20):
                digest.update(chunk)
                size += len(chunk)
                tmp.write(chunk)
        tmp_path = Path(tmp.name)
        if digest.hexdigest() != file_hash:
            tmp_path.unlink(missing_ok=True)
            raise HTTPException(400, "file hash mismatch (upload damaged); will retry")
        tmp_path.replace(settings.originals / f"{file_hash}{ext}")
        db.add_file(file_hash, filename, ext, size, info.get("track_id"))
        queue.enqueue(file_hash)
        return file_status(file_hash)

    @app.get("/v1/songs/{song_id}/analysis.json")
    def analysis(song_id: str, _: None = Depends(auth)):
        if not SONG.match(song_id):
            raise HTTPException(400, "bad id")
        path = settings.song_dir(song_id) / "analysis_phone.json"
        if not path.exists():
            raise HTTPException(404, "not ready")
        return FileResponse(path, media_type="application/json")

    @app.get("/v1/songs/{song_id}/stems/{name}.m4a")
    def stem(song_id: str, name: str, _: None = Depends(auth)):
        if not SONG.match(song_id) or not STEM.match(name):
            raise HTTPException(400, "bad id")
        path = settings.song_dir(song_id) / "phone" / f"{name}.m4a"
        if not path.exists():
            raise HTTPException(404, "not ready")
        return FileResponse(path, media_type="audio/mp4")

    @app.get("/v1/jobs")
    def jobs(_: None = Depends(auth)):
        return {"summary": queue.summary(), "jobs": [dict(r) for r in queue.all()]}

    @app.post("/v1/jobs/retry-failed")
    def retry(_: None = Depends(auth)):
        return {"requeued": queue.retry_failed()}

    return app
