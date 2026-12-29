/**
 * All file I/O of transfers and of the remote browser (main process, no Electron).
 *
 * Handles are keyed by (sessionId, transfer id). Rules (PROTOCOL.md 3.6 / 3.7, changelog A4, A5, S2):
 *  - Host sessions need to be connected and to have the `files` permission for everything.
 *  - Viewer sessions: `openRead` only for paths the local user chose (`grantPicked`, `grant`) and
 *    only while connected.
 *  - Reading: regular files only (stat, open O_NONBLOCK, fstat), sequential blocks, incremental SHA-256.
 *  - Writing: sanitised name, `<name>.part` created exclusively inside the downloads folder, never more
 *    than the announced size, incremental SHA-256, size and hash verified before the final name is
 *    given with a no-overwrite link (` (1)`, ` (2)` … when taken). Any failure deletes the `.part`.
 *  - Listing: real path, regular files and directories only (links resolved), unreadable or
 *    unannounceable entries skipped, bounded.
 * No method throws or rejects for an expected failure. File names and paths are never logged.
 */
import { createHash, type Hash } from 'node:crypto'
import { constants as FS } from 'node:fs'
import fs from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import nodePath from 'node:path'
import { FILE_IPC_BLOCK_BYTES, FILE_MAX_BYTES, FILE_MAX_CONCURRENT, FILE_MAX_QUEUED, FS_LIST_MAX_ENTRIES, PART_SUFFIX } from '@shared/constants'
import type {
  FileCloseReadResult,
  FileCloseWriteResult,
  FileOpenReadResult,
  FileOpenWriteResult,
  FileReadResult,
  FileWriteResult,
  FsListResult,
  PickedFile
} from '@shared/ipc'
import type { FileErrorCode, FileRejectReason, FsEntry, FsErrorCode, Platform, SessionRole } from '@shared/protocol'
import { isListableName, normalizePeerPath, numberedName, parentOfPath, sanitizeFileName } from './names'

export const MAX_READ_HANDLES = 8
export const MAX_GRANTS = 5_000
export const MAX_COMPLETED = 1_000
/** Directory entries looked at per listing, so that a huge directory of unannounceable entries ends too. */
export const LIST_SCAN_LIMIT = FS_LIST_MAX_ENTRIES * 4
/** Free space that must remain after a transfer. */
export const FREE_SPACE_MARGIN_BYTES = 16 * 1024 * 1024
const STAT_CONCURRENCY = 32
const NAME_ATTEMPTS = 10_000

export interface FileSessionInfo {
  role: SessionRole
  connected: boolean
  /** The `files` permission (host role: authoritative). */
  files: boolean
}

export interface FileStoreOptions {
  platform: Platform
  /** `<Downloads>/GalmaDesk`, created on first use. */
  downloadsDir: string
  homedir(): string
  /** null when the session does not exist (any more). */
  session(sessionId: string): FileSessionInfo | null
  /** A received file got its final name. */
  onReceived?(sessionId: string, name: string): void
  onError?(error: unknown, where: string): void
  /** Free bytes of the volume that holds `dir`; null when unknown. Default: `fs.statfs`. */
  freeBytes?(dir: string): Promise<number | null>
  /** Windows: the existing drive roots (`C:\` …). Default: probes C: to Z:. */
  listDrives?(): Promise<string[]>
}

interface ReadHandle {
  kind: 'read'
  fh: FileHandle
  size: number
  pos: number
  hash: Hash
  busy: Promise<unknown>
  closed: boolean
}

interface WriteHandle {
  kind: 'write'
  /** null while the `.part` file is being created. */
  fh: FileHandle | null
  partPath: string
  name: string
  /** Suffix number the `.part` was created with. */
  n: number
  size: number
  received: number
  hash: Hash
  busy: Promise<unknown>
  aborted: boolean
}

type Handle = ReadHandle | WriteHandle

const code = (error: unknown): string => (typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : '')

function fsError(error: unknown): FsErrorCode {
  switch (code(error)) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'not-found'
    case 'EACCES':
    case 'EPERM':
    case 'ELOOP':
      return 'access-denied'
    case 'EISDIR':
      return 'not-a-file'
    case 'EMFILE':
    case 'ENFILE':
    case 'EBUSY':
      return 'busy'
    default:
      return 'io-error'
  }
}

