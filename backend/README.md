# AudioLab v3 backend (your PC)

Receives listening records and songs from the phone, separates stems, analyses each song, and builds the dataset.
Audio, stems and logs stay on your phone and this PC. No third-party service receives audio.

## What runs

- `python -m audiolab_backend` starts the **API** (FastAPI on `127.0.0.1:8765`) and the **worker** (one song at a time).
- SQLite (`<data>/db/audiolab.sqlite`) holds files, songs, events and the job queue. Jobs survive restarts: each finished step is saved, and a song interrupted mid-way resumes at the next step.
- Data folder: `G:\AudioLab_data` (change with `AUDIOLAB_DATA`).

Per song the worker runs:

| Step | What | Model | Output |
| --- | --- | --- | --- |
| identify | Decoded-audio SHA-256, Chromaprint fingerprint, file tags. Renamed/re-tagged copies map to the same `song_id`. | ffmpeg, fpcalc, mutagen | `mix.flac` |
| separate | Vocals with BS-RoFormer, then drums/bass/other with Demucs v4 on the instrumental. Falls back to Demucs alone. | `audio-separator` (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`, `htdemucs_ft`) | `stems/*.flac` (44.1 kHz) |
| structure | Beats, downbeats, tempo, sections (verse/chorus names with allin1; else A/B/C by repetition), key | allin1, or beat_this + novelty segmentation | `analysis/structure.json` |
| features | Every 0.5 s for mix + each stem: level, loudness, sub/bass energy, onset (punch), brightness, flux, novelty, vocal presence | librosa, pyloudnorm | `analysis/features.parquet` |
| embed | MERT per section and stem; LAION-CLAP for song and sections (optional step) | `m-a-p/MERT-v1-95M`, LAION-CLAP music | `analysis/embeddings.npz` |
| tags | Genre / mood / texture by local CLAP text prompts (optional step) | LAION-CLAP | `analysis/tags.json` |
| phone | AAC 160 kbps stems + compact analysis for the phone | ffmpeg | `phone/*.m4a`, `analysis_phone.json` |

Every step records its model name, version and run time (`outputs` table), so everything can be re-run with better models later without losing history.

Model choice: MVSEP's top 4-stem results are private ensembles. The best open 4-stem model is `htdemucs_ft`; open RoFormer models are clearly better on vocals, so vocals come from RoFormer. Swap models with `AUDIOLAB_VOCAL_MODEL` / `AUDIOLAB_DEMUCS_MODEL` (list them with `.venv\Scripts\audio-separator --list_models`).

## Setup (once)

From this folder in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File setup.ps1
```

It creates `.venv` (Python 3.10), installs PyTorch for CUDA 12.8 (needed by the RTX 5060 Ti), the models' packages and `fpcalc`, runs the tests and prints the **phone key**. Caches go to `G:\AudioLab_data\cache` to keep C: free.

**Disk:** about 4.1 GB of models (downloaded on first use), 5.6 GB for the Python environment, and about 25 MB per song-minute plus the original file. The pip cache (`<data>\cache\pip`, about 3 GB) is safe to delete after setup.
**Time (measured on the RTX 5060 Ti, 2026-11-29):** a 2:08 song took 164 s: separate 63 s, embed 89 s (includes first CLAP download), phone 8 s, features 2 s, structure 1.5 s. Expect about 2-3 minutes per song once models are cached. Real times are logged per step in `<data>/backend.log`.

**Windows note:** allin1 installs but can't import (madmom/natten have no Windows wheels), so sections are labelled A/B/C by the fallback instead of verse/chorus.

## Phone connection (Tailscale)

GitHub Pages is HTTPS, so Safari refuses a plain `http://` PC address. Tailscale gives the PC a private HTTPS address with a real certificate.

1. Install Tailscale on the PC (tailscale.com/download) and sign in.
2. Install the Tailscale app on the iPhone, same account, and turn it on.
3. In the Tailscale admin console → DNS: turn on **MagicDNS** and **HTTPS Certificates**.
4. Run `powershell -ExecutionPolicy Bypass -File restart.ps1`. It restarts the backend (so `start.ps1` runs `tailscale serve --bg 8765`) and prints your address, like `https://desktop-6q2ck3r.<tailnet>.ts.net`. Only your own devices can reach it (Serve, not Funnel). Use `restart.ps1` rather than Stop/Start-ScheduledTask, which can leave the old process holding the port.
5. In AudioLab v3: **Lab → PC connection**, paste the address and the key, tap **Save and connect**.

The API also checks the browser origin (`https://harikuruvelil.github.io`) and the key on every request.

## Start and auto-start

```powershell
powershell -ExecutionPolicy Bypass -File start.ps1            # start now
powershell -ExecutionPolicy Bypass -File install_autostart.ps1 # start at every Windows log-in
```

Remove auto-start: `Unregister-ScheduledTask -TaskName "AudioLab backend" -Confirm:$false`.

When the PC is off or asleep, the phone keeps logging and playing, shows **PC offline**, and retries with backoff (5 s up to 5 min). Everything uploads and processes when the PC is back.

## Export and report

```powershell
.venv\Scripts\python scripts\export.py   # -> G:\AudioLab_data\exports\<time>\*.parquet + DATA_DICTIONARY.md
.venv\Scripts\python scripts\report.py   # -> prints and saves exports\report.md
```

The report shows, per song and section, where taps, replays and loops cluster, normalised by how long you actually heard each section, which stem was most active at those moments, and the blind A/B win rate with a sign-test p-value.

## Tests

```powershell
.venv\Scripts\python -m pytest -q tests
```

Covers event dedupe (idempotent sync), auth and CORS, upload integrity, same-song detection, job resume after a simulated power-off mid-song, retry then fail, optional steps, and export/report joins. `python -m audiolab_backend --fake` runs the whole queue without models.

Useful endpoints (all need `Authorization: Bearer <key>`): `GET /health`, `GET /v1/jobs`, `POST /v1/jobs/retry-failed`.
