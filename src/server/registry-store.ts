// Persistent registry: 9-digit device id <-> Ed25519 public key.
// Two interchangeable implementations behind one interface:
//   - JsonFileRegistry   : in-memory maps + atomic JSON snapshots (no dependencies, any Node)
//   - SqliteRegistry     : node:sqlite (built into Node >= 22.13 without a flag; experimental in 22.x)
import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ensurePrivateDir, writeFileAtomic } from '@core/atomic-file';
import { isDeviceId, randomDeviceId } from '@core/identity';
import { fromB64u } from '@core/encoding';

export interface DeviceRecord {
  /** 9 digits */
  id: string;
  /** base64url raw Ed25519 public key (43 chars) */
  publicKey: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface RegistryStore {
  getById(id: string): DeviceRecord | undefined;
  getByPublicKey(publicKey: string): DeviceRecord | undefined;
  /** Idempotent: a known key gets its existing id back; a new key gets a fresh random id. */
  register(publicKey: string, now?: number): { record: DeviceRecord; created: boolean };
  /** Update lastSeenAt (cheap; persisted lazily). */
  touch(id: string, now?: number): void;
  count(): number;
  /** Resolves when everything accepted so far is durable on disk. */
  flush(): Promise<void>;
  close(): Promise<void>;
}

function assertPublicKey(publicKey: string): void {
  fromB64u(publicKey, 32); // throws on anything that is not a canonical 32-byte base64url value
}

const MAX_ID_TRIES = 50;

// ---------------------------------------------------------------------------------------------
// JSON file
// ---------------------------------------------------------------------------------------------

interface JsonSnapshot {
  v: 1;
  savedAt: number;
  devices: [id: string, publicKey: string, createdAt: number, lastSeenAt: number][];
}

export interface JsonFileRegistryOptions {
  path: string;
  /** coalescing delay for snapshots (default 100 ms): many registrations -> one write + fsync */
  debounceMs?: number;
  fsync?: boolean;
  randomId?: () => string;
}

export class JsonFileRegistry implements RegistryStore {
  private readonly byId = new Map<string, DeviceRecord>();
  private readonly byKey = new Map<string, DeviceRecord>();
  private readonly path: string;
  private readonly debounceMs: number;
  private readonly fsync: boolean;
  private readonly randomId: () => string;
  private dirty = false;
  private generation = 0; // bumped by every durable-relevant change
  private writtenGeneration = 0;
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> | undefined;
  private waiters: { generation: number; resolve: () => void; reject: (e: unknown) => void }[] = [];
  private closed = false;
  writes = 0;

  constructor(opts: JsonFileRegistryOptions) {
    this.path = opts.path;
    this.debounceMs = opts.debounceMs ?? 100;
    this.fsync = opts.fsync ?? true;
    this.randomId = opts.randomId ?? randomDeviceId;
    ensurePrivateDir(dirname(this.path));
    this.cleanTempFiles();
    this.load();
  }

  private cleanTempFiles(): void {
    const dir = dirname(this.path);
    const prefix = basename(this.path) + '.';
    for (const f of readdirSync(dir)) {
      if (f.startsWith(prefix) && f.endsWith('.tmp')) {
        try { unlinkSync(join(dir, f)); } catch { /* ignore */ }
      }
    }
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    // A corrupt registry must stop the server: starting empty would hand existing ids to new keys.
    const snap = JSON.parse(readFileSync(this.path, 'utf8')) as JsonSnapshot;
    if (snap.v !== 1 || !Array.isArray(snap.devices)) throw new Error(`registry ${this.path}: unsupported format`);
    for (const [id, publicKey, createdAt, lastSeenAt] of snap.devices) {
      if (!isDeviceId(id)) throw new Error(`registry ${this.path}: bad id`);
      assertPublicKey(publicKey);
      if (this.byId.has(id) || this.byKey.has(publicKey)) throw new Error(`registry ${this.path}: duplicate entry`);
      const rec: DeviceRecord = { id, publicKey, createdAt, lastSeenAt };
      this.byId.set(id, rec);
      this.byKey.set(publicKey, rec);
    }
  }

  getById(id: string): DeviceRecord | undefined { return this.byId.get(id); }
  getByPublicKey(publicKey: string): DeviceRecord | undefined { return this.byKey.get(publicKey); }
  count(): number { return this.byId.size; }

  register(publicKey: string, now: number = Date.now()): { record: DeviceRecord; created: boolean } {
    if (this.closed) throw new Error('registry closed');
    assertPublicKey(publicKey);
    const existing = this.byKey.get(publicKey);
    if (existing) {
      existing.lastSeenAt = now;
      this.dirty = true;
      return { record: existing, created: false };
    }
    for (let i = 0; i < MAX_ID_TRIES; i++) {
      const id = this.randomId();
      if (this.byId.has(id)) continue;
      const record: DeviceRecord = { id, publicKey, createdAt: now, lastSeenAt: now };
      this.byId.set(id, record);
      this.byKey.set(publicKey, record);
      this.generation++;
      this.schedule();
      return { record, created: true };
    }
    throw new Error('could not allocate a device id');
  }

  touch(id: string, now: number = Date.now()): void {
    const rec = this.byId.get(id);
    if (rec) { rec.lastSeenAt = now; this.dirty = true; }
  }

  private schedule(): void {
    if (this.timer || this.writing) return;
    // Not unref()ed on purpose: a pending snapshot must keep the process alive until it is written.
    this.timer = setTimeout(() => { this.timer = undefined; void this.writeNow(); }, this.debounceMs);
  }

