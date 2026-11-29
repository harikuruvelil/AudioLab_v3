import hashlib

from conftest import make_wav


def rec(i, **kw):
    r = {"id": f"00000000-0000-4000-8000-{i:012d}", "kind": "event", "type": "hit", "reliability": "explicit",
         "schema": 1, "app_version": "t", "t_wall_ms": 1_000 + i, "snapshot": {"track_id": "t1", "position_s": 3.0},
         "data": {"position": 3.0}}
    r.update(kw)
    return r


def test_health_requires_key(env):
    from fastapi.testclient import TestClient

    assert TestClient(env.client.app).get("/health").status_code == 401
    r = env.client.get("/health")
    assert r.status_code == 200 and r.json()["ok"] is True


def test_cors_allows_only_the_app_origin(env):
    ok = env.client.options("/v1/events", headers={"Origin": "https://harikuruvelil.github.io",
                                                   "Access-Control-Request-Method": "POST",
                                                   "Access-Control-Request-Headers": "authorization,content-type"})
    assert ok.headers.get("access-control-allow-origin") == "https://harikuruvelil.github.io"
    bad = env.client.options("/v1/events", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"})
    assert "access-control-allow-origin" not in bad.headers


def test_event_ingest_is_idempotent(env):
    batch = {"records": [rec(i) for i in range(5)]}
    first = env.client.post("/v1/events", json=batch).json()
    assert len(first["accepted"]) == 5 and first["duplicates"] == []
    again = env.client.post("/v1/events", json={"records": [rec(i) for i in range(3, 8)]}).json()
    assert sorted(again["duplicates"]) == sorted(r["id"] for r in [rec(3), rec(4)])
    assert len(again["accepted"]) == 3
    assert env.db.connect().execute("SELECT COUNT(*) FROM events").fetchone()[0] == 8


def test_upload_rejects_damaged_files(env):
    data = make_wav()
    import json

    wrong = hashlib.sha256(b"other").hexdigest()
    r = env.client.post("/v1/songs", data={"meta": json.dumps({"file_hash": wrong, "filename": "a.wav"})},
                        files={"file": ("a.wav", data, "audio/wav")})
    assert r.status_code == 400
    assert env.client.get(f"/v1/files/{wrong}").status_code == 404


def test_upload_process_and_download(env):
    data = make_wav()
    h, r = env.upload(data)
    assert r.status_code == 200 and r.json()["status"] == "queued"
    assert env.worker().run_one() is True
    status = env.client.get(f"/v1/files/{h}").json()
    assert status["status"] == "done" and status["song_id"]
    sid = status["song_id"]
    analysis = env.client.get(f"/v1/songs/{sid}/analysis.json").json()
    assert analysis["stems"] == ["vocals", "drums", "bass", "other"]
    stem = env.client.get(f"/v1/songs/{sid}/stems/drums.m4a")
    assert stem.status_code == 200 and stem.headers["content-type"] == "audio/mp4"
    # Same upload again: no new job.
    h2, r2 = env.upload(data)
    assert h2 == h and r2.json()["status"] == "done"
    assert env.worker().run_one() is False


def test_renamed_or_retagged_file_maps_to_same_song(env):
    data = make_wav()
    h1, _ = env.upload(data, "a.wav", "t1")
    env.worker().run_one()
    # Different file bytes (header/tag change), same audio payload.
    other = data[:40] + b"\x00\x00\x00\x00" + data[44:]
    assert other != data
    h2, _ = env.upload(other, "renamed.wav", "t2")
    calls = []
    w = env.worker()
    original = w.steps["separate"]
    w.steps["separate"] = lambda ctx: (calls.append(1), original(ctx))[1]
    w.run_one()
    s1 = env.client.get(f"/v1/files/{h1}").json()
    s2 = env.client.get(f"/v1/files/{h2}").json()
    assert s1["song_id"] == s2["song_id"] and s2["status"] == "done"
    assert calls == [], "existing song is reused, not separated again"