const isNoSpace = (error: unknown): boolean => code(error) === 'ENOSPC' || code(error) === 'EDQUOT'

async function defaultFreeBytes(dir: string): Promise<number | null> {
  try {
    const stats = await fs.statfs(dir)
    const free = Number(stats.bavail) * Number(stats.bsize)
    return Number.isFinite(free) ? free : null
  } catch {
    return null
  }
}

/** [never executed on Windows] */
async function defaultListDrives(): Promise<string[]> {
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  const found = await Promise.all(
    letters.map(async (letter) => {
      try {
        await fs.access(`${letter}:\\`)
        return `${letter}:\\`
      } catch {
        return null
      }
    })
  )
  return found.filter((root): root is string => root !== null)
}

export class FileStore {
  private readonly options: FileStoreOptions
  private readonly handles = new Map<string, Map<number, Handle>>()
  private readonly grants = new Map<string, Set<string>>()
  private readonly completed = new Map<string, Map<number, string>>()

  constructor(options: FileStoreOptions) {
    this.options = options
  }

  private get path(): nodePath.PlatformPath {
    return this.options.platform === 'win32' ? nodePath.win32 : nodePath.posix
  }

  private of(sessionId: string): Map<number, Handle> {
    let map = this.handles.get(sessionId)
    if (!map) {
      map = new Map()
      this.handles.set(sessionId, map)
    }
    return map
  }

  private count(sessionId: string, kind: Handle['kind']): number {
    let n = 0
    for (const handle of this.handles.get(sessionId)?.values() ?? []) if (handle.kind === kind) n++
    return n
  }

  /** Open handles of a session (tests, diagnostics). */
  openHandles(sessionId: string): number {
    return this.handles.get(sessionId)?.size ?? 0
  }

  /** Why the session may not use files right now, or null. */
  private refusal(sessionId: string): 'gone' | 'not-connected' | 'no-permission' | null {
    const session = this.options.session(sessionId)
    if (!session) return 'gone'
    if (!session.connected) return 'not-connected'
    if (session.role === 'host' && !session.files) return 'no-permission'
    return null
  }

  // ───────────────────────────── grants (A5) ─────────────────────────────

  private grantSet(sessionId: string): Set<string> {
    let set = this.grants.get(sessionId)
    if (!set) {
      set = new Set()
      this.grants.set(sessionId, set)
    }
    return set
  }

  /** Records a local path the user of a viewer session chose (a dropped file). False when refused. */
  async grant(sessionId: string, path: string): Promise<boolean> {
    const session = this.options.session(sessionId)
    if (!session || session.role !== 'viewer') return false
    if (typeof path !== 'string' || path === '' || path.includes('\0') || !nodePath.isAbsolute(path)) return false
    const resolved = nodePath.resolve(path)
    try {
      if (!(await fs.stat(resolved)).isFile()) return false
    } catch {
      return false
    }
    if (this.options.session(sessionId) === null) return false
    const set = this.grantSet(sessionId)
    if (set.size >= MAX_GRANTS && !set.has(resolved)) return false
    set.add(resolved)
    return true
  }

  /** Results of the native dialog: grants every regular file and describes it. */
  async grantPicked(sessionId: string, paths: readonly unknown[]): Promise<PickedFile[]> {
    const picked: PickedFile[] = []
    for (const path of paths.slice(0, FILE_MAX_QUEUED)) {
      if (typeof path !== 'string' || !(await this.grant(sessionId, path))) continue
      const resolved = nodePath.resolve(path)
      try {
        const stats = await fs.stat(resolved)
        picked.push({ path: resolved, name: sanitizeFileName(nodePath.basename(resolved)) ?? 'file', size: stats.size })
      } catch {
        // disappeared meanwhile
      }
    }
    return picked
  }

  isGranted(sessionId: string, path: string): boolean {
    return this.grants.get(sessionId)?.has(nodePath.resolve(path)) ?? false
  }

  // ───────────────────────────── sender side ─────────────────────────────

