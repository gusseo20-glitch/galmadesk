import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretStore, type SafeStorageLike } from './secret-store';

let dir: string;
beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'galmadesk-secret-')), 'secrets'); });
afterEach(() => { rmSync(join(dir, '..'), { recursive: true, force: true }); });

/** Fake safeStorage: "encrypts" by prefixing; `prefix` mimics Chromium's v10 (hard-coded key) / v11 (keyring key). */
function fake(over: Partial<SafeStorageLike> & { prefix?: string; available?: boolean; backend?: string; reEncrypt?: boolean } = {}): SafeStorageLike & { calls: string[] } {
  const prefix = over.prefix ?? 'v11';
  const calls: string[] = [];
  return {
    calls,
    isAsyncEncryptionAvailable: async () => over.available ?? true,
    encryptStringAsync: async (s) => { calls.push('encrypt'); return Buffer.from(prefix + Buffer.from(s).toString('hex')); },
    decryptStringAsync: async (b) => {
      calls.push('decrypt');
      const t = b.toString();
      if (!t.startsWith(prefix)) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.');
      return { result: Buffer.from(t.slice(prefix.length), 'hex').toString(), shouldReEncrypt: over.reEncrypt ?? false };
    },
    getSelectedStorageBackend: () => over.backend ?? 'gnome_libsecret',
    ...over,
  };
}
const envelope = (name: string): any => JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));

describe('SecretStore', () => {
  it('without safeStorage: 0600 file in a 0700 directory, round trip', async () => {
    const store = new SecretStore({ dir, platform: 'linux' });
    expect(await store.get('device-identity')).toBeUndefined();
    expect(await store.set('device-identity', 's3cret')).toBe('file-0600');
    expect(await store.get('device-identity')).toBe('s3cret');
    expect(statSync(join(dir, 'device-identity.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(envelope('device-identity').protection).toBe('file-0600');
  });

  it('linux basic_text backend is treated as unprotected even though the async API says "available"', async () => {
    const safe = fake({ backend: 'basic_text', prefix: 'v10' });
    const store = new SecretStore({ dir, safeStorage: safe, platform: 'linux' });
    expect(await store.status()).toMatchObject({ protection: 'file-0600', backend: 'basic_text' });
    await store.set('x', 'v');
    expect(safe.calls).toEqual([]); // never even used
  });

  it('linux: backend says gnome_libsecret but the ciphertext is v10 (no keyring reachable) -> unprotected', async () => {
    const store = new SecretStore({ dir, safeStorage: fake({ backend: 'gnome_libsecret', prefix: 'v10' }), platform: 'linux' });
    const st = await store.status();
    expect(st.protection).toBe('file-0600');
    expect(st.reason).toMatch(/v10/);
  });

  it('linux with a real keyring (v11 ciphertext), windows and macOS use safeStorage', async () => {
    for (const [platform, backend] of [['linux', 'gnome_libsecret'], ['win32', 'dpapi'], ['darwin', 'keychain']] as const) {
      const d = join(dir, platform);
      const store = new SecretStore({ dir: d, safeStorage: fake(), platform });
      expect(await store.status()).toMatchObject({ protection: 'safeStorage', backend });
      expect(await store.set('k', 'value')).toBe('safeStorage');
      const env = JSON.parse(readFileSync(join(d, 'k.json'), 'utf8'));
      expect(env.protection).toBe('safeStorage');
      expect(Buffer.from(env.data, 'base64').toString()).not.toContain('value');
      expect(await store.get('k')).toBe('value');
    }
  });

  it('encryption unavailable or throwing -> file fallback', async () => {
    expect(await new SecretStore({ dir, safeStorage: fake({ available: false }), platform: 'win32' }).status()).toMatchObject({ protection: 'file-0600' });
    const boom = fake({ isAsyncEncryptionAvailable: async () => { throw new Error('no dbus'); } });
    expect(await new SecretStore({ dir, safeStorage: boom, platform: 'linux' }).status()).toMatchObject({ protection: 'file-0600', reason: 'safeStorage failed: no dbus' });
  });

  it('shouldReEncrypt triggers a rewrite; a plaintext secret is upgraded when a real backend appears', async () => {
    const safe = fake({ reEncrypt: true });
    const store = new SecretStore({ dir, safeStorage: safe, platform: 'win32' });
    await store.set('k', 'value');
    safe.calls.length = 0;
    expect(await store.get('k')).toBe('value');
    expect(safe.calls).toEqual(['decrypt', 'encrypt']);

    const plain = new SecretStore({ dir, platform: 'linux' });
    await plain.set('p', 'value2');
    const upgraded = new SecretStore({ dir, safeStorage: fake(), platform: 'linux' });
    expect(await upgraded.get('p')).toBe('value2');
    expect(envelope('p').protection).toBe('safeStorage');
  });

  it('a secret that can no longer be decrypted THROWS (callers must not silently mint a new identity)', async () => {
    const store = new SecretStore({ dir, safeStorage: fake({ prefix: 'v11' }), platform: 'linux' });
    await store.set('device-identity', 'seed');
    const keyringGone = new SecretStore({ dir, safeStorage: fake({ prefix: 'XYZ' }), platform: 'linux' });
    await expect(keyringGone.get('device-identity')).rejects.toThrow(/decrypting/);
    await expect(new SecretStore({ dir, platform: 'linux' }).get('device-identity')).rejects.toThrow(/not available/);
  });

  it('tightens permissions of a secret file that became group/world readable; rejects odd names', async () => {
    const logs: string[] = [];
    const store = new SecretStore({ dir, platform: 'linux', log: (m) => logs.push(m) });
    await store.set('k', 'v');
    chmodSync(join(dir, 'k.json'), 0o644);
    expect(await store.get('k')).toBe('v');
    expect(statSync(join(dir, 'k.json')).mode & 0o777).toBe(0o600);
    expect(logs.join()).toMatch(/tightening/);
    await expect(store.set('../evil', 'v')).rejects.toThrow(/invalid secret name/);
  });
});
