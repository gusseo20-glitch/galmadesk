/**
 * Scripted data for the preview harness: one scenario per screen state. Times are relative to the
 * moment the page loads, so countdowns and timers show the same values as the mockups.
 */
import type { PublicConfig } from '@shared/config'
import type { AcceptInit, AppInfo, DeviceStatus, IndicatorInit, Language, LocalServerStatus, MainInit, MainRoute, PeerEntry, SessionSummary } from '@shared/ipc'
import type { Platform } from '@shared/protocol'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export function appInfo(role: AppInfo['role'], language: Language, platform: Platform): AppInfo {
  return {
    name: 'GalmaDesk',
    version: '0.1.0',
    platform,
    role,
    isPackaged: false,
    e2e: false,
    appearance: { language, theme: 'light' },
    versions: { electron: '45.8.2', chrome: '156.0.0.0', node: '24.24.0' }
  }
}

export function config(): PublicConfig {
  return {
    general: { language: 'system', theme: 'system', deviceName: 'Portátil-Oficina', autostart: true, onClose: 'tray' },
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
    network: { serverUrl: 'wss://rdv.galmadesk.example/ws', iceServers: [], relayOnly: false, localServer: { enabled: false, port: 42562 } },
    viewer: { quality: 'auto', codec: 'auto', fps: 30, fit: 'window', keyboardMode: 'auto', startFullscreen: false }
  }
}