  private writeNow(): Promise<void> {
    if (this.writing) return this.writing;
    const generation = this.generation;
    const snap: JsonSnapshot = { v: 1, savedAt: Date.now(), devices: [] };
    for (const r of this.byId.values()) snap.devices.push([r.id, r.publicKey, r.createdAt, r.lastSeenAt]);
    this.dirty = false;
    this.writing = writeFileAtomic(this.path, JSON.stringify(snap), { mode: 0o600, fsync: this.fsync })
      .then(() => {
        this.writes++;
        this.writtenGeneration = generation;
        const done = this.waiters.filter((w) => w.generation <= generation);
        this.waiters = this.waiters.filter((w) => w.generation > generation);
        for (const w of done) w.resolve();
      })
      .catch((err: unknown) => {
        const failed = this.waiters;
        this.waiters = [];
        for (const w of failed) w.reject(err);
      })
      .finally(() => {
        this.writing = undefined;
        if (this.generation > this.writtenGeneration && !this.closed) {
          // Somebody is waiting for durability (flush() arrived while this write was in flight):
          // start the follow-up write now -- everything registered meanwhile rides along (group commit).
          if (this.waiters.length > 0) void this.writeNow();
          else this.schedule();
        }
      });
    return this.writing;
  }

  /** Durable once resolved (group commit: concurrent callers share one write + fsync). */
  flush(): Promise<void> {
    if (this.generation <= this.writtenGeneration) return Promise.resolve();
    const generation = this.generation;
    const p = new Promise<void>((resolve, reject) => { this.waiters.push({ generation, resolve, reject }); });
    if (!this.writing) {
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      void this.writeNow();
    }
    return p;
  }

  async close(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.writing) await this.writing.catch(() => {});
    if (this.generation > this.writtenGeneration || this.dirty) await this.writeNow();
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------------------------
// node:sqlite
// ---------------------------------------------------------------------------------------------

type SqliteModule = typeof import('node:sqlite');
type DatabaseSync = InstanceType<SqliteModule['DatabaseSync']>;
type StatementSync = ReturnType<DatabaseSync['prepare']>;

export interface SqliteRegistryOptions {
  /** file path, or ':memory:' */
  path: string;
  /** 'FULL' = every registration is durable when register() returns (default); 'NORMAL' = faster, may lose the last commits on power loss */
  synchronous?: 'FULL' | 'NORMAL';
  randomId?: () => string;
}

export class SqliteRegistry implements RegistryStore {
  private readonly db: DatabaseSync;
  private readonly sGetById: StatementSync;
  private readonly sGetByKey: StatementSync;
  private readonly sInsert: StatementSync;
  private readonly sTouch: StatementSync;
  private readonly sCount: StatementSync;
  private readonly randomId: () => string;

  /** Use SqliteRegistry.open(): node:sqlite is loaded lazily so that merely importing this file never triggers the ExperimentalWarning. */
  private constructor(sqlite: SqliteModule, opts: SqliteRegistryOptions) {
    this.randomId = opts.randomId ?? randomDeviceId;
    if (opts.path !== ':memory:') ensurePrivateDir(dirname(opts.path));
    this.db = new sqlite.DatabaseSync(opts.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = ${opts.synchronous === 'NORMAL' ? 'NORMAL' : 'FULL'};
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS devices (
        id           INTEGER PRIMARY KEY,
        public_key   TEXT    NOT NULL UNIQUE,
        created_at   INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      ) STRICT;
      PRAGMA user_version = 1;
    `);
    this.sGetById = this.db.prepare('SELECT id, public_key, created_at, last_seen_at FROM devices WHERE id = ?');
    this.sGetByKey = this.db.prepare('SELECT id, public_key, created_at, last_seen_at FROM devices WHERE public_key = ?');
    this.sInsert = this.db.prepare('INSERT INTO devices (id, public_key, created_at, last_seen_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING');
    this.sTouch = this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?');
    this.sCount = this.db.prepare('SELECT count(*) AS n FROM devices');
  }

  static async open(opts: SqliteRegistryOptions): Promise<SqliteRegistry> {
    const sqlite = await import('node:sqlite');
    return new SqliteRegistry(sqlite, opts);
  }

  private static row(r: unknown): DeviceRecord | undefined {
    if (!r) return undefined;
    const x = r as { id: number; public_key: string; created_at: number; last_seen_at: number };
    return { id: String(x.id), publicKey: x.public_key, createdAt: x.created_at, lastSeenAt: x.last_seen_at };
  }

  getById(id: string): DeviceRecord | undefined {
    return isDeviceId(id) ? SqliteRegistry.row(this.sGetById.get(Number(id))) : undefined;
  }

  getByPublicKey(publicKey: string): DeviceRecord | undefined {
    return SqliteRegistry.row(this.sGetByKey.get(publicKey));
  }

  register(publicKey: string, now: number = Date.now()): { record: DeviceRecord; created: boolean } {
    assertPublicKey(publicKey);
    const existing = this.getByPublicKey(publicKey);
    if (existing) return { record: existing, created: false };
    for (let i = 0; i < MAX_ID_TRIES; i++) {
      const id = this.randomId();
      const res = this.sInsert.run(Number(id), publicKey, now, now);
      if (Number(res.changes) === 1) return { record: { id, publicKey, createdAt: now, lastSeenAt: now }, created: true };
      // conflict: either the id is taken (retry) or the key was inserted concurrently by another process
      const raced = this.getByPublicKey(publicKey);
      if (raced) return { record: raced, created: false };
    }
    throw new Error('could not allocate a device id');
  }

  touch(id: string, now: number = Date.now()): void {
    if (isDeviceId(id)) this.sTouch.run(now, Number(id));
  }

  count(): number {
    return Number((this.sCount.get() as { n: number }).n);
  }

  flush(): Promise<void> {
    return Promise.resolve(); // every statement is its own committed transaction
  }

  close(): Promise<void> {
    this.db.close();
    return Promise.resolve();
  }
}
