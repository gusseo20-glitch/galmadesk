import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FILE_IPC_BLOCK_BYTES, FILE_MAX_BYTES, FILE_MAX_CONCURRENT, FS_LIST_MAX_ENTRIES } from '@shared/constants'
import { FsEntrySchema } from '@shared/protocol'
import { FREE_SPACE_MARGIN_BYTES, FileStore, MAX_READ_HANDLES, readPickList, sweepOrphanParts, type FileSessionInfo, type FileStoreOptions } from './store'

const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('base64url')
const wait = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms))

let tmp = ''
let downloads = ''
let home = ''
const stores: FileStore[] = []
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'gd-files-'))
  downloads = path.join(tmp, 'Downloads', 'GalmaDesk')
  home = path.join(tmp, 'home')
  await mkdir(home)
})
afterEach(async () => {
  for (const store of stores.splice(0)) store.dropAll()
  await wait(20)
  await rm(tmp, { recursive: true, force: true })
})

function setup(over: Partial<FileStoreOptions> = {}) {
  const sessions = new Map<string, FileSessionInfo>([
    ['h', { role: 'host', connected: true, files: true }],
    ['v', { role: 'viewer', connected: true, files: true }]
  ])
  const received: [string, string][] = []
  const errors: string[] = []
  const store = new FileStore({
    platform: 'linux', downloadsDir: downloads, homedir: () => home,
    session: (id) => sessions.get(id) ?? null,
    onReceived: (sessionId, name) => { received.push([sessionId, name]) },
    onError: (_error, where) => { errors.push(where) },
    ...over
  })
  stores.push(store)
  return { store, sessions, received, errors }
}

async function receive(store: FileStore, sessionId: string, id: number, name: string, data: Uint8Array, digest = sha(data)) {
  const open = await store.openWrite(sessionId, id, name, data.byteLength)
  if (!open.ok) return open
  for (let offset = 0; offset < data.byteLength; offset += FILE_IPC_BLOCK_BYTES) {
    const result = await store.write(sessionId, id, data.subarray(offset, offset + FILE_IPC_BLOCK_BYTES))
    if (!result.ok) return result
  }
  return store.closeWrite(sessionId, id, digest)
}

