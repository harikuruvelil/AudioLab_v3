import hashlib
import io
import struct
import sys
import wave
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def make_wav(seconds=8.0, rate=8000, seed=1) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        frames = bytearray()
        x = seed
        for _ in range(int(seconds * rate)):
            x = (1103515245 * x + 12345) & 0x7FFFFFFF
            frames += struct.pack("<h", (x >> 16) - 16384)
        w.writeframes(bytes(frames))
    return buf.getvalue()


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("AUDIOLAB_DATA", str(tmp_path / "data"))
    monkeypatch.setenv("AUDIOLAB_KEY", "test-key")
    monkeypatch.setenv("AUDIOLAB_FAKE_PIPELINE", "1")
    from fastapi.testclient import TestClient

    from audiolab_backend.api import create_app
    from audiolab_backend.config import Settings
    from audiolab_backend.db import Database
    from audiolab_backend.jobs import JobQueue
    from audiolab_backend.worker import Worker

    settings = Settings()
    settings.ensure_dirs()
    db = Database(settings.db_path)
    queue = JobQueue(db, 3)
    app = create_app(settings, db, queue)
    client = TestClient(app, headers={"Authorization": "Bearer test-key"})

    class Env:
        pass

    e = Env()
    e.settings, e.db, e.queue, e.client = settings, db, queue, client
    e.worker = lambda steps=None: Worker(settings, db, queue, steps)

    def upload(data: bytes, name="song.wav", track="t1"):
        h = hashlib.sha256(data).hexdigest()
        import json

        r = client.post("/v1/songs", data={"meta": json.dumps({"file_hash": h, "filename": name, "track_id": track})},
                        files={"file": (name, data, "audio/wav")})
        return h, r

    e.upload = upload
    return e
