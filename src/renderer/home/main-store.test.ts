import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicConfig } from '@shared/config'
import type { DeviceStatus, MainInit, PeerEntry, SessionSummary } from '@shared/ipc'
import { createFakeBridge } from '../shared/bridge/fake'
import { activeHostSession, applyPatch, createMainStore, homeStatus, listPeers, presenceOf, type MainState } from './main-store'

function config(): PublicConfig {
  return {
    general: { language: 'system', theme: 'system', deviceName: 'Equipo', autostart: false, onClose: 'tray' },
    security: {
      allowInteractive: true,
      requestTimeoutSec: 60,
      allowUnattended: false,
      unattended: null,
      defaultPermissions: { control: true, clipboard: true, files: false },
      unattendedPermissions: { control: true, clipboard: true, files: true },
      allowlist: [],
      blocklist: []
    },
    network: { serverUrl: 'wss://s.example/ws', iceServers: [], relayOnly: false, localServer: { enabled: false, port: 42562 } },
    viewer: { quality: 'auto', codec: 'auto', fps: 30, fit: 'window', keyboardMode: 'auto', startFullscreen: false }
  }
}

function device(overrides: Partial<DeviceStatus> = {}): DeviceStatus {
  return {
    id: '482913057',
    deviceName: 'Equipo',
    fingerprint: 'AAAA BBBB',
    identityError: null,
    server: { state: 'online', url: 'wss://s.example/ws', source: 'config', name: 's.example', error: null, retryAt: null },
    incomingPaused: false,
    unattendedActive: false,
    capability: { hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' },
    ...overrides
  }
}

function peer(id: string, overrides: Partial<PeerEntry> = {}): PeerEntry {
  return { id, alias: null, name: null, platform: null, favorite: false, lastConnectedAt: null, online: null, savedPassword: false, pin: null, ...overrides }
}

function init(overrides: Partial<MainInit> = {}): MainInit {
  return { config: config(), device: device(), localServer: { state: 'stopped', port: 42562, urls: [], error: null }, peers: [], sessions: [], firstRun: false, route: { view: 'home' }, ...overrides }
}

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

describe('createMainStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('subscribes to every event before asking for the snapshot', async () => {
    const order: string[] = []
    const bridge = createFakeBridge({ 'main:getInit': () => init() })
    const on = bridge.on.bind(bridge)
    bridge.on = ((channel: Parameters<typeof on>[0], listener: Parameters<typeof on>[1]) => {
      order.push(`on ${channel}`)
      return on(channel, listener)
    }) as typeof bridge.on
    const invoke = bridge.invoke.bind(bridge)
    bridge.invoke = ((channel: 'main:getInit') => {
      order.push(`invoke ${channel}`)
      return invoke(channel)
    }) as typeof bridge.invoke
    const store = createMainStore(bridge)
    store.retain()
    expect(order.at(-1)).toBe('invoke main:getInit')
    expect(order.slice(0, -1).sort()).toEqual(['on config:changed', 'on device:status', 'on localServer:status', 'on main:navigate', 'on peers:changed', 'on sessions:changed'])
    expect(store.getState().status).toBe('loading')
    await flush()
    expect(store.getState().status).toBe('ready')
  })

  it('applies events on top of the snapshot and ignores those that came before it', async () => {
    const bridge = createFakeBridge({ 'main:getInit': () => init({ peers: [peer('731204968')] }) })
    const store = createMainStore(bridge)
    store.retain()
    bridge.emit('peers:changed', [])
    await flush()
    const ready = store.getState()
    expect(ready.status === 'ready' && ready.peers.map((entry) => entry.id)).toEqual(['731204968'])

    bridge.emit('peers:changed', [peer('905117362'), peer('218640775')])
    bridge.emit('device:status', device({ incomingPaused: true }))
    bridge.emit('main:navigate', { view: 'settings', section: 'network' })
    const next = store.getState()
    if (next.status !== 'ready') throw new Error('not ready')
    expect(next.peers).toHaveLength(2)
    expect(next.device.incomingPaused).toBe(true)
    expect(next.route).toEqual({ view: 'settings', section: 'network' })
  })

  it('reports an error state when the snapshot cannot be read', async () => {
    const store = createMainStore(createFakeBridge())
    store.retain()
    await flush()
    expect(store.getState()).toEqual({ status: 'error' })
  })

  it('applies a saved config at once and leaves it alone when main refuses', async () => {
    const changed = config()
    changed.general.deviceName = 'Nuevo'
    const bridge = createFakeBridge({ 'main:getInit': () => init(), 'config:update': () => ({ ok: true, config: changed }) })
    const store = createMainStore(bridge)
    store.retain()
    await flush()
    await expect(store.updateConfig({ general: { deviceName: 'Nuevo' } })).resolves.toEqual({ ok: true, config: changed })
    expect(bridge.callsTo('config:update')).toEqual([[{ general: { deviceName: 'Nuevo' } }]])
    const state = store.getState()
    expect(state.status === 'ready' && state.config.general.deviceName).toBe('Nuevo')

    bridge.handle({ 'config:update': () => ({ ok: false, issues: ['general.deviceName: too long'] }) })
    const refused = await store.updateConfig({ general: { deviceName: 'x'.repeat(200) } })
    expect(refused.ok).toBe(false)
    const after = store.getState()
    expect(after.status === 'ready' && after.config.general.deviceName).toBe('Nuevo')
  })

  it('navigates locally and hides the first-run welcome', async () => {
    const store = createMainStore(createFakeBridge({ 'main:getInit': () => init({ firstRun: true }) }))
    store.retain()
    await flush()
    store.navigate({ view: 'settings', section: 'security' })
    store.dismissFirstRun()
    const state = store.getState()
    if (state.status !== 'ready') throw new Error('not ready')
    expect(state.route).toEqual({ view: 'settings', section: 'security' })
    expect(state.firstRun).toBe(false)
  })

  it('removes its listeners when released and asks again when retained later', async () => {
    const bridge = createFakeBridge({ 'main:getInit': () => init() })
    const store = createMainStore(bridge)
    store.retain()
    await flush()
    store.release()
    vi.runAllTimers()
    for (const channel of ['main:navigate', 'config:changed', 'device:status', 'localServer:status', 'peers:changed', 'sessions:changed'] as const) {
      expect(bridge.listenerCount(channel)).toBe(0)
    }
    expect(store.getState().status).toBe('loading')
    store.retain()
    await flush()
    expect(bridge.callsTo('main:getInit')).toHaveLength(2)
    expect(store.getState().status).toBe('ready')
  })

  it('asks for the snapshot once under a mount, unmount, mount sequence', async () => {
    const bridge = createFakeBridge({ 'main:getInit': () => init() })
    const store = createMainStore(bridge)
    store.retain()
    store.release()
    store.retain()
    vi.runAllTimers()
    await flush()
    expect(bridge.callsTo('main:getInit')).toHaveLength(1)
    expect(bridge.listenerCount('peers:changed')).toBe(1)
  })
})

