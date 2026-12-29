import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { JsonFileRegistry, SqliteRegistry, type RegistryStore } from './registry-store';
import { b64u } from '@core/encoding';

const key = (): string => b64u(randomBytes(32));
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'galmadesk-registry-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const kinds: [string, (opts?: { randomId?: () => string }) => Promise<RegistryStore>][] = [
  ['JsonFileRegistry', async (o) => new JsonFileRegistry({ path: join(dir, 'registry.json'), debounceMs: 5, ...o })],
  ['SqliteRegistry', async (o) => SqliteRegistry.open({ path: join(dir, 'registry.sqlite'), ...o })],
];

describe.each(kinds)('%s', (_name, open) => {
  it('assigns 9-digit ids, is idempotent per key, and survives a restart', async () => {
    let store = await open();
    const k1 = key();
    const k2 = key();
    const a = store.register(k1, 1000);
    expect(a.created).toBe(true);
    expect(a.record.id).toMatch(/^[1-9]\d{8}$/);
    expect(store.register(k1, 2000)).toMatchObject({ created: false, record: { id: a.record.id } });
    const b = store.register(k2, 3000);
    expect(b.record.id).not.toBe(a.record.id);
    expect(store.getById(a.record.id)?.publicKey).toBe(k1);
    expect(store.getByPublicKey(k2)?.id).toBe(b.record.id);
    expect(store.getById('100000000')).toBeUndefined();
    expect(store.getById('not-an-id')).toBeUndefined();
    expect(store.count()).toBe(2);
    await store.flush();
    await store.close();

    store = await open();
    expect(store.count()).toBe(2);
    expect(store.getById(a.record.id)).toMatchObject({ publicKey: k1, createdAt: 1000 });
    expect(store.register(k2).record.id).toBe(b.record.id);
    await store.close();
  });

  it('retries when the random id is already taken and never hands an id to a second key', async () => {
    const ids = ['111111111', '111111111', '111111111', '222222222'];
    const store = await open({ randomId: () => ids.shift() ?? '333333333' });
    const a = store.register(key());
    const b = store.register(key());
    expect(a.record.id).toBe('111111111');
    expect(b.record.id).toBe('222222222');
    await store.close();
  });

  it('rejects malformed public keys', async () => {
    const store = await open();
    for (const bad of ['', 'AAAA', b64u(randomBytes(31)), b64u(randomBytes(32)) + '=', key().replace(/.$/, '+')]) {
      expect(() => store.register(bad)).toThrow();
    }
    expect(store.count()).toBe(0);
    await store.close();
  });

  it('touch updates lastSeenAt', async () => {
    let store = await open();
    const { record } = store.register(key(), 1000);
    store.touch(record.id, 5000);
    expect(store.getById(record.id)?.lastSeenAt).toBe(5000);
    await store.close();
    store = await open();
    expect(store.getById(record.id)?.lastSeenAt).toBe(5000);
    await store.close();
  });
});

describe('JsonFileRegistry specifics', () => {
  it('flush() is a group commit: 500 registrations -> very few file writes, file is 0600', async () => {
    const path = join(dir, 'registry.json');
    const store = new JsonFileRegistry({ path, debounceMs: 20 });
    const flushes: Promise<void>[] = [];
    for (let i = 0; i < 500; i++) { store.register(key()); flushes.push(store.flush()); }
    await Promise.all(flushes);
    expect(store.writes).toBeLessThanOrEqual(3);
    expect(JSON.parse(readFileSync(path, 'utf8')).devices).toHaveLength(500);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    await store.close();
  });

  it('regression: flush() right after a completed flush() does not wait for the debounce timer', async () => {
    // Found by bench/registry-bench.ts: the follow-up write used to be left to an unref()ed debounce timer.
    const store = new JsonFileRegistry({ path: join(dir, 'registry.json'), debounceMs: 60_000 });
    for (let i = 0; i < 5; i++) {
      store.register(key());
      const t0 = performance.now();
      await store.flush();
      expect(performance.now() - t0).toBeLessThan(2000);
    }
    expect(store.writes).toBe(5);
    await store.close();
  });

  it('a crash mid-write leaves the previous snapshot intact; stale temp files are removed on start', async () => {
    const path = join(dir, 'registry.json');
    const store = new JsonFileRegistry({ path, debounceMs: 1 });
    const { record } = store.register(key());
    await store.flush();
    await store.close();
    // simulate a crash that left a half-written temp file behind
    writeFileSync(`${path}.12345.deadbeef0000.tmp`, '{"v":1,"devices":[["1234');
    const again = new JsonFileRegistry({ path });
    expect(again.getById(record.id)).toBeDefined();
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
    await again.close();
  });

  it('refuses to start from a corrupt or inconsistent file instead of silently starting empty', () => {
    const path = join(dir, 'registry.json');
    writeFileSync(path, '{"v":1,"devices":[["123456789","AAAA",1,1]]}');
    expect(() => new JsonFileRegistry({ path })).toThrow();
    writeFileSync(path, '{"v":1,"devices":[');
    expect(() => new JsonFileRegistry({ path })).toThrow();
    const k = key();
    writeFileSync(path, JSON.stringify({ v: 1, devices: [['123456789', k, 1, 1], ['223456789', k, 1, 1]] }));
    expect(() => new JsonFileRegistry({ path })).toThrow(/duplicate/);
  });
});
