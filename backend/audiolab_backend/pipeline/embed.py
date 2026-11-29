"""Pretrained music embeddings: MERT per section and stem, LAION-CLAP for the song and sections."""
from __future__ import annotations

import numpy as np

from .common import StepContext, StepResult, package_version, read_json

MERT_ID = "m-a-p/MERT-v1-95M"
CLAP_REPO = "lukewys/laion_clap"
CLAP_FILE = "music_audioset_epoch_15_esc_90.14.pt"

_cache: dict = {}


def _device(ctx):
    import torch

    return ctx.settings.device if torch.cuda.is_available() and ctx.settings.device.startswith("cuda") else "cpu"


def mert(ctx: StepContext):
    if "mert" not in _cache:
        from transformers import AutoModel, Wav2Vec2FeatureExtractor

        model = AutoModel.from_pretrained(MERT_ID, trust_remote_code=True).to(_device(ctx)).eval()
        proc = Wav2Vec2FeatureExtractor.from_pretrained(MERT_ID, trust_remote_code=True)
        _cache["mert"] = (model, proc)
    return _cache["mert"]


def clap(ctx: StepContext):
    if "clap" not in _cache:
        import laion_clap
        from huggingface_hub import hf_hub_download

        ckpt = hf_hub_download(CLAP_REPO, CLAP_FILE, cache_dir=str(ctx.settings.models_dir / "hf"))
        model = laion_clap.CLAP_Module(enable_fusion=False, amodel="HTSAT-base", device=_device(ctx))
        model.load_ckpt(ckpt)
        _cache["clap"] = model
    return _cache["clap"]


def mert_embed(ctx: StepContext, y: np.ndarray) -> np.ndarray:
    """Mean over time and all hidden layers, in 10 s chunks. 768-d."""
    import torch

    model, proc = mert(ctx)
    sr = proc.sampling_rate
    chunks = [y[i:i + 10 * sr] for i in range(0, max(1, len(y)), 10 * sr)] or [y]
    vecs = []
    with torch.no_grad():
        for c in chunks:
            if len(c) < sr:  # skip slivers under 1 s
                continue
            inputs = proc(c, sampling_rate=sr, return_tensors="pt").to(_device(ctx))
            hidden = model(**inputs, output_hidden_states=True).hidden_states
            vecs.append(torch.stack(hidden).mean(dim=(0, 2)).squeeze(0).float().cpu().numpy())
    return np.mean(vecs, axis=0) if vecs else np.zeros(768, dtype=np.float32)


def clap_embed(ctx: StepContext, y48: np.ndarray) -> np.ndarray:
    model = clap(ctx)
    n = 480000
    chunks = [y48[i:i + n] for i in range(0, max(1, len(y48)), n)]
    chunks = [np.pad(c, (0, n - len(c))) for c in chunks if len(c) > 48000] or [np.pad(y48[:n], (0, max(0, n - len(y48))))]
    emb = model.get_audio_embedding_from_data(x=np.stack(chunks).astype(np.float32), use_tensor=False)
    return np.asarray(emb).mean(axis=0)


def embed(ctx: StepContext) -> StepResult:
    import librosa

    structure = read_json(ctx.analysis_dir / "structure.json")
    sections = structure.get("sections") or [{"start": 0.0, "end": structure["duration"], "label": "all"}]
    sources = {"mix": ctx.mix_path(), **ctx.stem_paths()}
    arrays: dict[str, np.ndarray] = {}
    _, proc = mert(ctx)
    for name, path in sources.items():
        y, sr = librosa.load(str(path), sr=proc.sampling_rate, mono=True)
        rows = [mert_embed(ctx, y[int(s["start"] * sr):int(s["end"] * sr)]) for s in sections]
        arrays[f"mert_sections_{name}"] = np.stack(rows)
    arrays["mert_song"] = arrays["mert_sections_mix"].mean(axis=0)
    clap_ok = True
    try:
        y48, sr48 = librosa.load(str(ctx.mix_path()), sr=48000, mono=True)
        arrays["clap_song"] = clap_embed(ctx, y48)
        arrays["clap_sections_mix"] = np.stack(
            [clap_embed(ctx, y48[int(s["start"] * sr48):int(s["end"] * sr48)]) for s in sections]
        )
    except Exception as error:
        clap_ok = f"{type(error).__name__}: {error}"[:300]
    arrays["section_bounds"] = np.array([[s["start"], s["end"]] for s in sections], dtype=np.float64)
    out = ctx.analysis_dir / "embeddings.npz"
    np.savez_compressed(out, **arrays)
    return StepResult(
        model=f"{MERT_ID}" + ("+laion-clap:" + CLAP_FILE if clap_ok is True else ""),
        version=f"transformers {package_version('transformers')}, laion_clap {package_version('laion_clap')}",
        path=str(out),
        extra={"sections": len(sections), "clap": clap_ok, "keys": sorted(arrays)},
    )
