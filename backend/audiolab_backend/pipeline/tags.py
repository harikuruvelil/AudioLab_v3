"""Local zero-shot style tags with LAION-CLAP text prompts. No audio leaves the PC."""
from __future__ import annotations

import numpy as np

from .common import StepContext, StepResult, write_json
from .embed import CLAP_FILE, clap

GENRES = ["hip hop", "r&b", "pop", "rock", "electronic", "house", "trap", "lo-fi", "jazz", "soul", "indie",
          "ambient", "drum and bass", "dubstep", "phonk", "afrobeats", "latin", "classical", "metal", "country"]
MOODS = ["dark", "melancholic", "dreamy", "euphoric", "aggressive", "chill", "romantic", "nostalgic", "energetic", "calm"]
TEXTURES = ["heavy bass", "airy vocals", "distorted", "acoustic", "synth-driven", "orchestral", "sparse", "dense"]


def tags(ctx: StepContext) -> StepResult:
    data = np.load(ctx.analysis_dir / "embeddings.npz")
    if "clap_song" not in data:
        raise RuntimeError("no CLAP embedding (embed step could not run CLAP)")
    audio = data["clap_song"] / (np.linalg.norm(data["clap_song"]) + 1e-9)
    model = clap(ctx)
    result = {}
    for group, labels in (("genre", GENRES), ("mood", MOODS), ("texture", TEXTURES)):
        text = model.get_text_embedding([f"This is a {l} song." for l in labels] + ["x"], use_tensor=False)[:-1]
        text = text / (np.linalg.norm(text, axis=1, keepdims=True) + 1e-9)
        scores = text @ audio
        order = np.argsort(-scores)
        result[group] = [{"label": labels[i], "score": round(float(scores[i]), 4)} for i in order]
    out = ctx.analysis_dir / "tags.json"
    write_json(out, result)
    top = {g: [x["label"] for x in v[:3]] for g, v in result.items()}
    return StepResult(model=f"laion-clap zero-shot:{CLAP_FILE}", version="prompt-v1", path=str(out), extra={"top": top})
