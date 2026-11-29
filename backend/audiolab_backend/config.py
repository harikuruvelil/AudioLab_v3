"""Settings. Override with environment variables; defaults suit Hari's PC."""
from __future__ import annotations

import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path


def _default_data_dir() -> Path:
    if os.name == "nt":
        return Path(r"G:\AudioLab_data")
    return Path.home() / "AudioLab_data"


@dataclass
class Settings:
    data_dir: Path = field(default_factory=lambda: Path(os.environ.get("AUDIOLAB_DATA", str(_default_data_dir()))))
    host: str = field(default_factory=lambda: os.environ.get("AUDIOLAB_HOST", "127.0.0.1"))
    port: int = field(default_factory=lambda: int(os.environ.get("AUDIOLAB_PORT", "8765")))
    allowed_origins: tuple[str, ...] = field(
        default_factory=lambda: tuple(
            o.strip()
            for o in os.environ.get(
                "AUDIOLAB_ORIGINS",
                "https://harikuruvelil.github.io,http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:4173",
            ).split(",")
            if o.strip()
        )
    )
    # Stem models (names as listed by `audio-separator --list_models`).
    vocal_model: str = field(
        default_factory=lambda: os.environ.get("AUDIOLAB_VOCAL_MODEL", "model_bs_roformer_ep_317_sdr_12.9755.ckpt")
    )
    demucs_model: str = field(default_factory=lambda: os.environ.get("AUDIOLAB_DEMUCS_MODEL", "htdemucs_ft.yaml"))
    device: str = field(default_factory=lambda: os.environ.get("AUDIOLAB_DEVICE", "cuda"))
    max_attempts: int = 3
    frame_hop: float = 0.5
    # Set AUDIOLAB_FAKE_PIPELINE=1 in tests: runs the queue without ML models.
    fake_pipeline: bool = field(default_factory=lambda: os.environ.get("AUDIOLAB_FAKE_PIPELINE") == "1")

    @property
    def db_path(self) -> Path:
        return self.data_dir / "db" / "audiolab.sqlite"

    @property
    def originals(self) -> Path:
        return self.data_dir / "originals"

    @property
    def songs(self) -> Path:
        return self.data_dir / "songs"

    @property
    def models_dir(self) -> Path:
        return self.data_dir / "models"

    @property
    def exports(self) -> Path:
        return self.data_dir / "exports"

    def song_dir(self, song_id: str) -> Path:
        return self.songs / song_id

    def ensure_dirs(self) -> None:
        for path in (self.db_path.parent, self.originals, self.songs, self.models_dir, self.exports):
            path.mkdir(parents=True, exist_ok=True)

    def secret_key(self) -> str:
        """The shared key the phone sends. Created once; printed by start.ps1."""
        env = os.environ.get("AUDIOLAB_KEY")
        if env:
            return env
        path = self.data_dir / "secret.key"
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(secrets.token_urlsafe(24), encoding="utf-8")
        return path.read_text(encoding="utf-8").strip()
