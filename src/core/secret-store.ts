// Storage of small secrets (the device identity seed, the SRP verifier, pinned keys) on the
// desktop. Uses Electron's safeStorage when it gives REAL protection, otherwise a 0600 file.
//
// The Electron dependency is injected (SafeStorageLike) so this module is unit-testable in
// plain Node and never imports 'electron' itself.
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir, writeFileAtomicSync } from './atomic-file';

/** The subset of Electron 45's `safeStorage` that we use (async API; the sync one is deprecated in v45). */
export interface SafeStorageLike {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
  /** Linux only. */
  getSelectedStorageBackend?(): string;
}

export type Protection =
  | 'safeStorage' // DPAPI (Windows), Keychain (macOS), libsecret / kwallet (Linux)
  | 'file-0600'; // plaintext, protected only by file permissions (same user = full access)

interface Envelope {
  v: 1;
  protection: Protection;
  backend?: string;
  /** base64: safeStorage ciphertext, or the UTF-8 secret itself for 'file-0600' */
  data: string;
}

export interface SecretStoreOptions {
  /** e.g. path.join(app.getPath('userData'), 'secrets') */
  dir: string;
  safeStorage?: SafeStorageLike | undefined;
  platform?: NodeJS.Platform;
  log?: (msg: string) => void;
}

export interface SecretStoreStatus {
  protection: Protection;
  backend: string;
  reason: string;
}

export class SecretStore {
  private readonly dir: string;
  private readonly safe: SafeStorageLike | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly log: (msg: string) => void;
  private statusPromise: Promise<SecretStoreStatus> | undefined;

  constructor(opts: SecretStoreOptions) {
    this.dir = opts.dir;
    this.safe = opts.safeStorage;
    this.platform = opts.platform ?? process.platform;
    this.log = opts.log ?? (() => {});
  }

  /** Decide once which protection new secrets get. Call after app 'ready'. */
  status(): Promise<SecretStoreStatus> {
    this.statusPromise ??= this.detect();
    return this.statusPromise;
  }

  private async detect(): Promise<SecretStoreStatus> {
    const safe = this.safe;
    if (!safe) return { protection: 'file-0600', backend: 'none', reason: 'safeStorage not provided' };
    let backend = this.platform === 'win32' ? 'dpapi' : this.platform === 'darwin' ? 'keychain' : 'unknown';
    try {
      const available = await safe.isAsyncEncryptionAvailable();
      if (this.platform === 'linux' && safe.getSelectedStorageBackend) backend = safe.getSelectedStorageBackend();
      if (!available) return { protection: 'file-0600', backend, reason: 'safeStorage reports encryption unavailable' };
      if (this.platform === 'linux') {
        // 'basic_text' means Chromium's os_crypt uses a key derived from a HARD-CODED password:
        // obfuscation, not protection. Be honest and treat it as plaintext (the 0600 file is
        // exactly as strong and has no failure modes).
        if (backend === 'basic_text' || backend === 'unknown') {
          return { protection: 'file-0600', backend, reason: `linux backend '${backend}' gives no real protection` };
        }
        // The backend NAME is not enough: verified on Electron 45.8.2 that with
        // --password-store=gnome-libsecret (or XDG_CURRENT_DESKTOP=GNOME) and no reachable secret
        // service, isAsyncEncryptionAvailable() is true, the backend reads 'gnome_libsecret', and
        // the ciphertext is still 'v10' = the hard-coded key. So probe the ciphertext itself.
        const probe = await safe.encryptStringAsync('galmadesk-probe');
        const prefix = probe.subarray(0, 3).toString('latin1');
        if (prefix === 'v10') {
          return { protection: 'file-0600', backend, reason: `backend '${backend}' selected but ciphertext is v10 (hard-coded key): no keyring reachable` };
        }
      }
      return { protection: 'safeStorage', backend, reason: 'ok' };
    } catch (err) {
      return { protection: 'file-0600', backend, reason: `safeStorage failed: ${(err as Error).message}` };
    }
  }

  private file(name: string): string {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new Error('invalid secret name');
    return join(this.dir, `${name}.json`);
  }

  has(name: string): boolean {
    return existsSync(this.file(name));
  }

  async set(name: string, secret: string): Promise<Protection> {
    ensurePrivateDir(this.dir);
    const st = await this.status();
    let env: Envelope;
    if (st.protection === 'safeStorage' && this.safe) {
      const enc = await this.safe.encryptStringAsync(secret);
      env = { v: 1, protection: 'safeStorage', backend: st.backend, data: enc.toString('base64') };
    } else {
      env = { v: 1, protection: 'file-0600', backend: st.backend, data: Buffer.from(secret, 'utf8').toString('base64') };
    }
    writeFileAtomicSync(this.file(name), JSON.stringify(env), { mode: 0o600 });
    return env.protection;
  }

  /** Returns undefined when the secret does not exist. Throws when it exists but cannot be decrypted. */
  /**
   * `strict`: refuse a plain-file envelope while the OS keyring works. For secrets that guard
   * against someone who can write this directory (they could otherwise plant a key they know).
   */
  async get(name: string, options: { strict?: boolean } = {}): Promise<string | undefined> {
    const path = this.file(name);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    if (this.platform !== 'win32') {
      const mode = statSync(path).mode & 0o777;
      if (mode & 0o077) {
        this.log(`secret file ${path} had mode ${mode.toString(8)}, tightening to 600`);
        chmodSync(path, 0o600);
      }
    }
    const env = JSON.parse(raw) as Envelope;
    if (env.v !== 1) throw new Error('unsupported secret file version');
    if (env.protection === 'file-0600') {
      if (options.strict && (await this.status()).protection === 'safeStorage') {
        throw new Error('secret is stored unprotected although the OS keyring is available');
      }
      const secret = Buffer.from(env.data, 'base64').toString('utf8');
      // Opportunistic upgrade when a real backend became available (e.g. user installed a keyring).
      const st = await this.status();
      if (st.protection === 'safeStorage') await this.set(name, secret);
      return secret;
    }
    if (!this.safe) throw new Error('secret is protected by safeStorage, which is not available in this process');
    const { result, shouldReEncrypt } = await this.safe.decryptStringAsync(Buffer.from(env.data, 'base64'));
    if (shouldReEncrypt) await this.set(name, result); // key rotated / better key available (documented in electron.d.ts)
    return result;
  }
}