describe('FileStore: receiving', () => {
  it('writes to <name>.part and renames after verifying size and SHA-256', async () => {
    const t = setup()
    const data = randomBytes(3 * FILE_IPC_BLOCK_BYTES + 123)
    expect(await t.store.openWrite('h', 1, 'big.bin', data.byteLength)).toEqual({ ok: true })
    expect(await readdir(downloads)).toEqual(['big.bin.part'])
    let received = 0
    for (let offset = 0; offset < data.byteLength; offset += FILE_IPC_BLOCK_BYTES) {
      const block = data.subarray(offset, offset + FILE_IPC_BLOCK_BYTES)
      received += block.byteLength
      expect(await t.store.write('h', 1, block)).toEqual({ ok: true, received })
    }
    expect(await t.store.closeWrite('h', 1, sha(data))).toEqual({ ok: true, name: 'big.bin' })
    expect(await readdir(downloads)).toEqual(['big.bin'])
    expect((await readFile(path.join(downloads, 'big.bin'))).equals(data)).toBe(true)
    expect(t.received).toEqual([['h', 'big.bin']])
    expect(t.store.completedPath('h', 1)).toBe(path.join(downloads, 'big.bin'))
    expect(t.store.completedPath('v', 1)).toBeNull()
    expect(t.store.openHandles('h')).toBe(0)
    expect((await stat(path.join(downloads, 'big.bin'))).mode & 0o077).toBe(0)
  })

  it('an empty file works', async () => {
    const t = setup()
    expect(await receive(t.store, 'v', 2, 'empty.txt', new Uint8Array(0))).toEqual({ ok: true, name: 'empty.txt' })
    expect((await stat(path.join(downloads, 'empty.txt'))).size).toBe(0)
  })

  it('never overwrites: existing files and transfers in progress get a numbered name', async () => {
    const t = setup()
    await mkdir(downloads, { recursive: true })
    await writeFile(path.join(downloads, 'doc.txt'), 'original')
    const a = Buffer.from('first')
    const b = Buffer.from('second')
    expect(await t.store.openWrite('h', 1, 'doc.txt', a.byteLength)).toEqual({ ok: true })
    expect(await t.store.openWrite('h', 3, 'doc.txt', b.byteLength)).toEqual({ ok: true })
    expect((await readdir(downloads)).sort()).toEqual(['doc (1).txt.part', 'doc (2).txt.part', 'doc.txt'])
    await t.store.write('h', 3, b)
    await t.store.write('h', 1, a)
    expect(await t.store.closeWrite('h', 3, sha(b))).toEqual({ ok: true, name: 'doc (2).txt' })
    expect(await t.store.closeWrite('h', 1, sha(a))).toEqual({ ok: true, name: 'doc (1).txt' })
    expect(await readFile(path.join(downloads, 'doc.txt'), 'utf8')).toBe('original')
    expect(await readFile(path.join(downloads, 'doc (1).txt'), 'utf8')).toBe('first')
  })

  it('a file that appears under the final name during the transfer is not replaced', async () => {
    const t = setup()
    const data = Buffer.from('incoming')
    await t.store.openWrite('h', 1, 'race.txt', data.byteLength)
    await t.store.write('h', 1, data)
    await writeFile(path.join(downloads, 'race.txt'), 'created meanwhile')
    expect(await t.store.closeWrite('h', 1, sha(data))).toEqual({ ok: true, name: 'race (1).txt' })
    expect(await readFile(path.join(downloads, 'race.txt'), 'utf8')).toBe('created meanwhile')
    expect((await readdir(downloads)).sort()).toEqual(['race (1).txt', 'race.txt'])
  })

  it('sanitises the offered name and stays inside the downloads folder', async () => {
    const t = setup()
    expect(await receive(t.store, 'h', 1, '../../../outside.txt', Buffer.from('x'))).toEqual({ ok: true, name: 'outside.txt' })
    expect(await receive(t.store, 'h', 3, '/etc/cron.d/job', Buffer.from('x'))).toEqual({ ok: true, name: 'etccron.djob' })
    expect(await receive(t.store, 'h', 5, 'NUL.txt', Buffer.from('x'))).toEqual({ ok: true, name: '_NUL.txt' })
    expect(await receive(t.store, 'h', 7, '.bashrc', Buffer.from('x'))).toEqual({ ok: true, name: 'bashrc' })
    expect((await readdir(downloads)).sort()).toEqual(['_NUL.txt', 'bashrc', 'etccron.djob', 'outside.txt'])
    expect((await readdir(tmp)).sort()).toEqual(['Downloads', 'home'])
    expect(await t.store.openWrite('h', 9, '..', 1)).toEqual({ ok: false, reason: 'invalid-name' })
    expect(await t.store.openWrite('h', 9, '\u202E', 1)).toEqual({ ok: false, reason: 'invalid-name' })
  })

  it('hash mismatch deletes the partial file', async () => {
    const t = setup()
    const data = Buffer.from('payload')
    expect(await receive(t.store, 'h', 1, 'x.bin', data, sha(Buffer.from('other')))).toEqual({ ok: false, error: 'hash-mismatch' })
    expect(await readdir(downloads)).toEqual([])
    expect(t.received).toEqual([])
    expect(t.store.openHandles('h')).toBe(0)
  })

  it('size mismatch: too few bytes at close, or more bytes than announced', async () => {
    const t = setup()
    await t.store.openWrite('h', 1, 'short.bin', 10)
    await t.store.write('h', 1, Buffer.from('12345'))
    expect(await t.store.closeWrite('h', 1, sha(Buffer.from('12345')))).toEqual({ ok: false, error: 'size-mismatch' })
    await t.store.openWrite('h', 3, 'long.bin', 4)
    expect(await t.store.write('h', 3, Buffer.from('123'))).toEqual({ ok: true, received: 3 })
    expect(await t.store.write('h', 3, Buffer.from('45'))).toEqual({ ok: false, error: 'size-mismatch' })
    expect(await t.store.write('h', 3, Buffer.from('4'))).toEqual({ ok: false, error: 'io-error' })
    await wait()
    expect(await readdir(downloads)).toEqual([])
  })

  it('size limits and free space are checked before anything is created', async () => {
    const t = setup({ freeBytes: async () => 1000 + FREE_SPACE_MARGIN_BYTES })
    expect(await t.store.openWrite('h', 1, 'a', FILE_MAX_BYTES + 1)).toEqual({ ok: false, reason: 'too-large' })
    expect(await t.store.openWrite('h', 1, 'a', -1)).toEqual({ ok: false, reason: 'too-large' })
    expect(await t.store.openWrite('h', 1, 'a', 1001)).toEqual({ ok: false, reason: 'no-space' })
    expect(await readdir(downloads)).toEqual([])
    expect(await t.store.openWrite('h', 1, 'a', 1000)).toEqual({ ok: true })
    expect(t.store.openHandles('h')).toBe(1)
  })

  it('at most FILE_MAX_CONCURRENT incoming transfers per session, also when opened at once', async () => {
    const t = setup()
    const results = await Promise.all([1, 3, 5, 7].map((id) => t.store.openWrite('h', id, `f${id}`, 1)))
    expect(results.filter((r) => r.ok)).toHaveLength(FILE_MAX_CONCURRENT)
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: 'busy' }, { ok: false, reason: 'busy' }])
    expect(await t.store.openWrite('v', 1, 'other-session', 1)).toEqual({ ok: true })
    expect(await t.store.openWrite('h', 1, 'dup', 1)).toEqual({ ok: false, reason: 'io-error' })
  })

  it('cancel deletes the .part file, also in the middle of a write', async () => {
    const t = setup()
    await t.store.openWrite('h', 1, 'cancel.bin', 2 * FILE_IPC_BLOCK_BYTES)
    const pending = t.store.write('h', 1, randomBytes(FILE_IPC_BLOCK_BYTES))
    t.store.abort('h', 1)
    await pending
    await wait()
    expect(await readdir(downloads)).toEqual([])
    expect(await t.store.write('h', 1, Buffer.from('x'))).toEqual({ ok: false, error: 'io-error' })
    expect(await t.store.closeWrite('h', 1, sha(Buffer.from('x')))).toEqual({ ok: false, error: 'io-error' })
    t.store.abort('h', 1) // idempotent
  })

  it('cancel while the .part file is still being created leaves nothing behind', async () => {
    const t = setup()
    const opening = t.store.openWrite('h', 1, 'early.bin', 10)
    t.store.abort('h', 1)
    expect(await opening).toEqual({ ok: false, reason: 'io-error' })
    await wait()
    expect(await readdir(downloads)).toEqual([])
  })

  it('dropSession / dropHandles / dropAll remove every partial file', async () => {
    const t = setup()
    await t.store.openWrite('h', 1, 'a.bin', 5)
    await t.store.openWrite('h', 3, 'b.bin', 5)
    await t.store.openWrite('v', 2, 'c.bin', 5)
    t.store.dropHandles('h')
    await wait()
    expect(await readdir(downloads)).toEqual(['c.bin.part'])
    t.store.dropAll()
    await wait()
    expect(await readdir(downloads)).toEqual([])
  })

  it('refuses without a session, when not connected, and on the host without the permission', async () => {
    const t = setup()
    expect(await t.store.openWrite('nope', 1, 'a', 1)).toEqual({ ok: false, reason: 'not-permitted' })
    await t.store.openWrite('h', 1, 'a', 1)
    t.sessions.set('h', { role: 'host', connected: true, files: false })
    expect(await t.store.openWrite('h', 3, 'b', 1)).toEqual({ ok: false, reason: 'not-permitted' })
    expect(await t.store.write('h', 1, Buffer.from('x'))).toEqual({ ok: false, error: 'io-error' })
    expect(await t.store.closeWrite('h', 1, sha(Buffer.from('x')))).toEqual({ ok: false, error: 'io-error' })
    t.sessions.set('v', { role: 'viewer', connected: false, files: true })
    expect(await t.store.openWrite('v', 1, 'c', 1)).toEqual({ ok: false, reason: 'not-permitted' })
  })

  it('does not follow a symbolic link planted as the .part file', async () => {
    const t = setup()
    await mkdir(downloads, { recursive: true })
    const victim = path.join(tmp, 'victim.txt')
    await writeFile(victim, 'untouched')
    await symlink(victim, path.join(downloads, 'x.txt.part'))
    expect(await receive(t.store, 'h', 1, 'x.txt', Buffer.from('data'))).toEqual({ ok: true, name: 'x (1).txt' })
    expect(await readFile(victim, 'utf8')).toBe('untouched')
  })
})

