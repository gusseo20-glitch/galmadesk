/**
 * PeerStore: `peers.json` (ARCHITECTURE.md 6.6). Records, pins and own ids are scoped by the
 * signaling server name; the same nine digits on another server are another device.
 *
 * Saved unattended passwords (viewer side) are one `SecretStore` entry each in `<userData>/passwords/`
 * (OS keyring through async safeStorage, 0600 file otherwise), bound to the pinned key of the host:
 * the entry names the key it was saved for and is dropped when the pin changes or goes away.
 *
 * CONTRACT-CHANGELOG A7: the file carries a MAC (`seal`) over every pin, remembered permission and
 * saved-password mark. A file whose seal is missing or wrong while it holds any of those loses them
 * at start: every device counts as `new` again, nothing remembered is applied.
 */
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { writeFileAtomicSync } from '@core/atomic-file'
import { b64u, ctEqual, fromB64u } from '@core/encoding'
import { SecretStore, type SafeStorageLike } from '@core/secret-store'
import { ALIAS_MAX, PEERS_FILE, PUBLIC_KEY_BYTES, RECENTS_MAX } from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type { PeerTrust } from '@shared/ipc'
import { DeviceIdSchema, PermissionsSchema, PlatformSchema, PublicKeySchema, type DeviceId, type Permissions } from '@shared/protocol'
import type { Sealer } from '../seal'
import type { Logger, PeerRecord, PeerStore } from '../types'

const RecordSchema = z.object({
  id: DeviceIdSchema,
  alias: z.string().max(ALIAS_MAX).nullable(),
  name: z.string().max(256).nullable(),
  platform: PlatformSchema.nullable(),
  favorite: z.boolean(),
  lastOutgoingAt: z.number().nullable(),
  lastIncomingAt: z.number().nullable(),
  pin: z.object({ pub: PublicKeySchema, since: z.number() }).nullable(),
  rememberedPermissions: PermissionsSchema.nullable(),
  /** Viewer side: a password is stored for this host (the secret itself is in `passwords/`). */
  savedPassword: z.boolean().optional()
})
type StoredRecord = z.infer<typeof RecordSchema>

const FileSchema = z.object({
  v: z.literal(1),
  servers: z.record(z.string(), z.object({ ownId: DeviceIdSchema.nullable(), peers: z.array(RecordSchema) })),
  /** A7: MAC over `sealedView(servers)`. */
  seal: z.string().max(128).optional()
})
type StoredFile = z.infer<typeof FileSchema>

export interface PeerStoreOptions {
  userDataDir: string
  log: Logger
  now?: () => number
  /** Delay before a mutation is written; 0 writes synchronously (tests). */
  writeDelayMs?: number
  /** Without a sealer (unit tests of other modules) nothing is sealed or checked. */
  sealer?: Sealer | undefined
  /** Electron's safeStorage, for saved passwords; without it they go to 0600 files. */
  safeStorage?: SafeStorageLike | undefined
}

export interface PeerStoreHandle extends PeerStore {
  /** Writes pending changes now (app exit). */
  flush(): void
  /** A7: pins and remembered permissions on disk did not carry a valid seal and were dropped at start. */
  readonly pinsReset: boolean
}

export const PASSWORDS_DIR = 'passwords'
const SEAL_LABEL = 'peers.trust'

/** What the seal covers: per server, every record that carries trust (sorted, so the bytes are stable). */
function sealedView(servers: StoredFile['servers']): unknown {
  const out: Record<string, unknown[]> = {}
  for (const name of Object.keys(servers).sort()) {
    const rows = (servers[name]?.peers ?? [])
      .filter((peer) => peer.pin !== null || peer.rememberedPermissions !== null || peer.savedPassword === true)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((peer) => [peer.id, peer.pin?.pub ?? null, peer.pin?.since ?? null, peer.rememberedPermissions, peer.savedPassword === true])
    if (rows.length > 0) out[name] = rows
  }
  return out
}

/** File name (without extension) of the saved password of one device on one server. */
function passwordName(server: string, id: DeviceId): string {
  return `p-${createHash('sha256').update(`${server}\n${id}`).digest('hex').slice(0, 40)}`
}

