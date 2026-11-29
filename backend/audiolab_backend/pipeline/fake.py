"""Model-free stand-ins used by tests and `--fake`: exercise the queue, identity and phone package."""
from __future__ import annotations

import hashlib
import shutil
import wave

from .common import STEM_NAMES, StepContext, StepResult, write_json


def _duration(path) -> float:
    try:
        with wave.open(str(path)) as w:
            return w.getnframes() / w.getframerate()
    except Exception:
        return 0.0


def identify(ctx: StepContext) -> StepResult:
    data = ctx.original.read_bytes()
    pcm = hashlib.sha256(data[44:] if data[:4] == b"RIFF" else data).hexdigest()
    match = ctx.db.song_by_pcm(pcm)
    ctx.song_id = match["song_id"] if match else pcm[:24]
    if not match:
        ctx.db.add_song(ctx.song_id, pcm, None, _duration(ctx.original), {})
    ctx.db.link_file(ctx.file_hash, ctx.song_id)
    shutil.copyfile(ctx.original, ctx.mix_path())
    return StepResult("fake-identify", "0", str(ctx.mix_path()), {"match": "pcm_hash" if match else "new"})


def separate(ctx: StepContext) -> StepResult:
    for name in STEM_NAMES:
        shutil.copyfile(ctx.mix_path(), ctx.stems_dir / f"{name}.flac")
    return StepResult("fake-separate", "0", str(ctx.stems_dir))


def structure(ctx: StepContext) -> StepResult:
    d = _duration(ctx.original) or 8.0
    beats = [round(i * 0.5, 3) for i in range(int(d / 0.5))]
    data = {"duration": d, "tempo": 120.0, "key": "C major", "beats": beats, "downbeats": beats[::4],
            "sections": [{"start": 0.0, "end": d / 2, "label": "A"}, {"start": d / 2, "end": d, "label": "B"}]}
    write_json(ctx.analysis_dir / "structure.json", data)
    return StepResult("fake-structure", "0", str(ctx.analysis_dir / "structure.json"))


def features(ctx: StepContext) -> StepResult:
    import pandas as pd

    d = _duration(ctx.original) or 8.0
    rows = []
    for stem in ["mix", *STEM_NAMES]:
        for i in range(int(d / 0.5)):
            rows.append({"song_id": ctx.song_id, "stem": stem, "frame_time": i * 0.5, "rms_db": -20.0 - (i % 4),
                         "onset_mean": float(i % 3), "lufs_m": -18.0, "bass_db": -30.0, "sub_db": -40.0,
                         "centroid_hz": 2000.0, "flux": 1.0, "novelty": 0.1, "feature_version": "fake"})
    pd.DataFrame(rows).to_parquet(ctx.analysis_dir / "features.parquet", index=False)
    return StepResult("fake-features", "0", str(ctx.analysis_dir / "features.parquet"))


def embed(ctx: StepContext) -> StepResult:
    raise RuntimeError("no embedding models in fake mode")


def tags(ctx: StepContext) -> StepResult:
    raise RuntimeError("no tagger in fake mode")


def phone(ctx: StepContext) -> StepResult:
    out = ctx.song_dir / "phone"
    out.mkdir(exist_ok=True)
    for name in STEM_NAMES:
        shutil.copyfile(ctx.mix_path(), out / f"{name}.m4a")
    import json

    structure = json.loads((ctx.analysis_dir / "structure.json").read_text())
    write_json(ctx.song_dir / "analysis_phone.json", {
        "song_id": ctx.song_id, "duration": structure["duration"], "tempo": 120.0, "key": "C major",
        "beats": structure["beats"], "downbeats": structure["downbeats"], "sections": structure["sections"],
        "stems": STEM_NAMES, "frames": {"hop": 0.5, "series": {}}, "models": {},
    })
    return StepResult("fake-phone", "0", str(ctx.song_dir / "analysis_phone.json"))
