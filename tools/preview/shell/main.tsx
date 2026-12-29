/**
 * Preview page for the M6 screens. Mounts one screen with a scripted fake bridge:
 *
 *   index.html?screen=home|settings|accept|indicator
 *             &state=<scenario>          (see fixtures.ts)
 *             &section=general|security|network|display|about   (settings only)
 *             &theme=light|dark          (omit to follow the OS)
 *             &lang=es|en
 *             &platform=linux|win32|darwin
 *
 * `window.__preview.bridge` is the fake bridge (calls made, `emit()` to send events), so scripts
 * can drive and inspect the screen. Nothing here ships with the application.
 */
import type { ConfigPatch, PublicConfig } from '@shared/config'
import type { DeviceStatus, Language, LocalServerStatus, MainRoute, PeerEntry, SessionSummary, SettingsSection } from '@shared/ipc'
import { normalizeServerUrl, parseDeviceId, serverNameFromUrl, type Platform } from '@shared/protocol'
import { AcceptApp } from '../../../src/renderer/accept/AcceptApp'
import { HomeApp } from '../../../src/renderer/home/HomeApp'
import { IndicatorApp } from '../../../src/renderer/indicator/IndicatorApp'
import { createFakeBridge, type FakeBridge } from '../../../src/renderer/shared/bridge/fake'
import { mount } from '../../../src/renderer/shared/mount'
import { acceptScenario, appInfo, indicatorScenario, mainScenario } from './fixtures'

declare global {
  interface Window {
    __preview: { bridge: FakeBridge }
  }
}

const params = new URLSearchParams(location.search)
const screen = params.get('screen') ?? 'home'
const state = params.get('state') ?? 'default'
const language: Language = params.get('lang') === 'en' ? 'en' : 'es'
const platformParam = params.get('platform')
const platform: Platform = platformParam === 'win32' || platformParam === 'darwin' ? platformParam : 'linux'
const theme = params.get('theme')
if (theme === 'light' || theme === 'dark') document.documentElement.dataset['theme'] = theme
const now = Date.now()

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function merge<T>(base: T, patch: unknown): T {
  if (!isObject(base) || !isObject(patch)) return patch as T
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) out[key] = isObject(value) && isObject(out[key]) ? merge(out[key], value) : value
  }
  return out as T
}

