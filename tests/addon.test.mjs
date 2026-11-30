import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { compile, Clock, FakeEngine, fakeDoc } from "./helpers.mjs";

const timeline = await compile("src/addon/timeline.ts");
const { ListeningAddon } = await compile("src/addon/addon.ts");
const { ListeningStore } = await compile("src/addon/store.ts");
const { resolveSession } = await compile("src/addon/session.ts");
const { readAddonFlag } = await compile("src/addon/flag.ts");
const ab = await compile("src/addon/ab.ts");
const memory = await compile("src/addon/memory.ts");

let dbCount = 0;
async function setup(options = {}) {
  const clock = new Clock();
  const engine = new FakeEngine(clock);
  const store = new ListeningStore(`test-${++dbCount}`);
  const addon = new ListeningAddon(engine, store, {
    now: () => clock.now,
    win: clock,
    doc: fakeDoc(),
    ...options,
  });
  await addon.init();
  return { clock, engine, store, addon };
}
const records = async (store) => (await store.allRecords()).sort((a, b) => a.t_wall_ms - b.t_wall_ms);
const ranges = (all) => all.filter((r) => r.kind === "range");

test("song time vs wall time at different speeds", () => {
  for (const rate of [0.5, 0.8, 1, 1.25, 1.5]) {
    assert.equal(timeline.songToWall(12, rate), 12 / rate);
    assert.equal(timeline.wallToSong(timeline.songToWall(12, rate), rate), 12);
  }
  assert.equal(timeline.advance(10, 10, 0.8), 18);
  assert.equal(timeline.advance(195, 10, 1, 200), 200);
});

test("grid maps song time to section, bar and beat", () => {
  const analysis = {
    song_id: "s", duration: 20,
    beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4],
    downbeats: [0, 2, 4],
    sections: [{ start: 0, end: 2, label: "intro" }, { start: 2, end: 20, label: "chorus" }],
  };
  assert.deepEqual(timeline.gridAt(analysis, 2.6), {
    section_index: 1, section_label: "chorus", section_start: 2, bar: 2, beat_in_bar: 2,
  });
  assert.equal(timeline.gridAt(null, 3).bar, null);
});

test("exposure ranges are stored in song time while slowed", async () => {
  const { clock, engine, store, addon } = await setup();
  engine.load("t1");
  engine.setRate(0.8);
  engine.play();
  clock.advance(10_000); // 10 s of wall time at 0.8x = 8 s of song
  engine.pause();
  await addon.flush();
  const r = ranges(await records(store));
  assert.equal(r.length, 1);
  assert.equal(r[0].data.start_s, 0);
  assert.equal(r[0].data.end_s, 8);
  assert.equal(r[0].data.wall_end_ms - r[0].data.wall_start_ms, 10_000);
  assert.equal(r[0].snapshot.speed, 0.8);
});

test("a speed change splits the range so each range has one state", async () => {
  const { clock, engine, store, addon } = await setup();
  engine.load("t1");
  engine.play();
  clock.advance(5_000);
  engine.setRate(0.5);
  clock.advance(4_000);
  engine.pause();
  clock.advance(1_000);
  await addon.flush();
  const all = await records(store);
  const r = ranges(all);
  assert.deepEqual(r.map((x) => [x.data.start_s, x.data.end_s, x.snapshot.speed]), [[0, 5, 1], [5, 7, 0.5]]);
  const speed = all.find((x) => x.type === "speed_change");
  assert.deepEqual([speed.data.from, speed.data.to], [1, 0.5]);
});

test("backward seek is a strong implicit signal and closes/reopens exposure", async () => {
  const { clock, engine, store, addon } = await setup();
  engine.load("t1");
  engine.play();
  clock.advance(30_000);
  engine.seek(20);
  clock.advance(5_000);
  engine.pause();
  await addon.flush();
  const all = await records(store);
  const seek = all.find((x) => x.type === "seek_back");
  assert.equal(seek.reliability, "implicit_strong");
  assert.deepEqual([seek.data.from, seek.data.to, seek.data.backward], [30, 20, true]);
  assert.deepEqual(ranges(all).map((x) => [x.data.start_s, x.data.end_s]), [[0, 30], [20, 25]]);
});

test("every event carries a full state snapshot and a client UUID", async () => {
  const { clock, engine, store, addon } = await setup();
  engine.load("t1");
  engine.play();
  clock.advance(2_000);
  addon.hit();
  await addon.flush();
  const hit = (await records(store)).find((x) => x.type === "hit");
  assert.match(hit.id, /^[0-9a-f-]{36}$/);
  assert.equal(hit.reliability, "explicit");
  for (const key of ["track_id", "play_id", "session_id", "position_s", "speed", "reverb", "eq", "volume", "stems", "mode", "variation", "context"])
    assert.ok(key in hit.snapshot, key);
  assert.equal(hit.snapshot.position_s, 2);
  assert.equal(typeof hit.snapshot.context.local_hour, "number");
});