describe('FileStore: sending', () => {
  it('host: reads a regular file in sequential blocks with an incremental hash', async () => {
    const t = setup()
    const data = randomBytes(2 * FILE_IPC_BLOCK_BYTES + 77)
    const file = path.join(home, 'send.bin')
    await writeFile(file, data)
    expect(await t.store.openRead('h', 2, file)).toEqual({ ok: true, name: 'send.bin', size: data.byteLength })
    const parts: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const block = await t.store.read('h', 2, offset, FILE_IPC_BLOCK_BYTES)
      if (!block.ok) throw new Error(block.error)
      if (block.data.byteLength === 0) break
      parts.push(block.data)
      offset += block.data.byteLength
      if (offset === data.byteLength) break
    }
    expect(parts.map((p) => p.byteLength)).toEqual([FILE_IPC_BLOCK_BYTES, FILE_IPC_BLOCK_BYTES, 77])
    expect(Buffer.concat(parts).equals(data)).toBe(true)
    expect(await t.store.closeRead('h', 2)).toEqual({ ok: true, sha256: sha(data) })
    expect(await t.store.closeRead('h', 2)).toEqual({ ok: false, error: 'io-error' })
  })

  it('reads must be sequential; closing before the end is a size mismatch', async () => {
    const t = setup()
    const file = path.join(home, 'f.txt')
    await writeFile(file, '0123456789')
    await t.store.openRead('h', 2, file)
    expect(await t.store.read('h', 2, 5, 5)).toEqual({ ok: false, error: 'io-error' })
    const first = await t.store.read('h', 2, 0, 4)
    expect(first.ok && Buffer.from(first.data).toString()).toBe('0123')
    expect(await t.store.read('h', 2, 0, 4)).toEqual({ ok: false, error: 'io-error' })
    expect(await t.store.closeRead('h', 2)).toEqual({ ok: false, error: 'size-mismatch' })
    expect(await t.store.read('h', 2, 4, 4)).toEqual({ ok: false, error: 'io-error' })
  })

  it('a file that grows after the offer is read only up to the announced size', async () => {
    const t = setup()
    const file = path.join(home, 'grow.txt')
    await writeFile(file, 'abc')
    await t.store.openRead('h', 2, file)
    await writeFile(file, 'abcdef')
    const block = await t.store.read('h', 2, 0, 100)
    expect(block.ok && Buffer.from(block.data).toString()).toBe('abc')
    expect(await t.store.closeRead('h', 2)).toEqual({ ok: true, sha256: sha(Buffer.from('abc')) })
  })

  it('A4: only regular files; paths must be absolute; errors are mapped', async () => {
    const t = setup()
    await mkdir(path.join(home, 'dir'))
    expect(await t.store.openRead('h', 2, path.join(home, 'dir'))).toEqual({ ok: false, error: 'not-a-file' })
    expect(await t.store.openRead('h', 2, path.join(home, 'missing'))).toEqual({ ok: false, error: 'not-found' })
    expect(await t.store.openRead('h', 2, 'relative.txt')).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.store.openRead('h', 2, '')).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.store.openRead('h', 2, '/dev/null')).toEqual({ ok: false, error: 'not-a-file' })
    const fifo = path.join(home, 'pipe')
    execFileSync('mkfifo', [fifo])
    expect(await t.store.openRead('h', 2, fifo)).toEqual({ ok: false, error: 'not-a-file' }) // and does not block
    await writeFile(path.join(home, 'real.txt'), 'x')
    await symlink(path.join(home, 'real.txt'), path.join(home, 'link.txt'))
    expect(await t.store.openRead('h', 2, path.join(home, 'link.txt'))).toEqual({ ok: true, name: 'link.txt', size: 1 })
    expect(t.store.openHandles('h')).toBe(1)
  })

  it('A4: Windows path rules are applied before the file system is touched', async () => {
    const t = setup({ platform: 'win32' })
    for (const bad of ['\\\\server\\share\\f.txt', '//server/share/f.txt', '\\\\?\\C:\\f.txt', '\\\\.\\C:\\f.txt', '/etc/passwd', 'f.txt']) {
      expect(await t.store.openRead('h', 2, bad), bad).toEqual({ ok: false, error: 'not-permitted' })
      expect(await t.store.list('h', bad), bad).toEqual({ ok: false, error: 'not-permitted' })
    }
    expect(await t.store.list('h', '')).toEqual({ ok: true, path: '', parent: null, entries: [], truncated: false })
    const drives = setup({ platform: 'win32', listDrives: async () => ['D:\\', 'C:\\'] })
    expect(await drives.store.list('h', '')).toEqual({ ok: true, path: '', parent: null, truncated: false, entries: [{ name: 'C:', kind: 'dir', size: 0, mtime: 0 }, { name: 'D:', kind: 'dir', size: 0, mtime: 0 }] })
  })

  it('the offered name is sanitised', async () => {
    const t = setup()
    const file = path.join(home, 'evil\u202Egnp.exe')
    await writeFile(file, 'x')
    expect(await t.store.openRead('h', 2, file)).toEqual({ ok: true, name: 'evilgnp.exe', size: 1 })
  })

  it('A5: a viewer session reads only granted paths, and only while connected', async () => {
    const t = setup()
    const chosen = path.join(home, 'chosen.txt')
    const other = path.join(home, 'other.txt')
    await writeFile(chosen, 'abc')
    await writeFile(other, 'abc')
    expect(await t.store.openRead('v', 1, chosen)).toEqual({ ok: false, error: 'access-denied' })
    expect(await t.store.grant('v', chosen)).toBe(true)
    expect(await t.store.openRead('v', 1, other)).toEqual({ ok: false, error: 'access-denied' })
    expect(await t.store.openRead('v', 1, path.join(home, 'x', '..', 'chosen.txt'))).toEqual({ ok: true, name: 'chosen.txt', size: 3 })
    t.sessions.set('v', { role: 'viewer', connected: false, files: true })
    expect(await t.store.openRead('v', 3, chosen)).toEqual({ ok: false, error: 'access-denied' })
    expect(await t.store.read('v', 1, 0, 3)).toEqual({ ok: false, error: 'io-error' })
    t.sessions.set('v', { role: 'viewer', connected: true, files: true })
    t.store.dropSession('v')
    expect(await t.store.openRead('v', 5, chosen)).toEqual({ ok: false, error: 'access-denied' })
  })

  it('A5: grants need a viewer session, an absolute path and a regular file', async () => {
    const t = setup()
    const file = path.join(home, 'f.txt')
    await writeFile(file, 'x')
    expect(await t.store.grant('h', file)).toBe(false)
    expect(await t.store.grant('nope', file)).toBe(false)
    expect(await t.store.grant('v', 'f.txt')).toBe(false)
    expect(await t.store.grant('v', home)).toBe(false)
    expect(await t.store.grant('v', path.join(home, 'missing'))).toBe(false)
    expect(await t.store.grant('v', '')).toBe(false)
    expect(await t.store.grantPicked('v', [file, home, 7, path.join(home, 'missing')])).toEqual([{ path: file, name: 'f.txt', size: 1 }])
    expect(t.store.isGranted('v', file)).toBe(true)
    expect(t.store.isGranted('h', file)).toBe(false)
  })

  it('limits read handles per session and refuses a reused id', async () => {
    const t = setup()
    const file = path.join(home, 'f.txt')
    await writeFile(file, 'x')
    for (let i = 0; i < MAX_READ_HANDLES; i++) expect((await t.store.openRead('h', 2 + 2 * i, file)).ok).toBe(true)
    expect(await t.store.openRead('h', 100, file)).toEqual({ ok: false, error: 'busy' })
    t.store.abort('h', 2)
    expect(await t.store.openRead('h', 4, file)).toEqual({ ok: false, error: 'busy' })
    expect((await t.store.openRead('h', 100, file)).ok).toBe(true)
    t.store.dropAll()
    expect(t.store.openHandles('h')).toBe(0)
  })

  it('the host needs the files permission and a connected session', async () => {
    const t = setup()
    const file = path.join(home, 'f.txt')
    await writeFile(file, 'x')
    t.sessions.set('h', { role: 'host', connected: true, files: false })
    expect(await t.store.openRead('h', 2, file)).toEqual({ ok: false, error: 'not-permitted' })
    t.sessions.set('h', { role: 'host', connected: false, files: true })
    expect(await t.store.openRead('h', 2, file)).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.store.openRead('gone', 2, file)).toEqual({ ok: false, error: 'not-permitted' })
  })
})

