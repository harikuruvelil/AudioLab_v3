"""Phone package: AAC stems (small, Safari-decodable) + a compact analysis JSON."""
from __future__ import annotations

import numpy as np

from .common import STEM_NAMES, StepContext, StepResult, ffmpeg, read_json, run, write_json


def phone(ctx: StepContext) -> StepResult:
    import pandas as pd

    out = ctx.song_dir / "phone"
    out.mkdir(exist_ok=True)
    stems = ctx.stem_paths()
    for name, path in stems.items():
        target = out / f"{name}.m4a"
        if not target.exists():
            run([ffmpeg(), "-v", "error", "-y", "-i", str(path), "-c:a", "aac", "-b:a", "256k", "-ar", "44100",
                 "-movflags", "+faststart", str(target)])
    structure = read_json(ctx.analysis_dir / "structure.json")
    frames = pd.read_parquet(ctx.analysis_dir / "features.parquet")
    hop = ctx.settings.frame_hop
    series = {}
    for name, group in frames.groupby("stem"):
        group = group.sort_values("frame_time")
        rms = 10 ** (group["rms_db"].to_numpy() / 20)
        onset = group["onset_mean"].to_numpy()
        series[name] = {
            "rms": [round(float(x), 5) for x in rms],
            "onset": [round(float(x), 3) for x in onset / (np.max(onset) + 1e-9)],
        }
    models = {row["step"]: f'{row["model"]} ({row["version"]})' for row in ctx.db.outputs(ctx.song_id)}
    analysis = {
        "song_id": ctx.song_id,
        "duration": structure["duration"],
        "tempo": structure.get("tempo"),
        "key": structure.get("key"),
        "beats": structure.get("beats", []),
        "downbeats": structure.get("downbeats", []),
        "sections": structure.get("sections", []),
        "stems": [n for n in STEM_NAMES if n in stems],
        "frames": {"hop": hop, "series": series},
        "models": models,
    }
    target = ctx.song_dir / "analysis_phone.json"
    write_json(target, analysis)
    return StepResult(model="aac-256k+analysis_phone", version="phone-v2", path=str(target),
                      extra={"stems": analysis["stems"]})
