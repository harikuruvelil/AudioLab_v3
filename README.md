# AudioLab v3 (experimental)

AudioLab v2 plus a **listening-data add-on**: it records how you listen, in enough detail for a future model to learn which moments of a song you love.

**Live:** https://harikuruvelil.github.io/AudioLab_v3/
**v2 (untouched):** https://harikuruvelil.github.io/AudioLab_v2/

v3 is a copy of v2 (`harikuruvelil/AudioLab_v2` at `fa78840`). Player, EQ, reverb and slowing work exactly as in v2. The original v2 notes are in [docs/V2_README.md](docs/V2_README.md).

## What the add-on adds

- **This hits** button: one tap marks the moment (strongest signal).
- **Volume** slider (in-app). A web app can't read the iPhone's hardware volume buttons, so this slider is what gets logged.
- **Loop**: loops the current section (or the last 8 s before analysis exists).
- **Stems**: solo, mute and gain for vocals, drums, bass and other, once your PC has processed the song. Stems stay sample-locked through speed changes and seeks, and go through the same EQ and reverb.
- **Listening lab** (tap *Lab*): PC status, pending sync, processing queue, blind A/B test, PC settings, optional random variations (off by default).
- A raw log of everything: plays, pauses, seeks, speed/EQ/reverb/volume changes, stem changes, A/B trials, plus **exposure ranges** (what you actually heard, in song time, with the full state).

Everything is written to the phone first (IndexedDB). It syncs to your PC whenever the PC answers, and nothing is lost while it's off.

## Turning the add-on off

- In the app: *Lab → Turn the add-on off*. Or open `https://harikuruvelil.github.io/AudioLab_v3/?addon=off`.
- Turn it back on with `?addon=on`.
- Off means no listeners, no add-on UI, no logging, no sync. v3 then behaves like v2.
- The switch lives in [`src/addon/flag.ts`](src/addon/flag.ts).

## Where the code is

| Part | Path |
| --- | --- |
| Add-on (web) | `src/addon/` (logger, exposure, sessions, sync queue, stems, A/B, UI) |
| Hooks into v2 code | `src/audioEngine.ts` (action events, volume, external stem source), `src/App.tsx` (start the add-on, how each song started), `src/components/PlayerScreen.tsx` (one slot) |
| PC backend | `backend/` (FastAPI, SQLite, job queue, analysis pipeline, export and report) |
| Data dictionary | [`backend/DATA_DICTIONARY.md`](backend/DATA_DICTIONARY.md) |

## iPhone notes

- **Add v3 to your Home Screen** (Share → Add to Home Screen). Safari may clear a website's storage after about 7 days without a visit; Home Screen apps are kept. v3 also asks for persistent storage.
- v3 has its own storage names, so its library is separate from v2. Import songs once in v3.
- The original AudioLab (v1) removes every offline worker on `harikuruvelil.github.io`, including v3's. Opening v3 online once restores offline mode. Data is not affected.

**What iOS Safari lets a web app log:** time of day, weekday, time zone, session length, foreground/background, Home Screen or browser, online/offline, and pauses from the lock screen. **Not available:** hardware volume buttons, which output device is in use, headphone unplug events (iOS pauses audio; this shows up as a lock-screen or system pause), location and motion (not requested).

When the screen locks, iOS can freeze the page. v3 saves state on every pause and page hide, writes a heartbeat every 5 s while playing, and if the page was killed, the next launch closes that play as `app_closed` with an estimated end.

## Build and test

```sh
npm ci
npm test          # 41 tests: v2's plus add-on (song time, exposure, plays, sessions, recovery, sync, stems, A/B)
npm run build
```

Pushing to `main` publishes to GitHub Pages (Settings → Pages → Source: GitHub Actions).

Backend setup, Tailscale and auto-start: see [backend/README.md](backend/README.md).
