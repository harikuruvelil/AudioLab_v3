import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { compile, Clock } from "./helpers.mjs";

const { SyncQueue, backoffDelay } = await compile("src/addon/sync.ts");
const { ListeningStore } = await compile("src/addon/store.ts");

let n = 0;
const record = (i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
  kind: "event", type: "hit", reliability: "explicit", schema: 1, app_version: "t",
  t_wall_ms: 1000 + i, snapshot: { track_id: "t1" }, data: { position: i },
});

/** In-memory stand-in for the PC: dedupes by record id like the real API. */
function fakeServer() {
  const server = { up: false, stored: new Map(), posts: 0, loseNextResponse: false };
  server.fetch = async (url, init = {}) => {
    if (!server.up) throw new TypeError("Failed to fetch");
    const path = new URL(url).pathname;
    assert.equal(init.headers.Authorization, "Bearer k");
    if (path === "/health") return Response.json({ ok: true, queue: { waiting: 0, running: null } });
    if (path === "/v1/events") {
      server.posts++;
      const { records } = JSON.parse(init.body);
      const accepted = [], duplicates = [];
      for (const r of records) (server.stored.has(r.id) ? duplicates : accepted).push(r.id), server.stored.set(r.id, r);
      if (server.loseNextResponse) {
        server.loseNextResponse = false;
        throw new TypeError("connection reset");
      }
      return Response.json({ accepted, duplicates });
    }
    return new Response("nf", { status: 404 });
  };
  return server;
}

async function setup(server) {
  const clock = new Clock();
  const store = new ListeningStore(`sync-${++n}`);
  const sync = new SyncQueue(store, () => [], {
    fetch: server.fetch, now: () => clock.now,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, batchSize: 50,
  });
  await sync.init();
  await sync.setConfig({ url: "https://pc.example.ts.net/", key: "k", autoUpload: true });
  return { clock, store, sync };
}

test("offline: records stay queued, playback-side writes never wait on the PC", async () => {
  const server = fakeServer();
  const { store, sync } = await setup(server);
  for (let i = 0; i < 120; i++) await store.add(record(i));
  await sync.run();
  assert.equal(sync.status.online, false);
  assert.equal(await store.countPending(), 120);
  assert.equal(server.stored.size, 0);
});

test("catch-up: everything syncs once the PC is back", async () => {
  const server = fakeServer();
  const { store, sync } = await setup(server);
  for (let i = 0; i < 120; i++) await store.add(record(i));
  await sync.run();
  server.up = true;
  await sync.run();
  assert.equal(sync.status.online, true);
  assert.equal(await store.countPending(), 0);
  assert.equal(server.stored.size, 120);
});

test("idempotent: a lost response re-sends the batch and the server dedupes it", async () => {
  const server = fakeServer();
  server.up = true;
  const { store, sync } = await setup(server);
  for (let i = 0; i < 10; i++) await store.add(record(i));
  server.loseNextResponse = true;
  await sync.run();
  assert.equal(await store.countPending(), 10, "unconfirmed records stay pending");
  await sync.run();
  assert.equal(await store.countPending(), 0);
  assert.equal(server.stored.size, 10, "no duplicates on the PC");
});

test("health checks back off while the PC is off", async () => {
  assert.deepEqual([1, 2, 3, 7, 50].map(backoffDelay), [5000, 10000, 20000, 300000, 300000]);
  const server = fakeServer();
  const { sync } = await setup(server);
  await sync.run();
  await sync.run();
  assert.ok(sync.status.nextAttemptMs > 0);
  assert.equal(sync.status.online, false);
});

test("a hung PC times out instead of blocking", async () => {
  const clock = new Clock();
  const store = new ListeningStore(`sync-${++n}`);
  const hung = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  const sync = new SyncQueue(store, () => [], {
    fetch: hung, now: () => clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  await sync.init();
  await sync.setConfig({ url: "https://pc", key: "k", autoUpload: true });
  const pass = sync.run();
  await new Promise((r) => setImmediate(r));
  clock.advance(3000);
  await pass;
  assert.equal(sync.status.online, false);
  assert.equal(sync.status.lastError, "timed out");
});
