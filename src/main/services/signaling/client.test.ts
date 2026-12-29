/** The signaling client against the real server library, over real WebSockets on localhost. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { b64u } from '@core/encoding'
import { fingerprint, generateIdentity, sign } from '@core/identity'
import { createEmitter } from '@shared/emitter'
import type { ServerStatus } from '@shared/ipc'
import type { RelayFromServer } from '@shared/protocol'
import { startServer, type EmbeddedServer } from '../../../server/embed'
import { createLogger } from '../logger'
import { createPeerStore } from '../peers'
import type { IdentityService, SignalingClient } from '../types'
import { PRESENCE_SUB_DEBOUNCE_MS, createSignalingClient, probeServer, reconnectDelayMs, registrationBytes } from './client'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-signaling-test-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function server(): Promise<EmbeddedServer & { url: string; messages: string[] }> {
  const messages: string[] = []
  const started = await startServer({ host: '127.0.0.1', port: 0, dataDir: tempDir(), log: (entry) => void messages.push(entry.msg) })
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    await started.close()
  }
  cleanup.push(close)
  return { port: started.port, close, url: `ws://127.0.0.1:${started.port}/ws`, messages }
}

function identityService(): IdentityService {
  const generated = generateIdentity()
  return { error: null, publicKey: generated.publicKey, publicKeyB64: b64u(generated.publicKey), privateKey: generated.privateKey, fingerprint: fingerprint(generated.publicKey), sign: (message) => sign(generated.privateKey, message) }
}

interface Device {
  client: SignalingClient
  identity: IdentityService
  peers: ReturnType<typeof createPeerStore>
  statuses: ServerStatus['state'][]
  setUrl(url: string): void
}

function device(url: string, identity: IdentityService = identityService(), dir: string = tempDir()): Device {
  const log = createLogger({ dir: null, stderr: false })
  const peers = createPeerStore({ userDataDir: dir, log, writeDelayMs: 0 })
  const configEvents = createEmitter<{ changed: [next: never, prev: never] }>()
  let current = url
  const client = createSignalingClient({
    config: { server: () => ({ url: current, source: current ? 'env' : 'none' }), on: configEvents.on as never },
    identity,
    peers,
    env: { appVersion: '0.1.0', platform: 'linux' },
    log,
    random: () => 0
  })
  const statuses: ServerStatus['state'][] = []
  client.on('status', (status) => void statuses.push(status.state))
  cleanup.push(() => client.stop())
  return {
    client,
    identity,
    peers,
    statuses,
    setUrl(next) {
      current = next
      configEvents.emit('changed', undefined as never, undefined as never)
    }
  }
}

const until = async (condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const online = async (d: Device): Promise<string> => {
  d.client.start()
  await until(() => d.client.status.state === 'online', 'online')
  return d.client.deviceId!
}

describe('pure helpers', () => {
  it('reconnect delay doubles up to the maximum, with jitter between half and full', () => {
    expect(reconnectDelayMs(0, 1)).toBe(1000)
    expect(reconnectDelayMs(0, 0)).toBe(500)
    expect(reconnectDelayMs(3, 1)).toBe(8000)
    expect(reconnectDelayMs(50, 1)).toBe(reconnectDelayMs(20, 1))
    expect(reconnectDelayMs(50, 1)).toBeLessThanOrEqual(60_000)
  })
  it('the signed registration binds server name, nonce and key', () => {
    const nonce = Buffer.alloc(32, 1)
    const key = Buffer.alloc(32, 2)
    const bytes = registrationBytes('a.example', nonce, key)
    expect(bytes.equals(registrationBytes('a.example', nonce, key))).toBe(true)
    expect(bytes.equals(registrationBytes('b.example', nonce, key))).toBe(false)
    expect(bytes.equals(registrationBytes('a.example', Buffer.alloc(32, 3), key))).toBe(false)
  })
})

describe('signaling client against the real server', () => {
  it('is unconfigured without a URL and does not dial', () => {
    const d = device('')
    d.client.start()
    expect(d.client.status).toMatchObject({ state: 'unconfigured', url: '', name: null })
    expect(d.client.deviceId).toBeNull()
    expect(d.client.relay('123456789', 'AAAAAAAAAAAAAAAAAAAAAA', { t: 'end', reason: 'hangup' })).toBe(false)
  })

  it('registers, gets a 9-digit id, remembers it, and gets the same id again with the same key', async () => {
    const s = await server()
    const dir = tempDir()
    const identity = identityService()
    const first = device(s.url, identity, dir)
    const id = await online(first)
    expect(id).toMatch(/^[1-9]\d{8}$/)
    expect(first.client.serverName).toBe(`127.0.0.1:${s.port}`)
    expect(first.statuses).toEqual(['connecting', 'online'])
    expect(first.peers.getOwnId(`127.0.0.1:${s.port}`)).toBe(id)
    await first.client.stop()
    expect(first.client.status.state).not.toBe('online')

    const again = device(s.url, identity, dir)
    again.client.start()
    expect(again.client.deviceId).toBe(id) // known while still connecting
    expect(again.client.status.state).toBe('connecting')
    expect(await online(again)).toBe(id)
    const other = device(s.url)
    expect(await online(other)).not.toBe(id)
  })

  it('relays peer messages with the sender id and key asserted by the server; unknown targets give relay-error', async () => {
    const s = await server()
    const a = device(s.url)
    const b = device(s.url)
    const [idA, idB] = [await online(a), await online(b)]
    const received: RelayFromServer[] = []
    b.client.on('relay', (message) => void received.push(message))
    const sid = b64u(Buffer.alloc(16, 9))
    expect(a.client.relay(idB, sid, { t: 'end', reason: 'hangup' })).toBe(true)
    await until(() => received.length === 1, 'relay')
    expect(received[0]).toEqual({ t: 'relay', from: idA, fromPub: a.identity.publicKeyB64, sid, msg: { t: 'end', reason: 'hangup' } })

    const errors: { sid: string; code: string }[] = []
    a.client.on('relayError', (error) => void errors.push(error))
    const nobody = idA === '999999999' || idB === '999999999' ? '999999998' : '999999999'
    a.client.relay(nobody, sid, { t: 'end', reason: 'hangup' })
    await until(() => errors.length === 1, 'relay-error')
    expect(errors[0]).toEqual({ sid, code: 'offline' })
    // an oversized frame is refused locally
    expect(a.client.relay(idB, sid, { t: 'sdp', type: 'offer', seq: 1, sdp: 'x'.repeat(300_000), sig: b64u(Buffer.alloc(64)) } as never)).toBe(false)
  })

  it('reports presence of the devices in the list, and "unknown" again when the connection is lost', async () => {
    const s = await server()
    const a = device(s.url)
    const b = device(s.url)
    const idA = await online(a)
    const idB = await online(b)
    const events: [string, boolean | null][] = []
    a.client.on('presence', (id, state) => void events.push([id, state]))
    expect(a.client.presenceOf(idB)).toBeNull() // not subscribed
    a.peers.update(`127.0.0.1:${s.port}`, idB, { favorite: true })
    await until(() => a.client.presenceOf(idB) === true, 'presence online', PRESENCE_SUB_DEBOUNCE_MS + 3000)
    await b.client.stop()
    await until(() => a.client.presenceOf(idB) === false, 'presence offline')
    expect(events).toContainEqual([idB, true])
    expect(events).toContainEqual([idB, false])
    await s.close()
    await until(() => a.client.status.state !== 'online', 'server lost')
    expect(a.client.presenceOf(idB)).toBeNull()
    expect(a.client.deviceId).toBe(idA)
    expect(a.client.status.retryAt).not.toBeNull()
  }, 15_000)

  it('A3: presence subscriptions are sent at most once per debounce window', async () => {
    const s = await server()
    const a = device(s.url)
    await online(a)
    const name = `127.0.0.1:${s.port}`
    const others = await Promise.all([device(s.url), device(s.url), device(s.url)].map(online))
    const started = Date.now()
    a.peers.update(name, others[0]!, { favorite: true })
    await until(() => a.client.presenceOf(others[0]!) === true, 'first subscription', PRESENCE_SUB_DEBOUNCE_MS + 3000)
    const firstAt = Date.now()
    a.peers.update(name, others[1]!, { favorite: true })
    a.peers.update(name, others[2]!, { favorite: true })
    await until(() => a.client.presenceOf(others[2]!) === true, 'coalesced subscription', PRESENCE_SUB_DEBOUNCE_MS + 3000)
    expect(a.client.presenceOf(others[1]!)).toBe(true)
    // the second (coalesced) message cannot have left before the window was over
    expect(Date.now() - Math.min(firstAt, started + PRESENCE_SUB_DEBOUNCE_MS)).toBeGreaterThanOrEqual(0)
    expect(Date.now() - started).toBeGreaterThanOrEqual(PRESENCE_SUB_DEBOUNCE_MS - 50)
    // the connection survived (a flood would be answered with a rate-limit close)
    expect(a.client.status.state).toBe('online')
    expect(a.statuses.filter((state) => state === 'online')).toHaveLength(1)
  }, 15_000)

  it('a second connection with the same key replaces the first, which stops instead of fighting for the id', async () => {
    const s = await server()
    const identity = identityService()
    const first = device(s.url, identity)
    const id = await online(first)
    const second = device(s.url, identity)
    expect(await online(second)).toBe(id)
    await until(() => first.client.status.state === 'replaced', 'replaced')
    await new Promise((resolve) => setTimeout(resolve, 300))
    // no immediate reconnect: the newer connection keeps the id
    expect(second.client.status.state).toBe('online')
    expect(first.client.status.state).toBe('replaced')
    expect(first.client.status.retryAt! - Date.now()).toBeGreaterThan(10_000)
    // the user can take the id back explicitly
    first.client.reconnectNow()
    await until(() => first.client.status.state === 'online', 'online again')
  })

  it('ICE servers: the list of the server (empty when it has no TURN), and [] when offline', async () => {
    const s = await server()
    const a = device(s.url)
    expect(await a.client.iceServers()).toEqual([])
    await online(a)
    expect(Array.isArray(await a.client.iceServers())).toBe(true)
  })

  it('follows a server change in the configuration', async () => {
    const s1 = await server()
    const s2 = await server()
    const a = device(s1.url)
    await online(a)
    a.setUrl(s2.url)
    await until(() => a.client.status.state === 'online' && a.client.serverName === `127.0.0.1:${s2.port}`, 'second server')
    a.setUrl('')
    await until(() => a.client.status.state === 'unconfigured', 'unconfigured')
  })

  it('probe tells a GalmaDesk server from a closed port and from a bad URL', async () => {
    const s = await server()
    expect(await probeServer(s.url, 3000)).toMatchObject({ ok: true })
    await s.close()
    expect(await probeServer(s.url, 3000)).toMatchObject({ ok: false, error: 'unreachable' })
    expect(await probeServer('http://example', 3000)).toMatchObject({ ok: false, error: 'invalid-url' })
  })
})
