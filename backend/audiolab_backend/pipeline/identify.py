"""Song identity: decoded-audio hash + Chromaprint fingerprint + file tags."""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess

from .common import StepContext, StepResult, ffmpeg, package_version, run


def pcm_hash_and_duration(ctx: StepContext) -> tuple[str, float]:
    """SHA-256 of the decoded audio (44.1 kHz stereo s16), so re-tagged or renamed files match."""
    proc = subprocess.Popen(
        [ffmpeg(), "-v", "error", "-i", str(ctx.original), "-map", "0:a:0", "-ac", "2", "-ar", "44100", "-f", "s16le", "-"],
        stdout=subprocess.PIPE,
    )
    digest = hashlib.sha256()
    total = 0
    assert proc.stdout
    for chunk in iter(lambda: proc.stdout.read(1 << 20), b""):
        digest.update(chunk)
        total += len(chunk)
    if proc.wait() != 0:
        raise RuntimeError("ffmpeg could not decode this file")
    return digest.hexdigest(), total / (44100 * 2 * 2)


def chromaprint(ctx: StepContext) -> list[int] | None:
    exe = shutil.which("fpcalc") or str(ctx.settings.data_dir / "bin" / "fpcalc.exe")
    try:
        out = run([exe, "-raw", "-json", "-length", "120", str(ctx.original)]).stdout
        return json.loads(out)["fingerprint"]
    except Exception:
        return None


def similarity(a: list[int], b: list[int]) -> float:
    """Share of matching bits between two raw Chromaprint fingerprints, best of small offsets."""
    best = 0.0
    for offset in range(-8, 9):
        pairs = [(a[i], b[i + offset]) for i in range(len(a)) if 0 <= i + offset < len(b)]
        if len(pairs) < 50:
            continue
        diff = sum(bin((x ^ y) & 0xFFFFFFFF).count("1") for x, y in pairs)
        best = max(best, 1 - diff / (32 * len(pairs)))
    return best


def read_tags(ctx: StepContext) -> dict:
    try:
        import mutagen

        audio = mutagen.File(str(ctx.original), easy=True)
        if not audio or not audio.tags:
            return {}
        first = lambda k: (audio.tags.get(k) or [None])[0]  # noqa: E731
        return {k: first(k) for k in ("title", "artist", "album", "genre", "date") if first(k)}
    except Exception:
        return {}


def identify(ctx: StepContext) -> StepResult:
    pcm, duration = pcm_hash_and_duration(ctx)
    fingerprint = chromaprint(ctx)
    tags = read_tags(ctx)
    match = ctx.db.song_by_pcm(pcm)
    how = "pcm_hash"
    if match is None and fingerprint:
        for row in ctx.db.songs_near_duration(duration):
            if row["fingerprint"] and similarity(fingerprint, json.loads(row["fingerprint"])) >= 0.9:
                match, how = row, "chromaprint"
                break
    if match is not None:
        ctx.song_id = match["song_id"]
    else:
        ctx.song_id = pcm[:24]
        how = "new"
        ctx.db.add_song(ctx.song_id, pcm, json.dumps(fingerprint) if fingerprint else None, duration, tags)
    ctx.db.link_file(ctx.file_hash, ctx.song_id)
    mix = ctx.mix_path()
    if not mix.exists():
        run([ffmpeg(), "-v", "error", "-y", "-i", str(ctx.original), "-map", "0:a:0", "-c:a", "flac", str(mix)])
    return StepResult(
        model="sha256-pcm+chromaprint",
        version=package_version("mutagen"),
        path=str(mix),
        extra={"match": how, "duration": duration, "tags": tags, "has_fingerprint": fingerprint is not None},
    )