describe('FileStore: listing', () => {
  it('lists the home directory by default: directories first, then by name, links resolved', async () => {
    const t = setup()
    await mkdir(path.join(home, 'zdir'))
    await mkdir(path.join(home, 'adir'))
    await writeFile(path.join(home, 'b.txt'), '12345')
    await writeFile(path.join(home, 'a.txt'), '1')
    await symlink(path.join(home, 'zdir'), path.join(home, 'link-to-dir'))
    await symlink(path.join(home, 'b.txt'), path.join(home, 'link-to-file'))
    await symlink(path.join(home, 'nowhere'), path.join(home, 'dangling'))
    execFileSync('mkfifo', [path.join(home, 'pipe')])
    const when = new Date('2026-01-02T03:04:05Z')
    await utimes(path.join(home, 'a.txt'), when, when)
    const result = await t.store.list('h', null)
    if (!result.ok) throw new Error(result.error)
    expect(result.path).toBe(home)
    expect(result.parent).toBe(tmp)
    expect(result.truncated).toBe(false)
    expect(result.entries.map((e) => [e.name, e.kind, e.size])).toEqual([
      ['adir', 'dir', 0], ['link-to-dir', 'dir', 0], ['zdir', 'dir', 0], ['a.txt', 'file', 1], ['b.txt', 'file', 5], ['link-to-file', 'file', 5]
    ])
    expect(result.entries.find((e) => e.name === 'a.txt')?.mtime).toBe(when.getTime())
    for (const entry of result.entries) expect(FsEntrySchema.safeParse(entry).success).toBe(true)
  })

  it('resolves the real path of the listed directory and normalises the request', async () => {
    const t = setup()
    await mkdir(path.join(home, 'real', 'sub'), { recursive: true })
    await symlink(path.join(home, 'real'), path.join(home, 'alias'))
    const viaLink = await t.store.list('h', path.join(home, 'alias', 'sub', '..', 'sub'))
    expect(viaLink).toEqual({ ok: true, path: path.join(home, 'real', 'sub'), parent: path.join(home, 'real'), entries: [], truncated: false })
    const root = await t.store.list('h', '/')
    expect(root.ok && root.parent).toBeNull()
    const empty = await t.store.list('h', '')
    expect(empty.ok && empty.path).toBe('/')
  })

  it('omits entries whose names cannot be announced', async () => {
    const t = setup()
    await writeFile(path.join(home, 'ok.txt'), '')
    await writeFile(path.join(home, 'new\nline.txt'), '')
    await writeFile(path.join(home, 'bidi\u202Etxt.exe'), '')
    await writeFile(path.join(home, 'zero\u200Bwidth'), '')
    const result = await t.store.list('h', home)
    expect(result.ok && result.entries.map((e) => e.name)).toEqual(['ok.txt'])
  })

  it('errors are values: not found, not a directory, relative paths, no permission', async () => {
    const t = setup()
    await writeFile(path.join(home, 'file.txt'), '')
    expect(await t.store.list('h', path.join(home, 'missing'))).toEqual({ ok: false, error: 'not-found' })
    expect(await t.store.list('h', path.join(home, 'file.txt'))).toEqual({ ok: false, error: 'not-a-directory' })
    expect(await t.store.list('h', path.join(home, 'file.txt', 'x'))).toEqual({ ok: false, error: 'not-found' })
    expect(await t.store.list('h', 'relative')).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.store.list('v', home)).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.store.list('gone', home)).toEqual({ ok: false, error: 'not-permitted' })
    t.sessions.set('h', { role: 'host', connected: true, files: false })
    expect(await t.store.list('h', home)).toEqual({ ok: false, error: 'not-permitted' })
  })

  it('is bounded: at most FS_LIST_MAX_ENTRIES entries, then truncated', async () => {
    const t = setup()
    const dir = path.join(home, 'many')
    await mkdir(dir)
    const total = FS_LIST_MAX_ENTRIES + 40
    for (let i = 0; i < total; i += 200) {
      await Promise.all(Array.from({ length: Math.min(200, total - i) }, (_, k) => writeFile(path.join(dir, `f${String(i + k).padStart(5, '0')}`), '')))
    }
    const result = await t.store.list('h', dir)
    if (!result.ok) throw new Error(result.error)
    expect(result.entries).toHaveLength(FS_LIST_MAX_ENTRIES)
    expect(result.truncated).toBe(true)
    const exact = path.join(home, 'few')
    await mkdir(exact)
    await writeFile(path.join(exact, 'one'), '')
    const small = await t.store.list('h', exact)
    expect(small.ok && small.truncated).toBe(false)
  }, 30_000)
})