describe('applyPatch', () => {
  it('changes nothing while loading', () => {
    const loading: MainState = { status: 'loading' }
    expect(applyPatch(loading, { peers: [] })).toBe(loading)
  })
})

describe('homeStatus', () => {
  it('maps the device status to the one badge of the card', () => {
    expect(homeStatus(device())).toBe('online')
    expect(homeStatus(device({ incomingPaused: true }))).toBe('paused')
    for (const state of ['unconfigured', 'connecting', 'offline', 'replaced'] as const) {
      expect(homeStatus(device({ server: { ...device().server, state } }))).toBe(state)
    }
  })

  it('puts an identity problem before everything else, and paused never hides offline', () => {
    expect(homeStatus(device({ identityError: 'unreadable' }))).toBe('identity-error')
    expect(homeStatus(device({ incomingPaused: true, server: { ...device().server, state: 'offline' } }))).toBe('offline')
  })
})

describe('listPeers', () => {
  const peers = [
    peer('731204968', { alias: 'Mamá · salón', favorite: true, lastConnectedAt: 300 }),
    peer('905117362', { alias: 'Servidor del taller', name: 'taller-srv', favorite: true, lastConnectedAt: 200 }),
    peer('218640775', { alias: 'Portátil de Andrés', lastConnectedAt: 100 }),
    peer('660392184', { lastConnectedAt: 50 }),
    peer('144870236', { alias: 'Anclado', favorite: true })
  ]

  it('lists recents newest first and leaves out devices never connected to', () => {
    expect(listPeers(peers, 'recent', '').map((entry) => entry.id)).toEqual(['731204968', '905117362', '218640775', '660392184'])
  })

  it('lists favourites by alias', () => {
    expect(listPeers(peers, 'favorites', '').map((entry) => entry.alias)).toEqual(['Anclado', 'Mamá · salón', 'Servidor del taller'])
  })

  it('searches alias, reported name and id digits, however the id is typed', () => {
    expect(listPeers(peers, 'recent', 'andrés').map((entry) => entry.id)).toEqual(['218640775'])
    expect(listPeers(peers, 'recent', '  TALLER-srv ').map((entry) => entry.id)).toEqual(['905117362'])
    expect(listPeers(peers, 'recent', '660 392').map((entry) => entry.id)).toEqual(['660392184'])
    expect(listPeers(peers, 'recent', '204-968').map((entry) => entry.id)).toEqual(['731204968'])
    expect(listPeers(peers, 'recent', 'zzz')).toEqual([])
  })

  it('does not change the list it was given', () => {
    const copy = [...peers]
    listPeers(peers, 'favorites', '')
    expect(peers).toEqual(copy)
  })
})

describe('presenceOf', () => {
  it('only says online while this device is online itself', () => {
    expect(presenceOf(peer('1', { online: true }), true)).toBe('online')
    expect(presenceOf(peer('1', { online: true }), false)).toBe('unknown')
    expect(presenceOf(peer('1', { online: false }), true)).toBe('offline')
    expect(presenceOf(peer('1', { online: null }), true)).toBe('unknown')
  })
})

describe('activeHostSession', () => {
  const host = (phase: Extract<SessionSummary, { role: 'host' }>['phase']): SessionSummary => ({
    sessionId: `h-${phase}`,
    role: 'host',
    phase,
    peer: { id: '218640775', alias: null, name: null, platform: null, appVersion: null, fingerprint: null },
    trust: 'new',
    mode: 'interactive',
    permissions: { control: false, clipboard: false, files: false },
    connectedAt: null
  })

  it('returns the host session somebody is in, and ignores requests still waiting', () => {
    expect(activeHostSession([])).toBeNull()
    expect(activeHostSession([host('connected')])?.sessionId).toBe('h-connected')
    expect(activeHostSession([host('negotiating')])?.sessionId).toBe('h-negotiating')
    expect(activeHostSession([host('reconnecting')])?.sessionId).toBe('h-reconnecting')
    expect(activeHostSession([host('awaiting-decision')])).toBeNull()
    expect(activeHostSession([host('awaiting-decision'), host('connected')])?.sessionId).toBe('h-connected')
  })

  it('ignores sessions where this device is the viewer', () => {
    const viewer: SessionSummary = { ...host('connected'), role: 'viewer', phase: 'connected', viewOnly: false }
    expect(activeHostSession([viewer])).toBeNull()
  })
})
