"""Stem separation with audio-separator: RoFormer vocals, then Demucs v4 on the instrumental."""
from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from .common import STEM_NAMES, StepContext, StepResult, package_version


def _find(outputs: list[str], folder: Path, label: str) -> Path:
    for name in outputs:
        if f"({label})".lower() in Path(name).name.lower():
            path = Path(name)
            return path if path.is_absolute() else folder / path
    raise RuntimeError(f"separator gave no {label} output: {outputs}")


def _add_into(target: Path, extra: Path) -> None:
    """target += extra (same length/rate), keeps vocals+drums+bass+other summing to the mix."""
    import numpy as np
    import soundfile as sf

    a, rate = sf.read(target, always_2d=True)
    b, rate_b = sf.read(extra, always_2d=True)
    assert rate == rate_b
    n = min(len(a), len(b))
    a[:n] += b[:n]
    sf.write(target, a, rate, subtype="PCM_24")


def separate(ctx: StepContext) -> StepResult:
    from audio_separator.separator import Separator

    settings = ctx.settings
    out = ctx.stems_dir
    with tempfile.TemporaryDirectory(dir=ctx.song_dir) as tmp_name:
        tmp = Path(tmp_name)
        sep = Separator(
            output_dir=str(tmp),
            output_format="FLAC",
            model_file_dir=str(settings.models_dir),
            sample_rate=44100,
        )
        models_used = []
        try:
            sep.load_model(model_filename=settings.vocal_model)
            first = sep.separate(str(ctx.mix_path()))
            vocals = _find(first, tmp, "Vocals")
            instrumental = _find(first, tmp, "Instrumental")
            models_used.append(settings.vocal_model)
            sep.load_model(model_filename=settings.demucs_model)
            second = sep.separate(str(instrumental))
            models_used.append(settings.demucs_model)
            shutil.copyfile(vocals, out / "vocals.flac")
            for stem in ("drums", "bass", "other"):
                shutil.copyfile(_find(second, tmp, stem.capitalize()), out / f"{stem}.flac")
            # Demucs may leave a little vocal bleed in its own vocals output: keep it in "other".
            try:
                _add_into(out / "other.flac", _find(second, tmp, "Vocals"))
            except RuntimeError:
                pass
            mode = "roformer_vocals+demucs"
        except Exception as error:  # fall back to Demucs alone on the full mix
            sep.load_model(model_filename=settings.demucs_model)
            outputs = sep.separate(str(ctx.mix_path()))
            models_used = [settings.demucs_model]
            for stem in STEM_NAMES:
                shutil.copyfile(_find(outputs, tmp, stem.capitalize()), out / f"{stem}.flac")
            mode = f"demucs_only (fallback: {type(error).__name__}: {error})"[:300]
    return StepResult(
        model="+".join(models_used),
        version=package_version("audio-separator"),
        path=str(out),
        extra={"mode": mode, "stems": STEM_NAMES},
    )
