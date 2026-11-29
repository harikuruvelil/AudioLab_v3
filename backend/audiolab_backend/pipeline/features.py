"""Frame-level features every 0.5 s for the full mix and each stem, saved as Parquet."""
from __future__ import annotations

import numpy as np

from .common import StepContext, StepResult, package_version

FEATURE_VERSION = "features-v1"
SR = 22050
N_FFT = 2048
HOP = 512


def _db(x, floor=-100.0):
    return np.maximum(floor, 10 * np.log10(np.maximum(x, 1e-12)))


def frame_features(y: np.ndarray, sr: int, hop_s: float) -> dict[str, np.ndarray]:
    import librosa
    import pyloudnorm as pyln

    spf = int(round(hop_s * sr))
    n = int(np.ceil(len(y) / spf))
    power = np.abs(librosa.stft(y, n_fft=N_FFT, hop_length=HOP)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=N_FFT)
    onset = librosa.onset.onset_strength(S=librosa.power_to_db(power), sr=sr, hop_length=HOP)
    centroid = librosa.feature.spectral_centroid(S=np.sqrt(power), sr=sr)[0]
    flux = np.concatenate([[0.0], np.maximum(0, np.diff(np.sqrt(power), axis=1)).sum(axis=0)])
    mfcc = librosa.feature.mfcc(S=librosa.power_to_db(power), n_mfcc=13)
    stft_t = librosa.frames_to_time(np.arange(power.shape[1]), sr=sr, hop_length=HOP)
    sub = power[(freqs >= 20) & (freqs < 60)].sum(axis=0)
    bass = power[(freqs >= 60) & (freqs < 250)].sum(axis=0)
    total = power.sum(axis=0)
    meter = pyln.Meter(sr, block_size=0.4)
    out = {k: np.zeros(n) for k in ("rms_db", "lufs_m", "sub_db", "bass_db", "bass_ratio", "onset_mean", "onset_max",
                                    "centroid_hz", "flux", "novelty")}
    prev = None
    for i in range(n):
        seg = y[i * spf:(i + 1) * spf]
        out["rms_db"][i] = 20 * np.log10(max(1e-6, float(np.sqrt(np.mean(seg ** 2)))) if len(seg) else -120)
        # Momentary loudness over 0.4 s ending at the frame centre (approximate, mono).
        centre = min(len(y), i * spf + spf // 2 + int(0.2 * sr))
        block = y[max(0, centre - int(0.4 * sr)):centre]
        try:
            out["lufs_m"][i] = meter.integrated_loudness(block) if len(block) >= int(0.4 * sr) else np.nan
        except Exception:
            out["lufs_m"][i] = np.nan
        mask = (stft_t >= i * hop_s) & (stft_t < (i + 1) * hop_s)
        if not mask.any():
            continue
        out["sub_db"][i] = float(_db(sub[mask].mean()))
        out["bass_db"][i] = float(_db(bass[mask].mean()))
        out["bass_ratio"][i] = float(bass[mask].sum() / max(1e-12, total[mask].sum()))
        out["onset_mean"][i] = float(onset[mask].mean())
        out["onset_max"][i] = float(onset[mask].max())
        out["centroid_hz"][i] = float(centroid[mask].mean())
        out["flux"][i] = float(flux[mask].mean())
        m = mfcc[:, mask].mean(axis=1)
        out["novelty"][i] = float(np.linalg.norm(m - prev)) if prev is not None else 0.0
        prev = m
    out["lufs_m"] = np.where(np.isfinite(out["lufs_m"]), out["lufs_m"], -70.0)
    return out


def features(ctx: StepContext) -> StepResult:
    import librosa
    import pandas as pd

    hop = ctx.settings.frame_hop
    sources = {"mix": ctx.mix_path(), **ctx.stem_paths()}
    frames = []
    per_source = {}
    for name, path in sources.items():
        y, _ = librosa.load(str(path), sr=SR, mono=True)
        f = frame_features(y, SR, hop)
        per_source[name] = f
        df = pd.DataFrame(f)
        df.insert(0, "frame_time", np.arange(len(df)) * hop)
        df.insert(0, "stem", name)
        df.insert(0, "song_id", ctx.song_id)
        frames.append(df)
    table = pd.concat(frames, ignore_index=True)
    if "vocals" in per_source:
        vocal = per_source["vocals"]["rms_db"]
        mix = per_source["mix"]["rms_db"]
        n = min(len(vocal), len(mix))
        rel = np.full(len(mix), np.nan)
        rel[:n] = vocal[:n] - mix[:n]
        presence = (np.nan_to_num(rel, nan=-99) > -20) & (np.pad(vocal, (0, max(0, len(mix) - len(vocal))), constant_values=-120)[: len(mix)] > -45)
        mask = table["stem"] == "mix"
        table.loc[mask, "vocal_rel_db"] = rel
        table.loc[mask, "vocal_present"] = presence.astype(float)
    table["feature_version"] = FEATURE_VERSION
    out = ctx.analysis_dir / "features.parquet"
    table.to_parquet(out, index=False)
    return StepResult(model=FEATURE_VERSION, version=f"librosa {package_version('librosa')}, pyloudnorm {package_version('pyloudnorm')}",
                      path=str(out), extra={"rows": len(table), "hop": hop, "sources": list(sources)})
