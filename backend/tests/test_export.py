import importlib.util
from pathlib import Path

from conftest import make_wav

ROOT = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / "scripts" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def snap(pos, play="p1", track="t1", **kw):
    s = {"track_id": track, "file_hash": None, "play_id": play, "session_id": "s1", "position_s": pos, "speed": 0.8,
         "reverb": {"enabled": True, "preset": "auditorium", "wet": 0.3}, "eq": {"enabled": False, "preset": "Flat", "bands": []},
         "volume": 0.9, "stems": None, "mode": "normal", "context": {"local_hour": 22, "weekday": 6}}
    s.update(kw)
    return s


def test_export_joins_events_with_sections_and_features(env):
    h, _ = env.upload(make_wav(seconds=8), track="t1")
    env.worker().run_one()
    n = iter(range(1, 999))
    rid = lambda: f"00000000-0000-4000-8000-{next(n):012d}"  # noqa: E731
    records = [
        {"id": rid(), "kind": "event", "type": "play_start", "t_wall_ms": 1000, "snapshot": snap(0), "data": {"how": "picked", "start_position": 0}},
        {"id": rid(), "kind": "event", "type": "hit", "reliability": "explicit", "t_wall_ms": 2000, "snapshot": snap(5.2), "data": {"position": 5.2}},
        {"id": rid(), "kind": "event", "type": "seek_back", "t_wall_ms": 3000, "snapshot": snap(6), "data": {"from": 7.0, "to": 4.1}},
        {"id": rid(), "kind": "range", "type": "exposure", "t_wall_ms": 4000, "snapshot": snap(0),
         "data": {"start_s": 0, "end_s": 7.0, "wall_start_ms": 1000, "wall_end_ms": 9750, "background": False, "end_estimated": False, "closed_by": "seek"}},
        {"id": rid(), "kind": "event", "type": "play_end", "t_wall_ms": 9000, "snapshot": snap(8), "data": {"reason": "finished", "end_position": 8}},
        {"id": rid(), "kind": "event", "type": "ab_present", "t_wall_ms": 9100, "snapshot": snap(4, mode="ab_test"), "data": {"trial_id": "x1", "enhanced_slot": "A"}},
        {"id": rid(), "kind": "event", "type": "ab_pick", "t_wall_ms": 9200, "snapshot": snap(4, mode="ab_test"),
         "data": {"trial_id": "x1", "choice": "A", "picked": "enhanced", "enhancement": {"kind": "stem_boost"}}},
    ]
    env.client.post("/v1/events", json={"records": records})
    from audiolab_backend.dataset import Dataset

    ds = Dataset(env.settings, env.db)
    tables = load("export").build(ds)
    ev = tables["events"]
    hit = ev[ev["type"] == "hit"].iloc[0]
    assert hit["song_id"] and hit["section_label"] == "B" and hit["bar"] >= 1
    assert "f_drums_rms_db" in ev.columns and hit["speed"] == 0.8 and hit["reverb_preset"] == "auditorium"
    ex = tables["exposure"].iloc[0]
    assert ex["song_seconds"] == 7.0 and abs(ex["wall_seconds"] - 8.75) < 1e-9
    plays = tables["plays"]
    assert plays.iloc[0]["end_reason"] == "finished" and plays.iloc[0]["song_seconds_heard"] == 7.0
    report = load("report").build_report(ds)
    assert "Enhanced win rate when you picked one: 100%" in report
    assert "| 2. B |" in report
    out = env.settings.exports / "t"
    out.mkdir(parents=True)
    for name, df in tables.items():
        df.to_parquet(out / f"{name}.parquet", index=False)
