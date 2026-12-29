/** The device list as Home uses it: recents, favourites, aliases, removing, forgetting a key, per server. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateIdentity } from '@core/identity'
import { ALIAS_MAX, RECENTS_MAX } from '@shared/constants'
import type { DeviceId } from '@shared/protocol'
import { createLogger } from '../logger'
import { createPeerStore } from './index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function store(dir?: string) {
  const where = dir ?? mkdtempSync(path.join(tmpdir(), 'galmadesk-peers-test-'))
  if (!dir) dirs.push(where)
  let time = 1000
  const peers = createPeerStore({ userDataDir: where, log: createLogger({ dir: null, stderr: false }), writeDelayMs: 0, now: () => ++time })
  return { peers, dir: where }
}
const S = 'one.example:1'
const INFO = { name: 'Salón', platform: 'linux' as const }

describe('peer store', () => {
  it('records connections, keeps alias and favourite, and tells listeners about every change', () => {
    const { peers, dir } = store()
    let changes = 0
    peers.on('changed', () => void changes++)
    peers.touch(S, '111111111', 'outgoing', INFO)
    peers.touch(S, '222222222', 'incoming', { name: 'Portátil', platform: 'win32' })
    expect(peers.list(S).map((peer) => [peer.id, peer.lastOutgoingAt !== null, peer.lastIncomingAt !== null])).toEqual([
      ['111111111', true, false],
      ['222222222', false, true]
    ])
    expect(peers.update(S, '111111111', { alias: '  Casa  ', favorite: true })).toMatchObject({ alias: 'Casa', favorite: true, name: 'Salón' })
    expect(peers.update(S, '111111111', { alias: 'x'.repeat(ALIAS_MAX + 10) }).alias).toHaveLength(ALIAS_MAX)
    expect(peers.update(S, '111111111', { alias: '   ' })).toMatchObject({ alias: null, favorite: true })
    // a favourite can be added before any connection
    expect(peers.update(S, '333333333', { favorite: true })).toMatchObject({ favorite: true, lastOutgoingAt: null, name: null })
    expect(changes).toBe(6)
    // another server has its own list
    expect(peers.list('two.example:1')).toEqual([])
    // and everything is still there after a restart
    expect(store(dir).peers.list(S)).toEqual(peers.list(S))
  })

  it('removing forgets history, alias and favourite; a pinned key stays until it is forgotten explicitly', () => {
    const { peers } = store()
    const key = generateIdentity().publicKey
    const other = generateIdentity().publicKey
    peers.touch(S, '111111111', 'outgoing', INFO)
    peers.update(S, '111111111', { alias: 'Casa', favorite: true })
    peers.setPin(S, '111111111', key)
    peers.setRememberedPermissions(S, '111111111', { control: true, clipboard: false, files: false })
    peers.touch(S, '222222222', 'outgoing', INFO)

    peers.remove(S, '222222222')
    expect(peers.get(S, '222222222')).toBeNull()
    peers.remove(S, '111111111')
    expect(peers.get(S, '111111111')).toMatchObject({ alias: null, favorite: false, lastOutgoingAt: null, name: null })
    // a different key for that id is still noticed
    expect(peers.checkPin(S, '111111111', key)).toBe('known')
    expect(peers.checkPin(S, '111111111', other)).toBe('key-changed')

    peers.forgetPin(S, '111111111')
    expect(peers.checkPin(S, '111111111', other)).toBe('new')
    expect(peers.get(S, '111111111')?.rememberedPermissions ?? null).toBeNull()
  })

  it('keeps at most RECENTS_MAX devices without a reason to stay', () => {
    const { peers } = store()
    peers.update(S, '100000000', { favorite: true })
    for (let i = 1; i <= RECENTS_MAX + 5; i++) peers.touch(S, String(200000000 + i) as DeviceId, 'outgoing', INFO)
    const list = peers.list(S)
    expect(list.some((peer) => peer.id === '100000000')).toBe(true)
    expect(list.filter((peer) => !peer.favorite).length).toBeLessThanOrEqual(RECENTS_MAX)
    expect(list.some((peer) => peer.id === String(200000000 + RECENTS_MAX + 5))).toBe(true)
    expect(list.some((peer) => peer.id === '200000001')).toBe(false)
  })
})
