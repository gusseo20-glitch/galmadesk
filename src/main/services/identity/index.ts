/**
 * IdentityService: the device's Ed25519 key pair, stored as `identity.json` in the userData
 * directory, sealed by `SecretStore` (OS keyring through async safeStorage, 0600 file otherwise).
 *
 * The key is generated only when the file does not exist. A file that exists but cannot be read
 * or decrypted is NEVER replaced: the service reports `error: 'unreadable'` and its accessors throw.
 */
import type { KeyObject } from 'node:crypto'
import { b64u } from '@core/encoding'
import { deserializeIdentity, fingerprint, generateIdentity, serializeIdentity, sign, type DeviceIdentity, type SerializedIdentity } from '@core/identity'
import { SecretStore, type SafeStorageLike } from '@core/secret-store'
import { IDENTITY_FILE } from '@shared/constants'
import type { IdentityService, Logger } from '../types'

export interface IdentityOptions {
  userDataDir: string
  safeStorage?: SafeStorageLike | undefined
  log: Logger
}

const SECRET_NAME = IDENTITY_FILE.replace(/\.json$/, '')

export async function loadIdentity(options: IdentityOptions): Promise<IdentityService> {
  const { log } = options
  const store = new SecretStore({ dir: options.userDataDir, safeStorage: options.safeStorage, log: (message) => log.info(message) })
  let identity: DeviceIdentity | null = null
  let error: 'unreadable' | null = null

  if (store.has(SECRET_NAME)) {
    try {
      const text = await store.get(SECRET_NAME)
      if (text === undefined) throw new Error('identity file vanished')
      identity = deserializeIdentity(JSON.parse(text) as SerializedIdentity)
    } catch (cause) {
      error = 'unreadable'
      log.error('identity: file exists but cannot be read; the key is not regenerated', { error: cause instanceof Error ? cause.message : String(cause) })
    }
  } else {
    identity = generateIdentity()
    const protection = await store.set(SECRET_NAME, JSON.stringify(serializeIdentity(identity)))
    log.info('identity: new key generated', { protection })
  }

  const need = (): DeviceIdentity => {
    if (!identity) throw new Error('identity unavailable')
    return identity
  }
  const publicKeyB64 = identity ? b64u(identity.publicKey) : ''
  const print = identity ? fingerprint(identity.publicKey) : ''

  return {
    error,
    get publicKey(): Uint8Array {
      return need().publicKey
    },
    get publicKeyB64(): string {
      need()
      return publicKeyB64
    },
    get privateKey(): KeyObject {
      return need().privateKey
    },
    get fingerprint(): string {
      need()
      return print
    },
    sign: (message) => sign(need().privateKey, message)
  }
}
