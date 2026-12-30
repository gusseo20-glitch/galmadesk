/**
 * Sealer (CONTRACT-CHANGELOG A7): an HMAC-SHA-256 over data that lives on disk in plain JSON but
 * decides who may connect (the `security` section of config.json; pins, remembered permissions and
 * the saved-password marks of peers.json). The key is a secret of `SecretStore` (OS keyring when
 * one gives real protection, a 0600 file otherwise).
 *
 * What this gives: a file edited or replaced from outside the app is noticed at the next start and
 * the app fails closed. What it does not give: protection against code running as the same OS user
 * where the keyring is not available (the key is then readable too), nor against a controller with
 * the `control` permission, who has the rights of the host's OS user (ARCHITECTURE.md 7.1).
 */
import { createHmac, randomBytes } from 'node:crypto'
import { b64u, ctEqual, encodeFields, fromB64u } from '@core/encoding'
import { SecretStore, type SafeStorageLike } from '@core/secret-store'
import type { Logger } from '../types'

export const SEAL_KEY_NAME = 'seal-key'
const KEY_BYTES = 32
const MAC_BYTES = 32

export interface Sealer {
  /** MAC (base64url) of `value` under the purpose `label`. */
  mac(label: string, value: unknown): string
  /** False for a missing, malformed or wrong MAC. */
  verify(label: string, value: unknown, mac: unknown): boolean
  /**
   * The key did not exist (first start, or it was deleted), or existed and could not be read: nothing
   * sealed before this run can verify.
   */
  readonly fresh: boolean
}

/** JSON with object keys in sorted order, so that equal values always give equal bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function createSealer(key: Uint8Array, fresh: boolean): Sealer {
  const mac = (label: string, value: unknown): Buffer => createHmac('sha256', key).update(encodeFields('GalmaDesk/v1/seal', [label, Buffer.from(canonicalJson(value), 'utf8')])).digest()
  return {
    fresh,
    mac: (label, value) => b64u(mac(label, value)),
    verify(label, value, given) {
      if (typeof given !== 'string') return false
      try {
        return ctEqual(fromB64u(given, MAC_BYTES), mac(label, value))
      } catch {
        return false
      }
    }
  }
}

export interface SealerOptions {
  userDataDir: string
  safeStorage?: SafeStorageLike | undefined
  log: Logger
}

/** Reads the sealing key, creating it when it does not exist or cannot be read. */
export async function loadSealer(options: SealerOptions): Promise<Sealer> {
  const { log } = options
  const store = new SecretStore({ dir: options.userDataDir, safeStorage: options.safeStorage, log: (message) => log.info(message) })
  if (store.has(SEAL_KEY_NAME)) {
    try {
      const text = await store.get(SEAL_KEY_NAME, { strict: true })
      if (text !== undefined) return createSealer(fromB64u(text, KEY_BYTES), false)
    } catch (error) {
      log.warn('seal: the key exists but cannot be read; a new one is created', { error: error instanceof Error ? error.message : String(error) })
    }
  }
  const key = randomBytes(KEY_BYTES)
  try {
    const protection = await store.set(SEAL_KEY_NAME, b64u(key))
    log.info('seal: new key created', { protection })
  } catch (error) {
    // The key then lives for this run only; the next start fails closed again.
    log.error('seal: the key could not be stored', { error: error instanceof Error ? error.message : String(error) })
  }
  return createSealer(key, true)
}