test("plays get start how, end reasons and listening path", async () => {
  const { clock, engine, store, addon } = await setup();
  addon.noteIntent("t1", "picked");
  engine.load("t1");
  engine.play();
  clock.advance(20_000);
  addon.noteIntent("t2", "skip_next");
  engine.load("t2");
  engine.play();
  clock.advance(10_000);
  engine.end();
  addon.noteIntent("t3", "auto_next");
  engine.load("t3");
  engine.play();
  await addon.flush();
  const all = await records(store);
  const starts = all.filter((x) => x.type === "play_start");
  const ends = all.filter((x) => x.type === "play_end");
  assert.deepEqual(starts.map((x) => x.data.how), ["picked", "skip_next", "auto_next"]);
  assert.deepEqual(ends.map((x) => x.data.reason), ["skipped_next", "finished"]);
  assert.equal(starts[1].data.previous_play_id, starts[0].snapshot.play_id);
  assert.equal(starts[2].data.previous_track_id, "t2");
});

test("a paused play is closed as never resumed once the session gap passes", async () => {
  const { clock, engine, store, addon } = await setup({ sessionGapMin: 20 });
  engine.load("t1");
  engine.play();
  clock.advance(60_000);
  engine.pause();
  clock.advance(25 * 60_000);
  engine.play();
  await addon.flush();
  const all = await records(store);
  const end = all.find((x) => x.type === "play_end");
  assert.equal(end.data.reason, "paused_never_resumed");
  assert.equal(all.filter((x) => x.type === "session_start").length, 2);
  assert.equal(all.filter((x) => x.type === "play_start").length, 2);
});

test("sessions split on gaps over the threshold", () => {
  const a = resolveSession(null, 0, 20, () => "a");
  assert.ok(a.isNew);
  const b = resolveSession({ ...a.session, last_activity_ms: 0 }, 19 * 60_000, 20, () => "b");
  assert.equal(b.session.id, "a");
  const c = resolveSession(b.session, 19 * 60_000 + 20 * 60_000, 20, () => "c");
  assert.deepEqual([c.isNew, c.session.id], [true, "c"]);
});

test("a page killed while playing is recovered as an estimated range and play end", async () => {
  const first = await setup();
  first.engine.load("t1");
  first.engine.play();
  first.clock.advance(12_000); // heartbeat at 5 s and 10 s
  await first.addon.flush();
  // Page is killed: no pause, no pagehide. Next launch uses the same database.
  const clock = new Clock();
  clock.now = first.clock.now + 60_000;
  const addon = new ListeningAddon(new FakeEngine(clock), first.store, { now: () => clock.now, win: clock, doc: fakeDoc() });
  await addon.init();
  await addon.flush();
  const all = await records(first.store);
  const range = ranges(all).at(-1);
  assert.deepEqual([range.data.start_s, range.data.end_s, range.data.end_estimated], [0, 10, true]);
  const end = all.find((x) => x.type === "play_end");
  assert.deepEqual([end.data.reason, end.data.end_estimated], ["app_closed", true]);
});

test("slider drags log one coalesced volume change", async () => {
  const { clock, engine, store, addon } = await setup();
  engine.load("t1");
  for (const v of [0.9, 0.8, 0.7, 0.6]) {
    engine.setVolume(v);
    clock.advance(100);
  }
  clock.advance(1000);
  await addon.flush();
  const changes = (await records(store)).filter((x) => x.type === "volume_change");
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].data.from, changes[0].data.to], [1, 0.6]);
});

test("add-on flag defaults on and honours ?addon=off", () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(readAddonFlag("", storage), true);
  assert.equal(readAddonFlag("?addon=off", storage), false);
  assert.equal(readAddonFlag("", storage), false);
  assert.equal(readAddonFlag("?addon=on", storage), true);
});

test("A/B picks the moment with the most taps, replays and loops", () => {
  const rec = (type, data) => ({ type, data, snapshot: { track_id: "t1", position_s: data.position ?? null } });
  const all = [
    rec("hit", { position: 61 }), rec("hit", { position: 62.5 }),
    rec("seek_back", { to: 60.5 }), rec("hit", { position: 120 }),
  ];
  const m = ab.pickMoment(all, "t1", 200, { song_id: "s", duration: 200, downbeats: [58, 60, 62] });
  assert.ok(m.peak >= 60 && m.peak <= 64, `peak ${m.peak}`);
  assert.equal(m.start, 58);
  assert.equal(m.end - m.start, 8);
  assert.equal(ab.pickMoment([], "t1", 200, null), null);
});

test("A/B enhanced clip is loudness-matched", () => {
  const trim = ab.loudnessTrimDb({ vocals: 0.1, drums: 0.1 }, { drums: 6 });
  // Power goes from 0.02 to 0.01 + 0.0398 → trim ≈ -3.97 dB.
  assert.ok(Math.abs(trim + 3.97) < 0.02, String(trim));
  assert.equal(ab.loudnessTrimDb({}, { drums: 3 }), 0);
});

test("stem memory plan stays small: bass mono at half rate, then folds, then refuses", () => {
  const names = ["vocals", "drums", "bass", "other"];
  const mb = 1024 * 1024;
  // 4-min song with its original already taking 88 MiB of the 380 MiB budget.
  const mid = memory.planStemDecode(names, 240, 48000, 380 * mb - 88 * mb);
  assert.deepEqual([mid.ok, mid.mono, mid.half], [true, ["bass"], ["bass"]]);
  assert.ok(mid.bytes <= 292 * mb);
  // 5-min song: other and drums fold to mono to fit.
  const long = memory.planStemDecode(names, 300, 48000, 380 * mb - 110 * mb);
  assert.deepEqual([long.ok, long.mono], [true, ["bass", "other", "drums"]]);
  assert.equal(memory.planStemDecode(names, 900, 48000, 212 * mb).ok, false);
});