export function device(): DeviceStatus {
  return {
    id: '482913057',
    deviceName: 'Portátil-Oficina',
    fingerprint: '7Q4M K2XD 9FWB 3TPA V6HC',
    identityError: null,
    server: { state: 'online', url: 'wss://rdv.galmadesk.example/ws', source: 'config', name: 'rdv.galmadesk.example', error: null, retryAt: null },
    incomingPaused: false,
    unattendedActive: false,
    capability: { hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' }
  }
}

export function localServer(): LocalServerStatus {
  return { state: 'stopped', port: 42562, urls: [], error: null }
}

/** The four rows of the Home mockup, plus a pinned device that never was a recent one. */
export function peers(now: number): PeerEntry[] {
  const today = new Date(now)
  today.setHours(10, 42, 0, 0)
  const yesterday = new Date(now - DAY)
  yesterday.setHours(18, 5, 0, 0)
  return [
    { id: '731204968', alias: 'Mamá · salón', name: 'PC-SALON', platform: 'win32', favorite: true, lastConnectedAt: Math.min(today.getTime(), now - MINUTE), online: true, savedPassword: false, pin: { fingerprint: 'K2XD 9FWB 3TPA V6HC 7Q4M', since: now - 90 * DAY } },
    { id: '905117362', alias: 'Servidor del taller', name: 'taller-srv', platform: 'linux', favorite: true, lastConnectedAt: yesterday.getTime(), online: true, savedPassword: true, pin: { fingerprint: '9FWB 3TPA V6HC 7Q4M K2XD', since: now - 200 * DAY } },
    { id: '218640775', alias: 'Portátil de Andrés', name: 'PC-Andrés', platform: 'darwin', favorite: false, lastConnectedAt: now - 17 * DAY, online: false, savedPassword: false, pin: { fingerprint: '3TPA V6HC 7Q4M K2XD 9FWB', since: now - 40 * DAY } },
    { id: '660392184', alias: null, name: null, platform: null, favorite: false, lastConnectedAt: now - 56 * DAY, online: false, savedPassword: false, pin: null }
  ]
}

export function hostSession(now: number, overrides: Partial<Extract<SessionSummary, { role: 'host' }>> = {}): Extract<SessionSummary, { role: 'host' }> {
  return {
    sessionId: 'sess-host-1',
    role: 'host',
    phase: 'connected',
    peer: { id: '218640775', alias: 'Portátil de Andrés', name: 'PC-Andrés', platform: 'darwin', appVersion: '0.1.0', fingerprint: '3TPA V6HC 7Q4M K2XD 9FWB' },
    trust: 'known',
    mode: 'interactive',
    permissions: { control: true, clipboard: true, files: false },
    connectedAt: now - (12 * MINUTE + 4_000),
    ...overrides
  }
}

export interface MainScenario {
  init: MainInit
  /** Result of `connect:start` in this scenario. */
  connect: 'ok' | 'peer-offline' | 'busy' | 'declined-recently'
  /** Open the unattended-password dialog right away (Settings > Seguridad). */
  passwordDialog?: boolean
}

export const MAIN_STATES = ['default', 'empty', 'firstrun', 'unconfigured', 'connecting', 'offline', 'offline-error', 'replaced', 'paused', 'notfound', 'session', 'identity-error', 'wayland', 'unattended', 'many'] as const
export type MainStateName = (typeof MAIN_STATES)[number]

export function mainScenario(state: string, route: MainRoute, now: number): MainScenario {
  const init: MainInit = { config: config(), device: device(), localServer: localServer(), peers: peers(now), sessions: [], firstRun: false, route }
  const scenario: MainScenario = { init, connect: 'ok' }
  switch (state) {
    case 'empty':
      init.peers = []
      break
    case 'firstrun':
      init.peers = []
      init.firstRun = true
      break
    case 'unconfigured':
      init.peers = []
      init.firstRun = true
      init.config.network.serverUrl = ''
      init.device.id = null
      init.device.server = { state: 'unconfigured', url: '', source: 'none', name: null, error: null, retryAt: null }
      break
    case 'connecting':
      init.device.id = null
      init.device.server = { ...init.device.server, state: 'connecting' }
      break
    case 'offline':
      init.device.server = { ...init.device.server, state: 'connecting', error: 'unreachable', retryAt: now + 8_000 }
      init.device.server.state = 'offline'
      break
    case 'offline-error':
      init.device.server = { ...init.device.server, state: 'offline', error: 'bad-server-name', retryAt: null }
      break
    case 'replaced':
      init.device.server = { ...init.device.server, state: 'replaced', error: null, retryAt: null }
      break
    case 'paused':
      init.device.incomingPaused = true
      break
    case 'notfound':
      scenario.connect = 'peer-offline'
      break
    case 'session':
      init.sessions = [hostSession(now)]
      break
    case 'identity-error':
      init.device.id = null
      init.device.identityError = 'unreadable'
      init.device.server = { ...init.device.server, state: 'offline', error: null, retryAt: null }
      break
    case 'wayland':
      init.device.capability = { hosting: 'wayland-unsupported', screenCapture: 'granted', inputControl: 'unavailable' }
      break
    case 'unattended':
      init.config.security.allowUnattended = true
      init.config.security.unattended = { changedAt: now - 15 * DAY }
      init.device.unattendedActive = true
      init.config.security.allowlist = ['731204968', '905117362']
      init.config.security.blocklist = ['144870236']
      init.config.network.iceServers = [{ urls: ['stun:stun.galmadesk.example:3478'] }, { urls: ['turn:turn.galmadesk.example:3478'], username: 'galma', credential: 'secret' }]
      init.config.network.localServer.enabled = true
      init.localServer = { state: 'running', port: 42562, urls: ['ws://192.168.1.34:42562/ws'], error: null }
      break
    case 'many': {
      const extra: PeerEntry[] = []
      for (let i = 0; i < 40; i++) {
        extra.push({ id: String(300000000 + i * 7919), alias: i % 3 === 0 ? null : `Equipo ${i + 1}`, name: i % 3 === 0 ? `host-${i}` : null, platform: 'linux', favorite: i % 5 === 0, lastConnectedAt: now - (60 + i) * DAY, online: i % 4 === 0, savedPassword: false, pin: null })
      }
      init.peers = [...init.peers, ...extra]
      break
    }
    default:
      break
  }
  return scenario
}

export const ACCEPT_STATES = ['unknown', 'known', 'keychanged', 'cancelled', 'nocontrol', 'unnamed'] as const

export function acceptScenario(state: string, now: number): AcceptInit {
  const base: AcceptInit = {
    request: {
      sessionId: 'sess-in-1',
      viewer: { id: '218640775', alias: null, name: 'PC-Andrés', platform: 'darwin', appVersion: '0.1.0', fingerprint: '3TPA V6HC 7Q4M K2XD 9FWB' },
      trust: 'new',
      sas: '482 913',
      permissions: { control: true, clipboard: true, files: false },
      controlAvailable: true,
      canRemember: false,
      receivedAt: now - 8_000,
      expiresAt: now + 22_000,
      armedAt: now - 7_000
    },
    state: { sessionId: 'sess-in-1', status: 'pending' }
  }
  const request = base.request
  switch (state) {
    case 'known':
      request.viewer.alias = 'Portátil de Andrés'
      request.trust = 'known'
      request.canRemember = true
      ;(request as typeof request & { lastConnectedAt?: number }).lastConnectedAt = now - 17 * DAY
      break
    case 'keychanged':
      request.viewer.alias = 'Portátil de Andrés'
      request.trust = 'key-changed'
      request.permissions = { control: false, clipboard: false, files: false }
      break
    case 'cancelled':
      base.state = { sessionId: 'sess-in-1', status: 'cancelled' }
      break
    case 'nocontrol':
      request.controlAvailable = false
      request.permissions = { control: false, clipboard: true, files: true }
      break
    case 'unnamed':
      request.viewer.name = null
      break
    case 'fresh':
      // just appeared: the accept button is not armed yet
      request.receivedAt = now
      request.expiresAt = now + 60_000
      request.armedAt = now + 1_000
      break
    default:
      break
  }
  return base
}

export const INDICATOR_STATES = ['expanded', 'viewonly', 'collapsed', 'chat', 'chat-empty', 'reconnecting', 'unknown-peer'] as const

export function indicatorScenario(state: string, now: number): IndicatorInit {
  const init: IndicatorInit = { session: hostSession(now), chat: [], layout: 'expanded', controlAvailable: true }
  switch (state) {
    case 'viewonly':
      init.session.permissions = { control: false, clipboard: false, files: false }
      break
    case 'collapsed':
      init.layout = 'collapsed'
      break
    case 'chat':
      init.layout = 'chat'
      init.chat = [
        { id: 'r1', from: 'remote', text: 'Hola, ya estoy dentro. ¿Dónde está el archivo?', ts: now - 3 * MINUTE },
        { id: 'l1', from: 'local', text: 'En el escritorio, se llama «Presupuesto 2027».', ts: now - 2 * MINUTE },
        { id: 'r2', from: 'remote', text: 'Perfecto, lo abro y te aviso cuando termine.', ts: now - MINUTE }
      ]
      break
    case 'chat-empty':
      init.layout = 'chat'
      break
    case 'reconnecting':
      init.session.phase = 'reconnecting'
      break
    case 'unknown-peer':
      init.session.peer = { ...init.session.peer, alias: null }
      init.session.trust = 'new'
      break
    default:
      break
  }
  return init
}
