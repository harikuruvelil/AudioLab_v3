import type { ListeningStore, SongEntry } from "./store";

export interface SyncConfig {
  url: string;
  key: string;
  autoUpload: boolean;
}

export interface SyncStatus {
  configured: boolean;
  online: boolean | null;
  checking: boolean;
  lastOkMs: number | null;
  lastError: string | null;
  pendingRecords: number;
  pendingSongs: number;
  processing: number;
  queue: { waiting: number; running: string | null } | null;
  nextAttemptMs: number | null;
}

type Fetch = typeof fetch;

export interface SyncOptions {
  fetch?: Fetch;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  getTrackBlob?: (trackId: string) => Promise<Blob | undefined>;
  onSongUpdate?: (song: SongEntry) => void;
  healthTimeoutMs?: number;
  requestTimeoutMs?: number;
  uploadTimeoutMs?: number;
  batchSize?: number;
}

export const CONFIG_KEY = "sync_config";
export const BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000];

/** Retry delay after `failures` consecutive failed health checks. */
export const backoffDelay = (failures: number) =>
  BACKOFF_MS[Math.min(BACKOFF_MS.length - 1, Math.max(0, failures - 1))];

/**
 * Pushes records and songs to the PC when it answers a health check.
 * Every request has a short timeout, nothing here is awaited by playback or
 * UI, and records are only marked synced after the server confirms them.
 */