function mainBridge(): FakeBridge {
  const sections: SettingsSection[] = ['general', 'security', 'network', 'display', 'about']
  const sectionParam = params.get('section') as SettingsSection | null
  const route: MainRoute = screen === 'settings' ? { view: 'settings', section: sectionParam && sections.includes(sectionParam) ? sectionParam : 'general' } : { view: 'home' }
  const scenario = mainScenario(state, route, now)
  let config: PublicConfig = scenario.init.config
  let device: DeviceStatus = scenario.init.device
  let local: LocalServerStatus = scenario.init.localServer
  let peers: PeerEntry[] = scenario.init.peers
  let sessions: SessionSummary[] = scenario.init.sessions
  let lang = language

  const setDevice = (next: DeviceStatus): void => {
    device = next
    bridge.emit('device:status', device)
  }

  /** A small imitation of what main does after a settings change. */
  const afterConfig = (patch: ConfigPatch): void => {
    bridge.emit('config:changed', config)
    if (patch.general?.deviceName !== undefined) setDevice({ ...device, deviceName: config.general.deviceName })
    if (patch.general?.language !== undefined) {
      lang = config.general.language === 'system' ? language : config.general.language
      bridge.emit('app:appearance', { language: lang, theme: 'light' })
    }
    if (patch.general?.theme !== undefined) {
      if (config.general.theme === 'system') delete document.documentElement.dataset['theme']
      else document.documentElement.dataset['theme'] = config.general.theme
    }
    if (patch.security?.allowUnattended !== undefined) setDevice({ ...device, unattendedActive: config.security.allowUnattended && config.security.unattended !== null })
    if (patch.network?.localServer !== undefined) {
      const { enabled, port } = config.network.localServer
      local = enabled ? { state: 'starting', port, urls: [], error: null } : { state: 'stopped', port, urls: [], error: null }
      bridge.emit('localServer:status', local)
      if (enabled) {
        setTimeout(() => {
          local = port === 8080 ? { state: 'error', port, urls: [], error: 'port-in-use' } : { state: 'running', port, urls: [`ws://192.168.1.34:${port}/ws`], error: null }
          bridge.emit('localServer:status', local)
        }, 400)
      }
    }
    if (patch.network?.serverUrl !== undefined || patch.network?.localServer !== undefined) {
      const url = config.network.serverUrl !== '' ? config.network.serverUrl : config.network.localServer.enabled ? `ws://127.0.0.1:${config.network.localServer.port}/ws` : ''
      if (url === '') {
        setDevice({ ...device, id: null, server: { state: 'unconfigured', url: '', source: 'none', name: null, error: null, retryAt: null } })
        return
      }
      const source = config.network.serverUrl !== '' ? 'config' : 'local-server'
      setDevice({ ...device, server: { state: 'connecting', url, source, name: serverNameFromUrl(url), error: null, retryAt: null } })
      setTimeout(() => setDevice({ ...device, id: device.id ?? '482913057', server: { ...device.server, state: 'online' } }), 600)
    }
  }

  const updatePeers = (next: PeerEntry[]): void => {
    peers = next
    bridge.emit('peers:changed', peers)
  }

  const bridge = createFakeBridge({
    'app:getInfo': () => appInfo('main', lang, platform),
    'main:getInit': () => ({ ...scenario.init, config, device, localServer: local, peers, sessions }),
    'config:update': (patch) => {
      if (patch.network?.serverUrl !== undefined && patch.network.serverUrl !== '' && normalizeServerUrl(patch.network.serverUrl) === null) return { ok: false, issues: ['network.serverUrl: not a ws:// or wss:// URL'] }
      config = merge(config, patch)
      if (patch.network?.serverUrl) config = merge(config, { network: { serverUrl: normalizeServerUrl(patch.network.serverUrl) } })
      queueMicrotask(() => afterConfig(patch))
      return { ok: true, config }
    },
    'security:setUnattendedPassword': ({ password }) => {
      if (password !== null && Array.from(password).length < 10) return { ok: false, error: 'too-short' }
      config = merge(config, { security: { unattended: password === null ? null : { changedAt: Date.now() }, allowUnattended: password === null ? false : config.security.allowUnattended } })
      queueMicrotask(() => {
        bridge.emit('config:changed', config)
        setDevice({ ...device, unattendedActive: config.security.allowUnattended && config.security.unattended !== null })
      })
      return { ok: true, config }
    },
    'device:setIncomingPaused': ({ paused }) => setDevice({ ...device, incomingPaused: paused }),
    'server:test': async ({ url }) => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      const normalized = normalizeServerUrl(url)
      if (normalized === null) return { ok: false, error: 'invalid-url' }
      if (normalized.includes('fail')) return { ok: false, error: 'unreachable' }
      if (normalized.includes('other')) return { ok: false, error: 'not-galmadesk' }
      return { ok: true, url: normalized, serverVersion: '0.1.0', latencyMs: 38 }
    },
    'server:reconnect': () => {
      setDevice({ ...device, server: { ...device.server, state: 'connecting', error: null, retryAt: null } })
      setTimeout(() => setDevice({ ...device, server: { ...device.server, state: 'online' } }), 600)
    },
    'peers:update': ({ id, alias, favorite }) => {
      const exists = peers.some((peer) => peer.id === id)
      const base: PeerEntry = { id, alias: null, name: null, platform: null, favorite: false, lastConnectedAt: null, online: null, savedPassword: false, pin: null }
      const list = exists ? peers : [...peers, base]
      updatePeers(list.map((peer) => (peer.id === id ? { ...peer, ...(alias !== undefined ? { alias: alias === '' ? null : alias } : {}), ...(favorite !== undefined ? { favorite } : {}) } : peer)))
    },
    'peers:remove': ({ id }) => updatePeers(peers.flatMap((peer) => (peer.id !== id ? [peer] : peer.pin ? [{ ...peer, alias: null, favorite: false, lastConnectedAt: null, savedPassword: false }] : []))),
    'peers:forgetKey': ({ id }) => updatePeers(peers.map((peer) => (peer.id === id ? { ...peer, pin: null, savedPassword: false } : peer))),
    'connect:start': async ({ id }) => {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const parsed = parseDeviceId(id)
      if (parsed === null) return { ok: false, error: 'id-invalid' }
      if (parsed === device.id) return { ok: false, error: 'id-self' }
      if (scenario.connect !== 'ok') return { ok: false, error: scenario.connect }
      return { ok: true, sessionId: 'sess-view-1' }
    },
    'system:copyText': () => undefined,
    'system:readDeviceIdFromClipboard': () => ({ id: state === 'empty' ? null : '731204968' }),
    'system:open': () => ({ ok: true }),
    'system:openOsPermission': () => undefined,
    'sessions:end': ({ sessionId }) => {
      sessions = sessions.filter((session) => session.sessionId !== sessionId)
      bridge.emit('sessions:changed', sessions)
    }
  })
  return bridge
}

function acceptBridge(): FakeBridge {
  const init = acceptScenario(state, now)
  const bridge = createFakeBridge({
    'app:getInfo': () => appInfo('accept', language, platform),
    'accept:getInit': () => init,
    'accept:respond': (decision) => {
      if (decision.accept && Date.now() < init.request.armedAt) return { ok: false, error: 'too-early' }
      queueMicrotask(() => bridge.emit('accept:state', { sessionId: decision.sessionId, status: 'answered' }))
      return { ok: true }
    }
  })
  return bridge
}

function indicatorBridge(): FakeBridge {
  const init = indicatorScenario(state, now)
  let session = init.session
  let counter = 0
  const bridge = createFakeBridge({
    'app:getInfo': () => appInfo('indicator', language, platform),
    'indicator:getInit': () => ({ ...init, session }),
    'indicator:setLayout': () => undefined,
    'sessions:setPermissions': ({ permissions }) => {
      session = { ...session, permissions }
      queueMicrotask(() => bridge.emit('sessions:changed', [session]))
      return { ok: true }
    },
    'chat:send': ({ text }) => ({ ok: true, message: { id: `l-${++counter}`, from: 'local', text, ts: Date.now() } }),
    'sessions:end': () => queueMicrotask(() => bridge.emit('sessions:changed', []))
  })
  return bridge
}

const bridge = screen === 'accept' ? acceptBridge() : screen === 'indicator' ? indicatorBridge() : mainBridge()
window.__preview = { bridge }
mount(screen === 'accept' ? <AcceptApp bridge={bridge} /> : screen === 'indicator' ? <IndicatorApp bridge={bridge} /> : <HomeApp bridge={bridge} />)
