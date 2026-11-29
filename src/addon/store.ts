import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { ListenRecord } from "./events";

export type SongStatus =
  | "local"
  | "uploading"
  | "queued"
  | "processing"
  | "done"
  | "failed";

export interface SongEntry {
  track_id: string;
  file_hash: string;
  filename: string;
  size_bytes: number;
  added_ms: number;
  status: SongStatus;
  song_id: string | null;
  stage: string | null;
  error: string | null;
  /** Stems + analysis downloaded to this phone. */
  assets_ready: boolean;
  updated_ms: number;
}

interface ListeningDB extends DBSchema {
  outbox: {
    key: string;
    value: ListenRecord & { synced: 0 | 1 };
    indexes: { "by-synced": number; "by-time": number };
  };
  songs: {
    key: string;
    value: SongEntry;
    indexes: { "by-hash": string };
  };
  assets: { key: string; value: Blob | unknown };
  kv: { key: string; value: unknown };
}

export const LISTENING_DB = "audiolab-v3-listening";

export class ListeningStore {
  private db: Promise<IDBPDatabase<ListeningDB>>;
  constructor(name = LISTENING_DB) {
    this.db = openDB<ListeningDB>(name, 1, {
      upgrade(db) {
        const outbox = db.createObjectStore("outbox", { keyPath: "id" });
        outbox.createIndex("by-synced", "synced");
        outbox.createIndex("by-time", "t_wall_ms");
        const songs = db.createObjectStore("songs", { keyPath: "track_id" });
        songs.createIndex("by-hash", "file_hash");
        db.createObjectStore("assets");
        db.createObjectStore("kv");
      },
    });
  }
  async add(record: ListenRecord) {
    const db = await this.db;
    await db.put("outbox", { ...record, synced: 0 });
  }
  async pending(limit = 200) {
    const db = await this.db;
    const out: ListenRecord[] = [];
    let cursor = await db
      .transaction("outbox")
      .store.index("by-synced")
      .openCursor(IDBKeyRange.only(0));
    while (cursor && out.length < limit) {
      const { synced: _synced, ...record } = cursor.value;
      out.push(record);
      cursor = await cursor.continue();
    }
    return out.sort((a, b) => a.t_wall_ms - b.t_wall_ms);
  }
  async countPending() {
    const db = await this.db;
    return db.countFromIndex("outbox", "by-synced", 0);
  }
  async markSynced(ids: readonly string[]) {
    if (!ids.length) return;
    const db = await this.db;
    const tx = db.transaction("outbox", "readwrite");
    for (const id of ids) {
      const value = await tx.store.get(id);
      if (value && value.synced === 0) await tx.store.put({ ...value, synced: 1 });
    }
    await tx.done;
  }
  /** Synced records older than `days` are already on the PC; free phone space. */
  async pruneSynced(days = 30, now = Date.now()) {
    const db = await this.db;
    const tx = db.transaction("outbox", "readwrite");
    let cursor = await tx.store
      .index("by-time")
      .openCursor(IDBKeyRange.upperBound(now - days * 86_400_000));
    let removed = 0;
    while (cursor) {
      if (cursor.value.synced === 1) {
        await cursor.delete();
        removed++;
      }
      cursor = await cursor.continue();
    }
    await tx.done;
    return removed;
  }
  async allRecords() {
    const db = await this.db;
    return db.getAll("outbox");
  }
  async getSong(trackId: string) {
    return (await this.db).get("songs", trackId);
  }
  async putSong(song: SongEntry) {
    await (await this.db).put("songs", song);
  }
  async allSongs() {
    return (await this.db).getAll("songs");
  }
  async deleteSong(trackId: string) {
    await (await this.db).delete("songs", trackId);
  }
  async getAsset<T = unknown>(key: string) {
    return (await (await this.db).get("assets", key)) as T | undefined;
  }
  async putAsset(key: string, value: Blob | unknown) {
    await (await this.db).put("assets", value, key);
  }
  async get<T = unknown>(key: string) {
    return (await (await this.db).get("kv", key)) as T | undefined;
  }
  async set(key: string, value: unknown) {
    await (await this.db).put("kv", value, key);
  }
  async del(key: string) {
    await (await this.db).delete("kv", key);
  }
}