describe('start-up helpers', () => {
  it('S2: sweepOrphanParts removes only regular *.part files older than 24 h', async () => {
    await mkdir(downloads, { recursive: true })
    const old = new Date(Date.now() - 25 * 3600_000)
    const recent = new Date(Date.now() - 23 * 3600_000)
    for (const name of ['old.zip.part', 'recent.zip.part', 'old.zip', 'part']) await writeFile(path.join(downloads, name), 'x')
    await mkdir(path.join(downloads, 'folder.part'))
    for (const name of ['old.zip.part', 'old.zip', 'part', 'folder.part']) await utimes(path.join(downloads, name), old, old)
    await utimes(path.join(downloads, 'recent.zip.part'), recent, recent)
    expect(await sweepOrphanParts(downloads)).toBe(1)
    expect((await readdir(downloads)).sort()).toEqual(['folder.part', 'old.zip', 'part', 'recent.zip.part'])
    expect(await sweepOrphanParts(path.join(tmp, 'does-not-exist'))).toBe(0)
    expect(await sweepOrphanParts(downloads, Date.now() + 2 * 3600_000)).toBe(1)
  })

  it('readPickList: absolute string entries of e2e-pick.json; anything else is empty', async () => {
    expect(await readPickList(tmp)).toEqual([])
    await writeFile(path.join(tmp, 'e2e-pick.json'), '{"not":"an array"}')
    expect(await readPickList(tmp)).toEqual([])
    await writeFile(path.join(tmp, 'e2e-pick.json'), 'not json')
    expect(await readPickList(tmp)).toEqual([])
    await writeFile(path.join(tmp, 'e2e-pick.json'), JSON.stringify(['/a/b', 'rel', 3, null]))
    expect(await readPickList(tmp)).toEqual(['/a/b'])
  })
})
