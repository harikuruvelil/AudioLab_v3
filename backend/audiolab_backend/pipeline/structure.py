"""Beats, downbeats, tempo, sections and key. allin1 first, beat_this + novelty segmentation as fallback."""
from __future__ import annotations

import string
import tempfile
from pathlib import Path

import numpy as np

from .common import StepContext, StepResult, package_version, write_json

PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def estimate_key(chroma_mean: np.ndarray) -> tuple[str, float]:
    """Krumhansl-Schmuckler key profile correlation."""
    best = ("C major", -2.0)
    for i in range(12):
        for profile, mode in ((MAJOR, "major"), (MINOR, "minor")):
            r = float(np.corrcoef(np.roll(profile, i), chroma_mean)[0, 1])
            if r > best[1]:
                best = (f"{PITCHES[i]} {mode}", r)
    return best


def novelty_sections(features: np.ndarray, times: np.ndarray, downbeats: np.ndarray, end: float,
                     kernel: int = 16, min_gap: int = 16) -> list[dict]:
    """Checkerboard novelty on a beat-synchronous self-similarity matrix, boundaries snapped to bars,
    then sections with similar sound get the same letter (A, B, C...)."""
    from scipy.signal import find_peaks

    f = features / (np.linalg.norm(features, axis=0, keepdims=True) + 1e-9)
    ssm = f.T @ f
    n = ssm.shape[0]
    half = kernel // 2
    sign = np.ones((kernel, kernel))
    sign[:half, half:] = -1
    sign[half:, :half] = -1
    gauss = np.exp(-0.5 * ((np.arange(kernel) - half + 0.5) / (0.4 * half)) ** 2)
    k = sign * np.outer(gauss, gauss)
    padded = np.pad(ssm, half, mode="edge")
    nov = np.array([np.sum(padded[i:i + kernel, i:i + kernel] * k) for i in range(n)])
    nov = np.maximum(nov, 0)
    peaks, _ = find_peaks(nov, distance=min_gap, prominence=np.std(nov) * 0.5 if n else 0)
    bounds = [0.0] + [float(times[p]) for p in peaks] + [float(end)]
    if len(downbeats):
        bounds = [0.0] + [float(downbeats[np.argmin(np.abs(downbeats - b))]) for b in bounds[1:-1]] + [float(end)]
    bounds = sorted(set(round(b, 3) for b in bounds))
    segments = [(a, b) for a, b in zip(bounds[:-1], bounds[1:]) if b - a > 1.0]
    means = []
    for a, b in segments:
        mask = (times >= a) & (times < b)
        means.append(features[:, mask].mean(axis=1) if mask.any() else features.mean(axis=1))
    labels: list[str] = []
    centroids: list[np.ndarray] = []
    for m in means:
        m = m / (np.linalg.norm(m) + 1e-9)
        sims = [float(m @ c) for c in centroids]
        if sims and max(sims) > 0.97:
            labels.append(string.ascii_uppercase[int(np.argmax(sims))])
        else:
            centroids.append(m)
            labels.append(string.ascii_uppercase[min(len(centroids) - 1, 25)])
    return [{"start": a, "end": b, "label": lab} for (a, b), lab in zip(segments, labels)]


def _fallback(ctx: StepContext, path: Path) -> tuple[dict, str, str]:
    import librosa

    y, sr = librosa.load(str(path), sr=22050, mono=True)
    duration = len(y) / sr
    try:
        from beat_this.inference import File2Beats

        f2b = File2Beats(checkpoint_path="final0", device=ctx.settings.device, dbn=False)
        beats, downbeats = f2b(str(path))
        beats, downbeats = np.asarray(beats, float), np.asarray(downbeats, float)
        beat_model, beat_version = "beat_this:final0", package_version("beat_this")
    except Exception:
        tempo, frames = librosa.beat.beat_track(y=y, sr=sr)
        beats = librosa.frames_to_time(frames, sr=sr)
        downbeats = beats[::4]
        beat_model, beat_version = "librosa.beat_track(4/4 assumed)", package_version("librosa")
    hop = 512
    chroma = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=hop)
    mfcc = librosa.feature.mfcc(y=y, sr=sr, hop_length=hop, n_mfcc=13)
    beat_frames = librosa.time_to_frames(beats, sr=sr, hop_length=hop)
    sync = librosa.util.sync(np.vstack([chroma, mfcc[1:] / 50.0]), beat_frames, aggregate=np.median)
    times = np.concatenate([[0.0], beats])[: sync.shape[1]]
    sections = novelty_sections(sync, times, downbeats, duration)
    key, conf = estimate_key(chroma.mean(axis=1))
    ibi = np.diff(beats)
    data = {
        "duration": duration,
        "tempo": float(60.0 / np.median(ibi)) if len(ibi) else None,
        "key": key,
        "key_confidence": conf,
        "beats": [round(float(b), 3) for b in beats],
        "downbeats": [round(float(b), 3) for b in downbeats],
        "sections": sections,
        "section_labels": "letters (repetition clusters), not names",
    }
    return data, f"{beat_model}+novelty-ssm", f"{beat_version}/librosa {package_version('librosa')}"


def structure(ctx: StepContext) -> StepResult:
    path = ctx.mix_path()
    out = ctx.analysis_dir / "structure.json"
    try:
        import allin1

        with tempfile.TemporaryDirectory(dir=ctx.song_dir) as tmp:
            result = allin1.analyze(
                str(path), device=ctx.settings.device, demix_dir=f"{tmp}/demix", spec_dir=f"{tmp}/spec",
                keep_byproducts=False,
            )
        import librosa

        y, sr = librosa.load(str(path), sr=22050, mono=True)
        key, conf = estimate_key(librosa.feature.chroma_cqt(y=y, sr=sr).mean(axis=1))
        data = {
            "duration": len(y) / sr,
            "tempo": float(result.bpm) if result.bpm else None,
            "key": key,
            "key_confidence": conf,
            "beats": [round(float(b), 3) for b in result.beats],
            "downbeats": [round(float(b), 3) for b in result.downbeats],
            "sections": [{"start": float(s.start), "end": float(s.end), "label": s.label} for s in result.segments],
            "section_labels": "allin1 harmonix labels",
        }
        model, version = "allin1:harmonix-all", package_version("allin1")
    except Exception as error:
        data, model, version = _fallback(ctx, path)
        data["allin1_unavailable"] = f"{type(error).__name__}: {error}"[:300]
    write_json(out, data)
    return StepResult(model=model, version=version, path=str(out),
                      extra={"sections": len(data["sections"]), "tempo": data["tempo"], "key": data["key"]})