export class SyncQueue {
  private config: SyncConfig | null = null;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private failures = 0;
  private listeners = new Set<(status: SyncStatus) => void>();
  private fetcher: Fetch;
  private now: () => number;
  status: SyncStatus = {
    configured: false,
    online: null,
    checking: false,
    lastOkMs: null,
    lastError: null,
    pendingRecords: 0,
    pendingSongs: 0,
    processing: 0,
    queue: null,
    nextAttemptMs: null,
  };
  constructor(
    private store: ListeningStore,
    private songs: () => SongEntry[],
    private options: SyncOptions = {},
  ) {
    this.fetcher = options.fetch ?? ((...args) => fetch(...args));
    this.now = options.now ?? (() => Date.now());
  }
  async init() {
    this.config = (await this.store.get<SyncConfig>(CONFIG_KEY)) ?? null;
    this.update({ configured: !!this.config?.url });
    await this.refreshCounts();
  }
  getConfig() {
    return this.config;
  }
  async setConfig(config: SyncConfig) {
    const url = config.url.trim().replace(/\/+$/, "");
    this.config = { ...config, url };
    await this.store.set(CONFIG_KEY, this.config);
    this.failures = 0;
    this.update({ configured: !!url, online: null, lastError: null });
    this.kick(0);
  }
  subscribe(listener: (status: SyncStatus) => void) {
    this.listeners.add(listener);
    listener(this.status);
    return () => {
      this.listeners.delete(listener);
    };
  }
  /** Ask for a sync soon. Safe to call often. */
  kick(delay = 2000) {
    if (this.timer !== null) (this.options.clearTimeout ?? clearTimeout)(this.timer as never);
    this.timer = (this.options.setTimeout ?? setTimeout)(() => {
      this.timer = null;
      void this.run();
    }, delay);
    this.update({ nextAttemptMs: this.now() + delay });
  }
  stop() {
    if (this.timer !== null) (this.options.clearTimeout ?? clearTimeout)(this.timer as never);
    this.timer = null;
  }
  /** One full pass. Concurrent calls share the same pass. */
  run() {
    if (!this.running)
      this.running = this.pass().finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private async pass() {
    await this.refreshCounts();
    const config = this.config;
    if (!config?.url) {
      this.update({ configured: false, online: null });
      return;
    }
    this.update({ checking: true });
    let healthy = false;
    try {
      const health = await this.request("/health", {}, this.options.healthTimeoutMs ?? 3000);
      healthy = health.ok;
      if (healthy) {
        const body = await health.json().catch(() => ({}));
        this.update({ queue: body?.queue ?? null });
      }
    } catch (error) {
      this.update({ lastError: describe(error) });
    }
    if (!healthy) {
      this.failures++;
      this.update({ online: false, checking: false });
      this.kick(backoffDelay(this.failures));
      return;
    }
    this.failures = 0;
    this.update({ online: true, lastOkMs: this.now(), lastError: null });
    let more = false;
    try {
      more = await this.pushRecords();
      await this.pushSongs(config);
      await this.pullResults();
    } catch (error) {
      this.update({ lastError: describe(error) });
      more = true;
    }
    await this.refreshCounts();
    this.update({ checking: false });
    const busy = more || this.status.pendingSongs > 0 || this.status.processing > 0;
    this.kick(busy ? 15_000 : 60_000);
  }

  /** Returns true when more records remain. */
  private async pushRecords() {
    const size = this.options.batchSize ?? 200;
    for (let round = 0; round < 20; round++) {
      const batch = await this.store.pending(size);
      if (!batch.length) return false;
      const response = await this.request(
        "/v1/events",
        { method: "POST", body: JSON.stringify({ records: batch }), headers: { "Content-Type": "application/json" } },
        this.options.requestTimeoutMs ?? 8000,
      );
      if (!response.ok) throw new Error(`events ${response.status}`);
      const body = (await response.json()) as { accepted?: string[]; duplicates?: string[] };
      const confirmed = [...(body.accepted ?? []), ...(body.duplicates ?? [])];
      const sent = new Set(batch.map((r) => r.id));
      await this.store.markSynced(confirmed.filter((id) => sent.has(id)));
      if (batch.length < size) return false;
    }
    return true;
  }

  private async pushSongs(config: SyncConfig) {
    for (const song of this.songs()) {
      if (!["local", "uploading", "failed"].includes(song.status)) continue;
      const known = await this.request(`/v1/files/${song.file_hash}`, {}, this.options.requestTimeoutMs ?? 8000);
      if (known.ok) {
        await this.applyServerSong(song, await known.json());
        continue;
      }
      if (known.status !== 404) throw new Error(`files ${known.status}`);
      if (!config.autoUpload) continue;
      const blob = await this.options.getTrackBlob?.(song.track_id);
      if (!blob) continue;
      await this.saveSong({ ...song, status: "uploading", error: null });
      const form = new FormData();
      form.append(
        "meta",
        JSON.stringify({ track_id: song.track_id, file_hash: song.file_hash, filename: song.filename }),
      );
      // iOS Safari can send an IndexedDB-backed Blob as an empty part, which the
      // PC rejects (422). Copy the bytes into a fresh in-memory Blob first.
      const bytes = await blob.arrayBuffer();
      form.append("file", new Blob([bytes], { type: blob.type || "application/octet-stream" }), song.filename);
      try {
        const response = await this.request(
          "/v1/songs",
          { method: "POST", body: form },
          this.options.uploadTimeoutMs ?? 300_000,
        );
        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).slice(0, 160);
          throw new Error(`upload ${response.status}${detail ? `: ${detail}` : ""}`);
        }
        await this.applyServerSong(song, await response.json());
      } catch (error) {
        await this.saveSong({ ...song, status: "local", error: describe(error) });
        throw error;
      }
    }
  }

  private async pullResults() {
    for (const song of this.songs()) {
      if (song.status === "queued" || song.status === "processing") {
        const response = await this.request(`/v1/files/${song.file_hash}`, {}, this.options.requestTimeoutMs ?? 8000);
        if (response.ok) await this.applyServerSong(song, await response.json());
      }
      const current = this.songs().find((s) => s.track_id === song.track_id) ?? song;
      if (current.status === "done" && current.song_id && !current.assets_ready)
        await this.downloadAssets(current);
    }
  }

  /** Cache stems + analysis on the phone so stem features work offline. */
  private async downloadAssets(song: SongEntry) {
    const timeout = this.options.uploadTimeoutMs ?? 300_000;
    const analysisResponse = await this.request(`/v1/songs/${song.song_id}/analysis.json`, {}, timeout);
    if (!analysisResponse.ok) throw new Error(`analysis ${analysisResponse.status}`);
    const analysis = await analysisResponse.json();
    const stems: string[] = analysis.stems ?? [];
    for (const name of stems) {
      const key = `${song.song_id}:stem:${name}`;
      if (await this.store.getAsset(key)) continue;
      const response = await this.request(`/v1/songs/${song.song_id}/stems/${name}.m4a`, {}, timeout);
      if (!response.ok) throw new Error(`stem ${name} ${response.status}`);
      await this.store.putAsset(key, await response.blob());
    }
    await this.store.putAsset(`${song.song_id}:analysis`, analysis);
    await this.saveSong({ ...song, assets_ready: true });
  }

  private async applyServerSong(song: SongEntry, body: Record<string, unknown>) {
    const status = String(body.status ?? "queued");
    const mapped: SongEntry["status"] =
      status === "done" ? "done" : status === "failed" ? "failed" : status === "running" ? "processing" : "queued";
    await this.saveSong({
      ...song,
      song_id: (body.song_id as string) ?? song.song_id,
      status: mapped,
      stage: (body.stage as string) ?? null,
      error: (body.error as string) ?? null,
    });
  }
  private async saveSong(song: SongEntry) {
    const next = { ...song, updated_ms: this.now() };
    await this.store.putSong(next);
    this.options.onSongUpdate?.(next);
  }

  private async request(path: string, init: RequestInit, timeoutMs: number) {
    const config = this.config!;
    const controller = new AbortController();
    const timer = (this.options.setTimeout ?? setTimeout)(() => controller.abort(), timeoutMs);
    try {
      return await this.fetcher(config.url + path, {
        ...init,
        headers: { ...(init.headers ?? {}), Authorization: `Bearer ${config.key}` },
        signal: controller.signal,
        cache: "no-store",
      });
    } finally {
      (this.options.clearTimeout ?? clearTimeout)(timer as never);
    }
  }
  async refreshCounts() {
    const songs = this.songs();
    this.update({
      pendingRecords: await this.store.countPending().catch(() => this.status.pendingRecords),
      pendingSongs: songs.filter((s) => ["local", "uploading"].includes(s.status)).length,
      processing: songs.filter((s) => ["queued", "processing"].includes(s.status) || (s.status === "done" && !s.assets_ready)).length,
    });
  }
  private update(patch: Partial<SyncStatus>) {
    this.status = { ...this.status, ...patch };
    this.listeners.forEach((listener) => listener(this.status));
  }
}

function describe(error: unknown) {
  if (error instanceof DOMException && error.name === "AbortError") return "timed out";
  return error instanceof Error ? error.message : String(error);
}
