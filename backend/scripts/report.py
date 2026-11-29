"""Is this real? Where taps/replays/loops cluster, which stem was most active then, and A/B results.

    python scripts/report.py            -> prints, and writes <data>/exports/report.md
"""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict
from math import comb
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from audiolab_backend.config import Settings  # noqa: E402
from audiolab_backend.dataset import Dataset  # noqa: E402
from audiolab_backend.db import Database  # noqa: E402

SIGNALS = {"hit": "taps", "replay_section": "replays", "seek_back": "replays", "loop_set": "loops"}


def signal_time(record: dict) -> float | None:
    d = record["data"]
    v = d.get("position") if record["type"] == "hit" else d.get("start") if record["type"] == "loop_set" else d.get("to")
    return float(v) if isinstance(v, (int, float)) else None


def sign_test(wins: int, losses: int) -> float:
    """Two-sided exact binomial test, p = 0.5."""
    n = wins + losses
    if n == 0:
        return 1.0
    k = min(wins, losses)
    p = sum(comb(n, i) for i in range(k + 1)) / 2 ** n
    return min(1.0, 2 * p)


def most_active_stem(ds: Dataset, song_id: str, t: float) -> str | None:
    """Stem whose loudness at t is furthest above its own song average (z-score)."""
    f = ds.frames(song_id)
    if f is None:
        return None
    best, best_z = None, -np.inf
    for stem, g in f[f["stem"] != "mix"].groupby("stem"):
        mu, sd = g["rms_db"].mean(), g["rms_db"].std() + 1e-6
        row = g.iloc[(g["frame_time"] - t).abs().argsort()[:1]]
        z = float((row["rms_db"].iloc[0] - mu) / sd)
        if z > best_z:
            best, best_z = stem, z
    return best


def build_report(ds: Dataset) -> str:
    lines = ["# AudioLab listening report", ""]
    by_song: dict[str, list[dict]] = defaultdict(list)
    exposure: dict[tuple[str, int | None], float] = defaultdict(float)
    for r in ds.records:
        _, song_id = ds.song_of(r)
        if not song_id:
            continue
        if r["kind"] == "range":
            d = r["data"]
            s = ds.structure(song_id)
            if s:
                for i, sec in enumerate(s["sections"]):
                    overlap = max(0.0, min(d["end_s"], sec["end"]) - max(d["start_s"], sec["start"]))
                    exposure[(song_id, i)] += overlap
            else:
                exposure[(song_id, None)] += d["end_s"] - d["start_s"]
        elif r["type"] in SIGNALS:
            by_song[song_id].append(r)
    if not by_song:
        lines += ["No taps, replays or loops yet. Listen with the app for a while, then run this again.", ""]
    for song_id, signals in sorted(by_song.items(), key=lambda kv: -len(kv[1])):
        meta = ds.songs.get(song_id, {})
        title = meta.get("title") or song_id
        lines += [f"## {title}" + (f" — {meta['artist']}" if meta.get("artist") else ""), ""]
        s = ds.structure(song_id)
        counts: dict[int | None, Counter] = defaultdict(Counter)
        stems: dict[int | None, Counter] = defaultdict(Counter)
        for r in signals:
            t = signal_time(r)
            section, _, _ = ds.section_at(song_id, t)
            counts[section][SIGNALS[r["type"]]] += 1
            stem = most_active_stem(ds, song_id, t) if t is not None else None
            if stem:
                stems[section][stem] += 1
        lines += ["| Section | Time | Taps | Replays | Loops | Heard (s) | Signals per min heard | Most active stem then |",
                  "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |"]
        rows = range(len(s["sections"])) if s else [None]
        for i in rows:
            c = counts.get(i, Counter())
            heard = exposure.get((song_id, i), 0.0)
            total = sum(c.values())
            rate = f"{60 * total / heard:.2f}" if heard > 5 else "–"
            name = f'{i + 1}. {s["sections"][i]["label"]}' if s else "whole song"
            span = f'{s["sections"][i]["start"]:.0f}–{s["sections"][i]["end"]:.0f} s' if s else ""
            top = stems.get(i, Counter()).most_common(1)
            lines.append(f"| {name} | {span} | {c['taps']} | {c['replays']} | {c['loops']} | {heard:.0f} | {rate} | "
                         f"{top[0][0] + f' ({top[0][1]})' if top else '–'} |")
        lines.append("")
    trials: dict[str, dict] = {}
    for r in ds.records:
        if r["type"] in ("ab_present", "ab_pick"):
            trials.setdefault(r["data"]["trial_id"], {})[r["type"]] = r["data"]
    picks = [t for t in trials.values() if "ab_pick" in t]
    lines += ["## Blind A/B results", ""]
    if not picks:
        lines += ["No finished A/B tests yet.", ""]
    else:
        tally = Counter(t["ab_pick"]["picked"] for t in picks)
        by_kind: dict[str, Counter] = defaultdict(Counter)
        for t in picks:
            kind = (t["ab_pick"].get("enhancement") or {}).get("kind", "?")
            by_kind[kind][t["ab_pick"]["picked"]] += 1
        e, o, n = tally["enhanced"], tally["original"], tally["no_difference"]
        decided = e + o
        lines += [f"- Trials: {len(picks)} (enhanced won {e}, original won {o}, no difference {n})",
                  f"- Enhanced win rate when you picked one: {100 * e / decided:.0f}%" if decided else "- No decided trials yet",
                  f"- Sign test p-value (enhanced vs original): {sign_test(e, o):.3f} (below 0.05 suggests a real preference)", ""]
        lines += ["| Enhancement | Enhanced | Original | No difference |", "| --- | ---: | ---: | ---: |"]
        for kind, c in by_kind.items():
            lines.append(f"| {kind} | {c['enhanced']} | {c['original']} | {c['no_difference']} |")
        lines.append("")
    lines += ["Signals per minute heard divide by exposure, so a section you hear often doesn't win just by being played more.", ""]
    return "\n".join(lines)


def main() -> str:
    settings = Settings()
    ds = Dataset(settings, Database(settings.db_path))
    text = build_report(ds)
    settings.exports.mkdir(parents=True, exist_ok=True)
    (settings.exports / "report.md").write_text(text, encoding="utf-8")
    print(text)
    return text


if __name__ == "__main__":
    main()
