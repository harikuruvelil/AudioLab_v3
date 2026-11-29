from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..config import Settings
from ..db import Database

STEM_NAMES = ["vocals", "drums", "bass", "other"]


@dataclass
class StepContext:
    settings: Settings
    db: Database
    file_hash: str
    original: Path
    song_id: str | None = None

    @property
    def song_dir(self) -> Path:
        assert self.song_id, "identify must run first"
        path = self.settings.song_dir(self.song_id)
        path.mkdir(parents=True, exist_ok=True)
        return path

    @property
    def stems_dir(self) -> Path:
        path = self.song_dir / "stems"
        path.mkdir(exist_ok=True)
        return path

    @property
    def analysis_dir(self) -> Path:
        path = self.song_dir / "analysis"
        path.mkdir(exist_ok=True)
        return path

    def stem_paths(self) -> dict[str, Path]:
        return {p.stem: p for p in sorted(self.stems_dir.glob("*.flac"))}

    def mix_path(self) -> Path:
        """Decoded full mix (FLAC, original rate) made during identify."""
        return self.song_dir / "mix.flac"


@dataclass
class StepResult:
    model: str
    version: str
    path: str
    extra: dict[str, Any] | None = None


def ffmpeg() -> str:
    exe = shutil.which("ffmpeg")
    if not exe:
        raise RuntimeError("ffmpeg not found on PATH")
    return exe


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, capture_output=True, **kwargs)


def write_json(path: Path, value: Any) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def package_version(name: str) -> str:
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return "unknown"
