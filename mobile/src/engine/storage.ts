/**
 * What the mobile viewer keeps between runs, behind one small interface:
 *   identity   the Ed25519 key pair; the private half is a NON-extractable CryptoKey object
 *   settings   signaling server URL, touch mode, the ids servers assigned to this device
 *   peers      devices this phone connected to: pinned key (trust on first use), last name, last time
 *
 * The real store is IndexedDB (a CryptoKey can be stored there as an object, without ever being
 * readable as bytes). Nothing secret goes to localStorage, and no password is ever stored.
 */
import type { DeviceId, Platform } from '@shared/protocol'

export interface StoredIdentity {
  /** Raw 32-byte public key. */
  publicKey: Uint8Array
  /** Non-extractable signing key. */
  privateKey: CryptoKey
}

export type TouchMode = 'direct' | 'trackpad'

export interface Settings {
  /** Canonical ws:// or wss:// URL; '' = not configured. */
  serverUrl: string
  touchMode: TouchMode
  /** Server name -> the id that server gave this device (shown while reconnecting). */
  ownIds: Record<string, DeviceId>
}

/** Server address built into this bundle (VITE_GALMADESK_DEFAULT_SERVER at build time), or ''. */
export const BUILD_DEFAULT_SERVER: string =
  ((import.meta as { env?: Record<string, string | undefined> }).env?.VITE_GALMADESK_DEFAULT_SERVER ?? '').trim()

export const DEFAULT_SETTINGS: Settings = { serverUrl: BUILD_DEFAULT_SERVER, touchMode: 'direct', ownIds: {} }

export interface PeerRecord {
  /** `host[:port]` of the signaling server: ids and pins only mean something per server. */
  server: string
  id: DeviceId
  /** Self-reported by the device: untrusted, shown in quotes. */
  name: string | null
  platform: Platform | null
  /** Pinned identity key (base64url) and when it was pinned. */
  pin: { pub: string; since: number } | null
  lastConnectedAt: number | null
}

export interface Storage {
  loadIdentity(): Promise<StoredIdentity | null>
  saveIdentity(identity: StoredIdentity): Promise<void>
  loadSettings(): Promise<Settings>
  saveSettings(settings: Settings): Promise<void>
  loadPeers(): Promise<PeerRecord[]>
  savePeers(peers: PeerRecord[]): Promise<void>
}

/** In memory: unit tests, and the fallback that keeps the app usable when IndexedDB is refused. */
export function createMemoryStorage(initial: { identity?: StoredIdentity; settings?: Partial<Settings>; peers?: PeerRecord[] } = {}): Storage {
  let identity: StoredIdentity | null = initial.identity ?? null
  let settings: Settings = { ...DEFAULT_SETTINGS, ...initial.settings }
  let peers: PeerRecord[] = initial.peers ? structuredClone(initial.peers) : []
  return {
    loadIdentity: () => Promise.resolve(identity),
    saveIdentity: (next) => {
      identity = next
      return Promise.resolve()
    },
    loadSettings: () => Promise.resolve(structuredClone(settings)),
    saveSettings: (next) => {
      settings = structuredClone(next)
      return Promise.resolve()
    },
    loadPeers: () => Promise.resolve(structuredClone(peers)),
    savePeers: (next) => {
      peers = structuredClone(next)
      return Promise.resolve()
    }
  }
}

const DB_NAME = 'galmadesk'
const STORE = 'kv'

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB could not be opened'))
    request.onblocked = () => reject(new Error('IndexedDB is blocked'))
  })
}

export function createIndexedDbStorage(): Storage {
  let database: Promise<IDBDatabase> | null = null
  const db = (): Promise<IDBDatabase> => (database ??= openDatabase())
  const read = async <T>(key: string): Promise<T | undefined> => {
    const handle = await db()
    return new Promise<T | undefined>((resolve, reject) => {
      const request = handle.transaction(STORE, 'readonly').objectStore(STORE).get(key)
      request.onsuccess = () => resolve(request.result as T | undefined)
      request.onerror = () => reject(request.error ?? new Error('read failed'))
    })
  }
  const write = async (key: string, value: unknown): Promise<void> => {
    const handle = await db()
    return new Promise<void>((resolve, reject) => {
      const transaction = handle.transaction(STORE, 'readwrite')
      transaction.objectStore(STORE).put(value, key)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('write failed'))
      transaction.onabort = () => reject(transaction.error ?? new Error('write aborted'))
    })
  }
  return {
    async loadIdentity() {
      const stored = await read<StoredIdentity>('identity')
      if (!stored || !(stored.publicKey instanceof Uint8Array) || stored.publicKey.byteLength !== 32 || !(stored.privateKey instanceof CryptoKey)) return null
      return stored
    },
    saveIdentity: (identity) => write('identity', identity),
    async loadSettings() {
      const stored = await read<Partial<Settings>>('settings')
      return {
        serverUrl: typeof stored?.serverUrl === 'string' ? stored.serverUrl : BUILD_DEFAULT_SERVER,
        touchMode: stored?.touchMode === 'trackpad' ? 'trackpad' : 'direct',
        ownIds: stored?.ownIds && typeof stored.ownIds === 'object' ? { ...stored.ownIds } : {}
      }
    },
    saveSettings: (settings) => write('settings', settings),
    async loadPeers() {
      const stored = await read<PeerRecord[]>('peers')
      return Array.isArray(stored) ? stored.filter((peer) => peer && typeof peer.id === 'string' && typeof peer.server === 'string') : []
    },
    savePeers: (peers) => write('peers', peers)
  }
}
