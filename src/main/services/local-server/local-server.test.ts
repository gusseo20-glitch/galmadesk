/** The embedded-server service against the real server library, and the signaling client that follows it. */
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { b64u } from '@core/encoding'
import { fingerprint, generateIdentity, sign } from '@core/identity'
import { defaultConfig, effectiveServerUrl, type AppConfig } from '@shared/config'
import { createEmitter } from '@shared/emitter'
import type { LocalServerStatus } from '@shared/ipc'
import { createLogger } from '../logger'
import { createPeerStore } from '../peers'
import { createSignalingClient } from '../signaling/client'
import { createLocalServer, lanUrls } from './index'

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-local-server-test-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '0.0.0.0', resolve))
  const port = (probe.address() as net.AddressInfo).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return port
}

function world(initial: { enabled: boolean; port: number }) {
  const events = createEmitter<{ changed: [next: AppConfig, prev: AppConfig] }>()
  let current = defaultConfig({ deviceName: 'test' })
  current = { ...current, network: { ...current.network, localServer: initial } }
  const log = createLogger({ dir: null, stderr: false })
  const config = {
    get: () => current,
    on: events.on,
    server: () => effectiveServerUrl(current, { override: null, buildDefault: '' }),
    set(localServer: { enabled: boolean; port: number }) {
      const prev = current
      current = { ...current, network: { ...current.network, localServer } }
      events.emit('changed', current, prev)
    },
    touch() {
      events.emit('changed', current, current)
    }
  }
  const dir = tempDir()
  const service = createLocalServer({
    config,
    log,
    userDataDir: dir,
    appVersion: '0.1.0',
    networkInterfaces: () => ({
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      eth0: [
        { address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', mac: '02:00:00:00:00:01', internal: false, cidr: '192.168.1.20/24' },
        { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '02:00:00:00:00:01', internal: false, cidr: 'fe80::1/64', scopeid: 2 }
      ]
    })
  })
  const states: LocalServerStatus[] = []
  service.on('changed', (status) => void states.push(status))
  cleanup.push(() => service.stop())
  const until = async (state: LocalServerStatus['state']): Promise<LocalServerStatus> => {
    for (let i = 0; i < 400 && service.status.state !== state; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(service.status.state).toBe(state)
    return service.status
  }
  return { config, service, states, until, dir, log }
}

describe('lanUrls', () => {
  it('lists the IPv4 addresses that are not the loopback', () => {
    expect(lanUrls(4000, { lo: [{ address: '127.0.0.1', netmask: '', family: 'IPv4', mac: '', internal: true, cidr: null }], a: [{ address: '10.0.0.5', netmask: '', family: 'IPv4', mac: '', internal: false, cidr: null }], b: undefined })).toEqual(['ws://10.0.0.5:4000/ws'])
  })
})

describe('LocalServerService', () => {
  it('does nothing while disabled and reports the configured port', async () => {
    const w = world({ enabled: false, port: 42562 })
    await w.service.start()
    expect(w.service.status).toEqual({ state: 'stopped', port: 42562, urls: [], error: null })
    expect(w.states).toEqual([])
  })

  it('starts when enabled, lists the LAN URLs, restarts on a port change and stops when disabled', async () => {
    const port = await freePort()
    const w = world({ enabled: false, port })
    await w.service.start()
    w.config.set({ enabled: true, port })
    await Promise.resolve()
    expect(w.service.status.state).toBe('starting')
    expect(await w.until('running')).toEqual({ state: 'running', port, urls: [`ws://192.168.1.20:${port}/ws`], error: null })

    const other = await freePort()
    w.config.set({ enabled: true, port: other })
    await w.service.start() // waits for the reconciliation in progress
    expect(w.service.status).toMatchObject({ state: 'running', port: other })
    // the old port is free again
    const probe = net.createServer()
    await new Promise<void>((resolve, reject) => probe.once('error', reject).listen(port, '0.0.0.0', resolve))
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    w.config.set({ enabled: false, port: other })
    expect(await w.until('stopped')).toEqual({ state: 'stopped', port: other, urls: [], error: null })
    expect(w.states.map((s) => s.state)).toEqual(['starting', 'running', 'starting', 'running', 'stopped'])
  })

  it('reports a taken port and recovers when it is free at the next change', async () => {
    const blocker = net.createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '0.0.0.0', resolve))
    const port = (blocker.address() as net.AddressInfo).port
    const w = world({ enabled: true, port })
    await w.service.start()
    expect(w.service.status).toEqual({ state: 'error', port, urls: [], error: 'port-in-use' })
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    w.config.touch()
    await w.until('running')
    expect(w.states.map((s) => s.state)).toEqual(['starting', 'error', 'running'])
  })

  it('reports any other failure as failed', async () => {
    const events = createEmitter<{ changed: [next: AppConfig, prev: AppConfig] }>()
    const base = defaultConfig({ deviceName: 'test' })
    const config = { ...base, network: { ...base.network, localServer: { enabled: true, port: 5000 } } }
    const service = createLocalServer({ config: { get: () => config, on: events.on }, log: createLogger({ dir: null, stderr: false }), userDataDir: tempDir(), appVersion: '0.1.0', startServer: () => Promise.reject(new Error('boom')) })
    await service.start()
    expect(service.status).toMatchObject({ state: 'error', error: 'failed' })
  })

  it('the signaling client dials the embedded server only once it runs, and registers', async () => {
    const port = await freePort()
    const w = world({ enabled: false, port })
    const generated = generateIdentity()
    const client = createSignalingClient({
      config: w.config,
      identity: { error: null, publicKey: generated.publicKey, publicKeyB64: b64u(generated.publicKey), sign: (message) => sign(generated.privateKey, message) },
      peers: createPeerStore({ userDataDir: w.dir, log: w.log, writeDelayMs: 0 }),
      env: { appVersion: '0.1.0', platform: 'linux' },
      log: w.log,
      localServer: w.service,
      random: () => 0
    })
    expect(fingerprint(generated.publicKey)).toHaveLength(24)
    cleanup.push(() => client.stop())
    const seen: string[] = []
    client.on('status', (status) => void seen.push(`${status.state}:${status.source}`))
    await w.service.start()
    client.start()
    expect(client.status.state).toBe('unconfigured')

    w.config.set({ enabled: true, port })
    expect(client.status).toMatchObject({ state: 'unconfigured', source: 'local-server' })
    await w.until('running')
    for (let i = 0; i < 400 && client.status.state !== 'online'; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(client.status).toMatchObject({ state: 'online', url: `ws://127.0.0.1:${port}/ws`, source: 'local-server', name: `127.0.0.1:${port}` })
    expect(client.deviceId).toMatch(/^\d{9}$/)
    expect(seen).not.toContain('offline:local-server')

    w.config.set({ enabled: false, port })
    await w.until('stopped')
    expect(client.status.state).toBe('unconfigured')
  })
})