  async openRead(sessionId: string, id: number, rawPath: string): Promise<FileOpenReadResult> {
    const session = this.options.session(sessionId)
    const refusal = this.refusal(sessionId)
    if (!session || refusal) return { ok: false, error: session?.role === 'viewer' ? 'access-denied' : 'not-permitted' }
    let path: string
    if (session.role === 'viewer') {
      if (typeof rawPath !== 'string' || !nodePath.isAbsolute(rawPath) || !this.isGranted(sessionId, rawPath)) return { ok: false, error: 'access-denied' }
      path = nodePath.resolve(rawPath)
    } else {
      const normalized = normalizePeerPath(this.options.platform, rawPath)
      if (!normalized.ok) return { ok: false, error: 'not-permitted' }
      path = normalized.path
    }
    const handles = this.of(sessionId)
    if (handles.has(id) || this.count(sessionId, 'read') >= MAX_READ_HANDLES) return { ok: false, error: 'busy' }
    let fh: FileHandle | null = null
    try {
      const before = await fs.stat(path)
      if (!before.isFile()) return { ok: false, error: 'not-a-file' }
      fh = await fs.open(path, FS.O_RDONLY | (FS.O_NONBLOCK ?? 0))
      const stats = await fh.stat()
      if (!stats.isFile()) {
        await fh.close().catch(() => undefined)
        return { ok: false, error: 'not-a-file' }
      }
      if (stats.size > FILE_MAX_BYTES) {
        await fh.close().catch(() => undefined)
        return { ok: false, error: 'too-large' }
      }
      // The session may have ended, lost the permission or reused the id while the file was opened.
      if (this.refusal(sessionId) || handles.has(id) || this.count(sessionId, 'read') >= MAX_READ_HANDLES) {
        await fh.close().catch(() => undefined)
        return { ok: false, error: this.refusal(sessionId) ? (session.role === 'viewer' ? 'access-denied' : 'not-permitted') : 'busy' }
      }
      this.of(sessionId).set(id, { kind: 'read', fh, size: stats.size, pos: 0, hash: createHash('sha256'), busy: Promise.resolve(), closed: false })
      return { ok: true, name: sanitizeFileName(this.path.basename(path)) ?? 'file', size: stats.size }
    } catch (error) {
      await fh?.close().catch(() => undefined)
      return { ok: false, error: fsError(error) }
    }
  }