export function createPeerStore(options: PeerStoreOptions): PeerStoreHandle {
  const { log } = options
  const now = options.now ?? Date.now
  const delay = options.writeDelayMs ?? 250
  const file = path.join(options.userDataDir, PEERS_FILE)
  const emitter = createEmitter<{ changed: [] }>()
  const sealer = options.sealer
  const passwordsDir = path.join(options.userDataDir, PASSWORDS_DIR)
  const secrets = new SecretStore({ dir: passwordsDir, safeStorage: options.safeStorage, log: (message) => log.info(message) })
  const dropSecret = (server: string, id: DeviceId): void => {
    try {
      rmSync(path.join(passwordsDir, `${passwordName(server, id)}.json`), { force: true })
    } catch {
      /* nothing to remove */
    }
  }

  let data: StoredFile = { v: 1, servers: {} }
  try {
    const parsed = FileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    if (parsed.success) data = parsed.data
    else log.warn('peers: file does not match the schema, starting empty')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('peers: file unreadable, starting empty')
  }

  // A7: trust data that this app did not seal is not trusted.
  let pinsReset = false
  if (sealer && Object.keys(sealedView(data.servers) as object).length > 0 && !sealer.verify(SEAL_LABEL, sealedView(data.servers), data.seal)) {
    pinsReset = true
    for (const [server, entry] of Object.entries(data.servers)) {
      for (const peer of entry.peers) {
        if (peer.savedPassword) dropSecret(server, peer.id)
        peer.pin = null
        peer.rememberedPermissions = null
        delete peer.savedPassword
      }
    }
    log.warn('peers: the seal of the known devices is missing or does not match; pinned keys, remembered permissions and saved passwords were dropped')
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    if (sealer) data.seal = sealer.mac(SEAL_LABEL, sealedView(data.servers))
    try {
      writeFileAtomicSync(file, JSON.stringify(data), { mode: 0o600 })
    } catch (error) {
      log.error('peers: write failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }
  const mutated = (): void => {
    if (delay <= 0) flush()
    else timer ??= setTimeout(flush, delay)
    emitter.emit('changed')
  }
  if (pinsReset) flush()

  const serverOf = (server: string): StoredFile['servers'][string] => (data.servers[server] ??= { ownId: null, peers: [] })
  const find = (server: string, id: DeviceId): StoredRecord | undefined => data.servers[server]?.peers.find((peer) => peer.id === id)
  const ensure = (server: string, id: DeviceId): StoredRecord => {
    let record = find(server, id)
    if (!record) {
      record = { id, alias: null, name: null, platform: null, favorite: false, lastOutgoingAt: null, lastIncomingAt: null, pin: null, rememberedPermissions: null }
      serverOf(server).peers.push(record)
    }
    return record
  }
  const view = (record: StoredRecord): PeerRecord => ({
    id: record.id,
    alias: record.alias,
    name: record.name,
    platform: record.platform,
    favorite: record.favorite,
    lastOutgoingAt: record.lastOutgoingAt,
    lastIncomingAt: record.lastIncomingAt,
    pin: record.pin ? { ...record.pin } : null,
    rememberedPermissions: record.rememberedPermissions ? { ...record.rememberedPermissions } : null,
    hasSavedPassword: record.savedPassword === true && record.pin !== null
  })
  /** Forgets the saved password of a record. True when there was one. */
  const dropPassword = (server: string, record: StoredRecord): boolean => {
    if (!record.savedPassword) return false
    delete record.savedPassword
    dropSecret(server, record.id)
    return true
  }
  /** Drops the oldest history-only records above RECENTS_MAX (favourites and pinned devices stay). */
  const prune = (server: string): void => {
    const entry = serverOf(server)
    const loose = entry.peers.filter((peer) => !peer.favorite && !peer.pin)
    if (loose.length <= RECENTS_MAX) return
    const last = (peer: StoredRecord): number => Math.max(peer.lastOutgoingAt ?? 0, peer.lastIncomingAt ?? 0)
    const drop = new Set(
      loose
        .sort((a, b) => last(a) - last(b))
        .slice(0, loose.length - RECENTS_MAX)
        .map((peer) => peer.id)
    )
    entry.peers = entry.peers.filter((peer) => !drop.has(peer.id))
  }

  return {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    flush,
    get pinsReset() {
      return pinsReset
    },
    list: (server) => (data.servers[server]?.peers ?? []).map(view),
    get(server, id) {
      const record = find(server, id)
      return record ? view(record) : null
    },
    update(server, id, patch) {
      const record = ensure(server, id)
      if (patch.alias !== undefined) record.alias = patch.alias === null || patch.alias.trim() === '' ? null : patch.alias.trim().slice(0, ALIAS_MAX)
      if (patch.favorite !== undefined) record.favorite = patch.favorite
      mutated()
      return view(record)
    },
    touch(server, id, direction, info) {
      const record = ensure(server, id)
      if (direction === 'outgoing') record.lastOutgoingAt = now()
      else record.lastIncomingAt = now()
      record.name = info.name
      record.platform = info.platform
      prune(server)
      mutated()
    },
    remove(server, id) {
      const entry = data.servers[server]
      const record = find(server, id)
      if (!entry || !record) return
      dropPassword(server, record)
      if (record.pin) Object.assign(record, { alias: null, favorite: false, lastOutgoingAt: null, lastIncomingAt: null, name: null })
      else entry.peers = entry.peers.filter((peer) => peer.id !== id)
      mutated()
    },

    checkPin(server, id, pub): PeerTrust {
      const pin = find(server, id)?.pin
      if (!pin) return 'new'
      let pinned: Uint8Array
      try {
        pinned = fromB64u(pin.pub, PUBLIC_KEY_BYTES)
      } catch {
        return 'key-changed'
      }
      return ctEqual(pinned, pub) ? 'known' : 'key-changed'
    },
    setPin(server, id, pub) {
      const record = ensure(server, id)
      const encoded = b64u(pub)
      if (record.pin?.pub === encoded) return
      // A replaced pin drops what was bound to the old key.
      if (record.pin) {
        record.rememberedPermissions = null
        dropPassword(server, record)
      }
      record.pin = { pub: encoded, since: now() }
      mutated()
    },
    forgetPin(server, id) {
      const record = find(server, id)
      if (!record?.pin) return
      record.pin = null
      record.rememberedPermissions = null
      dropPassword(server, record)
      mutated()
    },
    setRememberedPermissions(server, id, permissions: Permissions | null) {
      const record = ensure(server, id)
      record.rememberedPermissions = permissions ? { ...permissions } : null
      mutated()
    },

    async savePassword(server, id, password) {
      const pin = find(server, id)?.pin
      if (!pin) throw new Error('a password can only be saved for a device with a pinned key')
      await secrets.set(passwordName(server, id), JSON.stringify({ pub: pin.pub, password }))
      // The pin may have changed while the secret was being sealed.
      const record = find(server, id)
      if (!record?.pin || record.pin.pub !== pin.pub) return dropSecret(server, id)
      record.savedPassword = true
      mutated()
    },
    async readPassword(server, id) {
      const record = find(server, id)
      if (!record?.savedPassword || !record.pin) return null
      try {
        const text = await secrets.get(passwordName(server, id))
        const parsed = text === undefined ? null : (JSON.parse(text) as { pub?: unknown; password?: unknown })
        // Bound to the pin: a secret saved for another key is never handed out.
        if (parsed && parsed.pub === record.pin.pub && typeof parsed.password === 'string' && parsed.password !== '') return parsed.password
      } catch (error) {
        log.warn('peers: a saved password cannot be read and is dropped', { error: error instanceof Error ? error.message : String(error) })
      }
      const current = find(server, id)
      if (current && dropPassword(server, current)) mutated()
      return null
    },
    deletePassword(server, id) {
      const record = find(server, id)
      if (record && dropPassword(server, record)) mutated()
    },

    getOwnId: (server) => data.servers[server]?.ownId ?? null,
    setOwnId(server, id) {
      const entry = serverOf(server)
      if (entry.ownId === id) return
      entry.ownId = id
      mutated()
    }
  }
}
