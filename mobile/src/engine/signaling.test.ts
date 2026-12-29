/**
 * The phone's signaling client against the REAL signaling server (src/server), over real sockets
 * that send no `Origin` header, as the Android shell's native socket does.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type { ServerStatus } from '@shared/ipc'
import type { RelayFromServer } from '@shared/protocol'
import { startServer } from '../../../src/server/embed'
import { generateIdentity, sign } from '../core/ed25519'
import { createSignalingClient, probeServer, reconnectDelayMs, type SignalingPort } from './signaling'
import type { SocketFactory, SocketLike } from './socket'

/** What the Android shell does in Java: a WebSocket without `Origin`, text frames only. */
const nativeLike: SocketFactory = (url) => {
  const ws = new WebSocket(url)
  let closed = false
  const socket: SocketLike = {
    onopen: null,
    onmessage: null,
    onclose: null,
    send(text) {
      if (closed || ws.readyState !== WebSocket.OPEN) return false
      ws.send(text)
      return true
    },
    close(code = 1000) {
      if (closed) return
      closed = true
      ws.removeAllListeners()
      ws.on('error', () => {})
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate()
      else ws.close(code)
    }
  }
  ws.on('open', () => socket.onopen?.())
  ws.on('message', (data, isBinary) => socket.onmessage?.(isBinary ? data : data.toString('utf8')))
  ws.on('error', () => {})
  ws.on('close', (code) => {
    if (closed) return
    closed = true
    socket.onclose?.(code)
  })
  return socket
}

const cleanups: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function server() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'galmadesk-mobile-test-'))
  const started = await startServer({ host: '127.0.0.1', port: 0, dataDir, log: () => {} })
  cleanups.push(async () => {
    await started.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  return { url: `ws://127.0.0.1:${started.port}/ws`, name: `127.0.0.1:${started.port}` }
}

async function client(url: string, identity?: Awaited<ReturnType<typeof generateIdentity>>): Promise<{ port: SignalingPort; relays: RelayFromServer[]; statuses: ServerStatus['state'][]; identity: Awaited<ReturnType<typeof generateIdentity>> }> {
  const me = identity ?? (await generateIdentity())
  const port = createSignalingClient({
    url: () => url,
    identity: () => ({ publicKey: me.publicKey, sign: (message) => sign(me.privateKey, message) }),
    knownId: () => null,
    env: { appVersion: '0.1.0', platform: 'linux' },
    socket: nativeLike
  })
  const relays: RelayFromServer[] = []
  const statuses: ServerStatus['state'][] = []
  port.on('relay', (message) => void relays.push(message))
  port.on('status', (status) => void statuses.push(status.state))
  cleanups.push(() => port.stop())
  return { port, relays, statuses, identity: me }
}

const until = async (condition: () => boolean, what: string, ms = 5000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('signaling client against the real server', () => {
  it('registers with a WebCrypto signature the server accepts, and gets a 9-digit id that is stable for the key', async () => {
    const { url, name } = await server()
    const a = await client(url)
    a.port.start()
    await until(() => a.port.status.state === 'online', 'online')
    expect(a.port.deviceId).toMatch(/^\d{9}$/)
    expect(a.port.serverName).toBe(name)
    expect(a.statuses).toEqual(['connecting', 'online'])
    const id = a.port.deviceId
    a.port.stop()
    expect(a.port.status.state).toBe('offline')
    const again = await client(url, a.identity)
    again.port.start()
    await until(() => again.port.status.state === 'online', 'online again')
    expect(again.port.deviceId).toBe(id)
    expect(await again.port.iceServers()).toEqual(expect.any(Array))
  })

  it('relays peer messages between two registered devices and reports an offline peer', async () => {
    const { url } = await server()
    const a = await client(url)
    const b = await client(url)
    a.port.start()
    b.port.start()
    await until(() => a.port.status.state === 'online' && b.port.status.state === 'online', 'both online')
    const sid = 'A'.repeat(22)
    expect(a.port.relay(b.port.deviceId!, sid, { t: 'end', reason: 'cancelled' })).toBe(true)
    await until(() => b.relays.length === 1, 'the relay')
    expect(b.relays[0]).toMatchObject({ t: 'relay', from: a.port.deviceId, sid, msg: { t: 'end', reason: 'cancelled' } })
    // the server vouches for the sender's key
    expect(Buffer.from(b.relays[0]!.fromPub, 'base64url').equals(Buffer.from(a.identity.publicKey))).toBe(true)

    const errors: unknown[] = []
    a.port.on('relayError', (error) => void errors.push(error))
    const other = a.port.deviceId === '123456789' ? '123456780' : '123456789'
    a.port.relay(other, sid, { t: 'end', reason: 'cancelled' })
    await until(() => errors.length === 1, 'relay-error')
    expect(errors[0]).toEqual({ sid, code: 'offline' })
  })

  it('a second connection with the same key replaces the first, which stops instead of fighting back', async () => {
    const { url } = await server()
    const first = await client(url)
    first.port.start()
    await until(() => first.port.status.state === 'online', 'online')
    const second = await client(url, first.identity)
    second.port.start()
    await until(() => first.port.status.state === 'replaced', 'replaced')
    expect(second.port.status.state).toBe('online')
    expect(first.port.relay(second.port.deviceId!, 'A'.repeat(22), { t: 'end', reason: 'cancelled' })).toBe(false)
  })

  it('without a server, with no URL or without an identity it says so and sends nothing', async () => {
    const dead = await client('ws://127.0.0.1:9/ws')
    dead.port.start()
    await until(() => dead.port.status.error === 'unreachable', 'unreachable')
    expect(dead.port.status.state).toBe('connecting')
    expect(dead.port.status.retryAt).toBeGreaterThan(Date.now() - 1)
    expect(dead.port.relay('123456789', 'A'.repeat(22), { t: 'end', reason: 'cancelled' })).toBe(false)

    const none = await client('')
    none.port.start()
    expect(none.port.status.state).toBe('unconfigured')

    const { url } = await server()
    const keyless = createSignalingClient({ url: () => url, identity: () => null, knownId: () => null, env: { appVersion: '0.1.0', platform: 'linux' }, socket: nativeLike })
    keyless.start()
    expect(keyless.status.state).toBe('offline')
    keyless.stop()
  })

  it('probe: a GalmaDesk server answers; a wrong address or a non-URL does not', async () => {
    const { url } = await server()
    expect(await probeServer(url, 3000, nativeLike)).toMatchObject({ ok: true, url })
    expect(await probeServer('ws://127.0.0.1:9/ws', 3000, nativeLike)).toEqual({ ok: false, error: 'unreachable' })
    expect(await probeServer('no es una url', 3000, nativeLike)).toEqual({ ok: false, error: 'invalid-url' })
  })

  it('the stock server refuses a socket that sends Origin (a browser page), which is why the app uses a native socket', async () => {
    const { url } = await server()
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(url, { origin: 'http://localhost' })
      ws.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
      ws.on('open', () => resolve(101))
      ws.on('error', () => {})
    })
    expect(status).toBe(403)
  })

  it('reconnect delays grow and stay within bounds', () => {
    expect(reconnectDelayMs(0, 0)).toBe(500)
    expect(reconnectDelayMs(0, 1)).toBe(1000)
    expect(reconnectDelayMs(3, 1)).toBe(8000)
    expect(reconnectDelayMs(50, 1)).toBe(30000)
  })
})