  read(sessionId: string, id: number, offset: number, length: number): Promise<FileReadResult> {
    const handle = this.handles.get(sessionId)?.get(id)
    if (!handle || handle.kind !== 'read' || this.refusal(sessionId)) return Promise.resolve({ ok: false, error: 'io-error' })
    const run = async (): Promise<FileReadResult> => {
      if (handle.closed || offset !== handle.pos) return { ok: false, error: 'io-error' }
      const want = Math.max(0, Math.min(length, FILE_IPC_BLOCK_BYTES, handle.size - handle.pos))
      const buffer = Buffer.allocUnsafe(want)
      let filled = 0
      try {
        while (filled < want) {
          const { bytesRead } = await handle.fh.read(buffer, filled, want - filled, handle.pos + filled)
          if (bytesRead === 0) break
          filled += bytesRead
        }
      } catch (error) {
        this.options.onError?.(error, 'read')
        return { ok: false, error: 'io-error' }
      }
      const data = buffer.subarray(0, filled)
      handle.hash.update(data)
      handle.pos += filled
      return { ok: true, data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
    }
    const result = handle.busy.then(run, run)
    handle.busy = result.catch(() => undefined)
    return result
  }

  async closeRead(sessionId: string, id: number): Promise<FileCloseReadResult> {
    const handles = this.handles.get(sessionId)
    const handle = handles?.get(id)
    if (!handle || handle.kind !== 'read') return { ok: false, error: 'io-error' }
    handles?.delete(id)
    await handle.busy
    handle.closed = true
    await handle.fh.close().catch(() => undefined)
    if (handle.pos !== handle.size) return { ok: false, error: 'size-mismatch' }
    return { ok: true, sha256: handle.hash.digest('base64url') }
  }

  // ───────────────────────────── receiver side ─────────────────────────────

  async openWrite(sessionId: string, id: number, rawName: string, size: number): Promise<FileOpenWriteResult> {
    const refusal = this.refusal(sessionId)
    if (refusal) return { ok: false, reason: 'not-permitted' }
    const handles = this.of(sessionId)
    if (handles.has(id)) return { ok: false, reason: 'io-error' }
    if (this.count(sessionId, 'write') >= FILE_MAX_CONCURRENT) return { ok: false, reason: 'busy' }
    const name = sanitizeFileName(rawName)
    if (name === null) return { ok: false, reason: 'invalid-name' }
    if (!Number.isSafeInteger(size) || size < 0 || size > FILE_MAX_BYTES) return { ok: false, reason: 'too-large' }
    // Reserved synchronously: concurrent offers cannot exceed the limit while the file is created.
    const handle: WriteHandle = { kind: 'write', fh: null, partPath: '', name, n: 0, size, received: 0, hash: createHash('sha256'), busy: Promise.resolve(), aborted: false }
    handles.set(id, handle)
    const fail = (reason: FileRejectReason): FileOpenWriteResult => {
      if (handles.get(id) === handle) handles.delete(id)
      return { ok: false, reason }
    }
    const dir = this.options.downloadsDir
    const create = async (): Promise<FileOpenWriteResult> => {
      try {
        await fs.mkdir(dir, { recursive: true })
        const free = await (this.options.freeBytes ?? defaultFreeBytes)(dir)
        if (free !== null && free < size + FREE_SPACE_MARGIN_BYTES) return fail('no-space')
        for (let n = 0; n < NAME_ATTEMPTS; n++) {
          const candidate = nodePath.join(dir, numberedName(name, n))
          if (await exists(candidate)) continue
          const partPath = candidate + PART_SUFFIX
          let fh: FileHandle
          try {
            fh = await fs.open(partPath, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | (FS.O_NOFOLLOW ?? 0), 0o600)
          } catch (error) {
            if (code(error) === 'EEXIST') continue
            throw error
          }
          handle.fh = fh
          handle.partPath = partPath
          handle.n = n
          if (handle.aborted || handles.get(id) !== handle) {
            await this.discard(handle)
            return { ok: false, reason: 'io-error' }
          }
          return { ok: true }
        }
        return fail('io-error')
      } catch (error) {
        this.options.onError?.(error, 'openWrite')
        return fail(isNoSpace(error) ? 'no-space' : 'io-error')
      }
    }
    const result = create()
    handle.busy = result.catch(() => undefined)
    return result
  }

  write(sessionId: string, id: number, data: Uint8Array): Promise<FileWriteResult> {
    const handle = this.handles.get(sessionId)?.get(id)
    if (!handle || handle.kind !== 'write' || this.refusal(sessionId)) return Promise.resolve({ ok: false, error: 'io-error' })
    const run = async (): Promise<FileWriteResult> => {
      const fh = handle.fh
      if (handle.aborted || !fh) return { ok: false, error: 'io-error' }
      if (handle.received + data.byteLength > handle.size) {
        this.abort(sessionId, id)
        return { ok: false, error: 'size-mismatch' }
      }
      try {
        let written = 0
        while (written < data.byteLength) {
          const { bytesWritten } = await fh.write(data, written, data.byteLength - written, handle.received + written)
          if (bytesWritten <= 0) throw new Error('short write')
          written += bytesWritten
        }
      } catch (error) {
        this.options.onError?.(error, 'write')
        this.abort(sessionId, id)
        return { ok: false, error: isNoSpace(error) ? 'no-space' : 'io-error' }
      }
      handle.hash.update(data)
      handle.received += data.byteLength
      return { ok: true, received: handle.received }
    }
    const result = handle.busy.then(run, run)
    handle.busy = result.catch(() => undefined)
    return result
  }

  closeWrite(sessionId: string, id: number, sha256: string): Promise<FileCloseWriteResult> {
    const handles = this.handles.get(sessionId)
    const handle = handles?.get(id)
    if (!handle || handle.kind !== 'write' || this.refusal(sessionId)) return Promise.resolve({ ok: false, error: 'io-error' })
    const run = async (): Promise<FileCloseWriteResult> => {
      const fh = handle.fh
      if (handle.aborted || !fh || handles?.get(id) !== handle) return { ok: false, error: 'io-error' }
      const failWith = async (error: FileErrorCode): Promise<FileCloseWriteResult> => {
        handles.delete(id)
        handle.aborted = true
        await this.discard(handle)
        return { ok: false, error }
      }
      if (handle.received !== handle.size) return failWith('size-mismatch')
      if (handle.hash.digest('base64url') !== sha256) return failWith('hash-mismatch')
      try {
        await fh.sync().catch(() => undefined)
        await fh.close()
        handle.fh = null
        const finalPath = await this.finalize(handle)
        handles.delete(id)
        handle.aborted = true
        const name = nodePath.basename(finalPath)
        this.remember(sessionId, id, finalPath)
        try {
          this.options.onReceived?.(sessionId, name)
        } catch (error) {
          this.options.onError?.(error, 'onReceived')
        }
        return { ok: true, name }
      } catch (error) {
        this.options.onError?.(error, 'closeWrite')
        return failWith(isNoSpace(error) ? 'no-space' : 'io-error')
      }
    }
    const result = handle.busy.then(run, run)
    handle.busy = result.catch(() => undefined)
    return result
  }

  /** Gives the verified `.part` file its final name without ever replacing an existing file. */
  private async finalize(handle: WriteHandle): Promise<string> {
    const dir = nodePath.dirname(handle.partPath)
    for (let n = handle.n; n < handle.n + NAME_ATTEMPTS; n++) {
      const target = nodePath.join(dir, numberedName(handle.name, n))
      try {
        await fs.link(handle.partPath, target) // atomic, fails when the name is taken
        await fs.unlink(handle.partPath).catch(() => undefined)
        return target
      } catch (error) {
        if (code(error) === 'EEXIST') continue
        // File systems without hard links: check, then rename (a rename could replace a file created in between).
        if (await exists(target)) continue
        await fs.rename(handle.partPath, target)
        return target
      }
    }
    throw new Error('no free file name')
  }

  private remember(sessionId: string, id: number, path: string): void {
    let map = this.completed.get(sessionId)
    if (!map) {
      map = new Map()
      this.completed.set(sessionId, map)
    }
    if (map.size >= MAX_COMPLETED) {
      const oldest = map.keys().next()
      if (!oldest.done) map.delete(oldest.value)
    }
    map.set(id, path)
  }

  /** Full path of a transfer this session received and completed. */
  completedPath(sessionId: string, id: number): string | null {
    return this.completed.get(sessionId)?.get(id) ?? null
  }

  private async discard(handle: WriteHandle): Promise<void> {
    const fh = handle.fh
    handle.fh = null
    await fh?.close().catch(() => undefined)
    if (handle.partPath !== '') await fs.unlink(handle.partPath).catch(() => undefined)
  }

  // ───────────────────────────── cancel and cleanup ─────────────────────────────

  /** Drops a read or write handle; deletes the `.part` file of a write. Returns when scheduled. */
  abort(sessionId: string, id: number): void {
    const handles = this.handles.get(sessionId)
    const handle = handles?.get(id)
    if (!handle) return
    handles?.delete(id)
    if (handle.kind === 'read') {
      handle.closed = true
      handle.busy = handle.busy.then(() => handle.fh.close().catch(() => undefined))
      return
    }
    handle.aborted = true
    handle.busy = handle.busy.then(() => this.discard(handle))
  }

  /** Drops every handle of the session (permission revoked, window gone). */
  dropHandles(sessionId: string): void {
    for (const id of [...(this.handles.get(sessionId)?.keys() ?? [])]) this.abort(sessionId, id)
    this.handles.delete(sessionId)
  }

  /** The session is over: handles, grants and the list of completed downloads. */
  dropSession(sessionId: string): void {
    this.dropHandles(sessionId)
    this.grants.delete(sessionId)
    this.completed.delete(sessionId)
  }

  dropAll(): void {
    for (const sessionId of [...this.handles.keys()]) this.dropHandles(sessionId)
    this.grants.clear()
    this.completed.clear()
  }

  /** Resolves when every pending operation of the session's handles has finished (tests). */
  async settled(pending: readonly Promise<unknown>[] = []): Promise<void> {
    await Promise.allSettled(pending)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  // ───────────────────────────── remote browser ─────────────────────────────

  async list(sessionId: string, rawPath: string | null): Promise<FsListResult> {
    const session = this.options.session(sessionId)
    if (!session || session.role !== 'host' || this.refusal(sessionId)) return { ok: false, error: 'not-permitted' }
    const platform = this.options.platform
    let requested: string
    if (rawPath === null) requested = this.options.homedir()
    else if (rawPath === '') {
      if (platform === 'win32') return this.listDrives()
      requested = '/'
    } else requested = rawPath
    const normalized = normalizePeerPath(platform, requested)
    if (!normalized.ok) return { ok: false, error: 'not-permitted' }
    try {
      const real = await fs.realpath(normalized.path)
      const resolved = normalizePeerPath(platform, real)
      if (!resolved.ok) return { ok: false, error: 'not-permitted' } // e.g. a link into a UNC share
      const path = resolved.path
      if (!(await fs.stat(path)).isDirectory()) return { ok: false, error: 'not-a-directory' }
      const names: string[] = []
      let truncated = false
      let scanned = 0
      const dir = await fs.opendir(path)
      try {
        for await (const entry of dir) {
          if (++scanned > LIST_SCAN_LIMIT) {
            truncated = true
            break
          }
          if (isListableName(entry.name)) names.push(entry.name)
        }
      } catch (error) {
        if (names.length === 0) throw error
        truncated = true
      }
      const entries: FsEntry[] = []
      for (let i = 0; i < names.length && entries.length < FS_LIST_MAX_ENTRIES; i += STAT_CONCURRENCY) {
        const batch = await Promise.all(
          names.slice(i, i + STAT_CONCURRENCY).map(async (name): Promise<FsEntry | null> => {
            try {
              const stats = await fs.stat(this.path.join(path, name)) // follows links
              const mtime = Number.isFinite(stats.mtimeMs) ? Math.max(0, Math.floor(stats.mtimeMs)) : 0
              if (stats.isDirectory()) return { name, kind: 'dir', size: 0, mtime }
              if (stats.isFile()) return { name, kind: 'file', size: Math.max(0, Math.floor(stats.size)), mtime }
              return null // sockets, pipes, devices
            } catch {
              return null // unreadable or dangling
            }
          })
        )
        for (const entry of batch) {
          if (!entry) continue
          if (entries.length >= FS_LIST_MAX_ENTRIES) break
          entries.push(entry)
        }
      }
      if (entries.length >= FS_LIST_MAX_ENTRIES && names.length > FS_LIST_MAX_ENTRIES) truncated = true
      entries.sort((a, b) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind === 'dir' ? -1 : 1))
      return { ok: true, path, parent: parentOfPath(platform, path), entries, truncated }
    } catch (error) {
      const mapped = fsError(error)
      return { ok: false, error: mapped === 'not-a-file' ? 'not-a-directory' : mapped }
    }
  }

  /** [never executed on Windows] */
  private async listDrives(): Promise<FsListResult> {
    try {
      const roots = await (this.options.listDrives ?? defaultListDrives)()
      const entries: FsEntry[] = roots
        .map((root) => root.slice(0, 2).toUpperCase())
        .filter((name) => /^[A-Z]:$/.test(name))
        .sort()
        .map((name) => ({ name, kind: 'dir', size: 0, mtime: 0 }))
      return { ok: true, path: '', parent: null, entries, truncated: false }
    } catch {
      return { ok: false, error: 'io-error' }
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path)
    return true
  } catch (error) {
    return code(error) !== 'ENOENT'
  }
}

// ───────────────────────────── start-up helpers ─────────────────────────────

export const ORPHAN_PART_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** S2: deletes `*.part` files older than 24 h in the downloads folder. Returns how many were removed. */
export async function sweepOrphanParts(downloadsDir: string, now: number = Date.now(), maxAgeMs: number = ORPHAN_PART_MAX_AGE_MS): Promise<number> {
  let names: string[]
  try {
    names = await fs.readdir(downloadsDir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!name.endsWith(PART_SUFFIX)) continue
    const path = nodePath.join(downloadsDir, name)
    try {
      const stats = await fs.lstat(path)
      if (!stats.isFile() || now - stats.mtimeMs <= maxAgeMs) continue
      await fs.unlink(path)
      removed++
    } catch {
      // gone or not ours to delete
    }
  }
  return removed
}

/** Native "open files" dialog of a viewer session: resolves to the chosen absolute paths. */
export type PickDialog = (sessionId: string) => Promise<string[]>

/** GALMADESK_E2E: `files:pick` returns the entries of `<userData>/e2e-pick.json` (missing file = empty). */
export async function readPickList(userDataDir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(nodePath.join(userDataDir, 'e2e-pick.json'), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === 'string' && nodePath.isAbsolute(entry))
  } catch {
    return []
  }
}
