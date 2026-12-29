import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createEmitter } from '@shared/emitter'
import type { ServerStatus, SessionSummary } from '@shared/ipc'
import { mainCloseAction, sessionBlockingQuit } from '../lifecycle'
import { createLogger } from '../services/logger'
import { createTray, type TrayBackend } from './index'
import { trayIconFile, trayModel, type TrayAction, type TrayItem } from './model'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const peer = (id: string, alias: string | null = null): SessionSummary['peer'] => ({ id, alias, name: 'pc', platform: 'linux', appVersion: '0.1.0', fingerprint: null })
const hostSession = (phase: 'awaiting-decision' | 'negotiating' | 'connected' | 'reconnecting', alias: string | null = null): SessionSummary => ({
  sessionId: 'h1',
  role: 'host',
  phase,
  peer: peer('123456789', alias),
  trust: 'known',
  mode: 'interactive',
  permissions: { control: true, clipboard: true, files: true },
  connectedAt: 1
})
const viewerSession: SessionSummary = { ...hostSession('connected'), sessionId: 'v1', role: 'viewer', peer: peer('987654321'), viewOnly: false } as SessionSummary

describe('trayModel', () => {
  it('idle and online: open, copy id, pause, settings, quit', () => {
    const model = trayModel({ language: 'es', server: 'online', deviceId: '111222333', incomingPaused: false, sessions: [] })
    expect(model.icon).toBe('idle')
    expect(model.tooltip).toBe('GalmaDesk · listo para recibir conexiones')
    expect(model.items.map((item) => (item.separator ? '-' : item.label))).toEqual([
      'Abrir GalmaDesk',
      'Copiar mi ID (111 222 333)',
      '-',
      'Pausar las conexiones entrantes',
      'Ajustes',
      '-',
      'Salir de GalmaDesk'
    ])
  })

  it('offline: no id entry; paused: offers to resume', () => {
    const model = trayModel({ language: 'en', server: 'connecting', deviceId: '111222333', incomingPaused: true, sessions: [] })
    expect(model.tooltip).toBe('GalmaDesk · no connection to the server')
    const labels = model.items.map((item) => (item.separator ? '-' : item.label))
    expect(labels).not.toContain('Copy my ID (111 222 333)')
    expect(labels).toContain('Resume incoming connections')
    expect(model.items.find((item) => !item.separator && item.action.type === 'set-paused')).toMatchObject({ action: { type: 'set-paused', paused: false } })
  })

  it('a hosted session makes the icon active and adds one disconnect entry per live session', () => {
    const model = trayModel({ language: 'es', server: 'online', deviceId: '111222333', incomingPaused: false, sessions: [hostSession('connected', 'Ana'), viewerSession, hostSession('awaiting-decision')] })
    expect(model.icon).toBe('active')
    expect(model.tooltip).toBe('GalmaDesk · Ana está conectado')
    const disconnects = model.items.filter((item): item is Exclude<TrayItem, { separator: true }> => !item.separator && item.action.type === 'disconnect')
    expect(disconnects.map((item) => [item.label, item.action])).toEqual([
      ['Desconectar a Ana', { type: 'disconnect', sessionId: 'h1' }],
      ['Desconectar a 987 654 321', { type: 'disconnect', sessionId: 'v1' }]
    ])
  })

  it('an outgoing session alone does not make the icon active', () => {
    expect(trayModel({ language: 'es', server: 'online', deviceId: null, incomingPaused: false, sessions: [viewerSession] }).icon).toBe('idle')
  })

  it('icon files per platform', () => {
    expect(trayIconFile('darwin', 'idle', true)).toBe('trayTemplate.png')
    expect(trayIconFile('darwin', 'active', false)).toBe('trayActiveTemplate.png')
    expect(trayIconFile('win32', 'idle', true)).toBe('tray-idle-white-16.png')
    expect(trayIconFile('win32', 'active', false)).toBe('tray-active-color-black-16.png')
    expect(trayIconFile('linux', 'active', true)).toBe('tray-active-color-white-24.png')
  })

  it('every icon the model can ask for exists in resources/tray', async () => {
    const { existsSync } = await import('node:fs')
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      for (const icon of ['idle', 'active'] as const) {
        for (const dark of [true, false]) expect(existsSync(path.join(process.cwd(), 'resources', 'tray', trayIconFile(platform, icon, dark)))).toBe(true)
      }
    }
  })
})

function world(options: { icons?: boolean; hostAvailable?: boolean; createOk?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-tray-test-'))
  dirs.push(dir)
  if (options.icons !== false) for (const name of ['tray-idle-white-24.png', 'tray-active-color-white-24.png']) writeFileSync(path.join(dir, name), 'x')
  const sessionEvents = createEmitter<{ changed: [SessionSummary[]]; connected: [SessionSummary]; permissions: [SessionSummary]; ended: [SessionSummary, never]; incomingPaused: [boolean] }>()
  const signalingEvents = createEmitter<{ status: [ServerStatus]; registered: [never]; relay: [never]; relayError: [never]; presence: [never, never] }>()
  const state = { sessions: [] as SessionSummary[], paused: false, server: 'online' as ServerStatus['state'] }
  const calls: string[] = []
  let menu: { items: readonly TrayItem[]; run: (action: TrayAction) => void } | null = null
  let click: (() => void) | null = null
  const backend: TrayBackend = {
    create(icon, onClick) {
      calls.push(`create ${path.basename(icon)}`)
      click = onClick
      return options.createOk !== false
    },
    setIcon: (icon) => void calls.push(`icon ${path.basename(icon)}`),
    setTooltip: (text) => void calls.push(`tooltip ${text}`),
    setMenu(items, run) {
      menu = { items, run }
    },
    destroy: () => void calls.push('destroy')
  }
  const windows = { showMain: vi.fn() }
  const end = vi.fn()
  const setIncomingPaused = vi.fn((paused: boolean) => {
    state.paused = paused
    sessionEvents.emit('incomingPaused', paused)
  })
  const copyText = vi.fn()
  const quit = vi.fn()
  const tray = createTray({
    platform: 'linux',
    log: createLogger({ dir: null, stderr: false }),
    iconDirs: [path.join(dir, 'missing'), dir],
    hostAvailable: options.hostAvailable ?? true,
    language: () => 'es',
    darkPanel: () => true,
    windows,
    sessions: { list: () => state.sessions, end, setIncomingPaused, get incomingPaused() { return state.paused }, on: sessionEvents.on as never },
    signaling: { get status() { return { state: state.server } as ServerStatus }, deviceId: '111222333', on: signalingEvents.on as never },
    copyText,
    quit,
    backend
  })
  const act = (type: TrayAction['type']): void => {
    const item = menu?.items.find((entry) => !entry.separator && entry.action.type === type)
    if (!item || item.separator) throw new Error(`no menu entry ${type}`)
    menu?.run(item.action)
  }
  return { tray, calls, state, sessionEvents, signalingEvents, windows, end, setIncomingPaused, copyText, quit, act, click: () => click?.(), labels: () => (menu?.items ?? []).map((item) => (item.separator ? '-' : item.label)) }
}

describe('createTray', () => {
  it('is not available without icon files, without a tray host, or when the OS refuses', () => {
    expect(world({ icons: false }).tray.available).toBe(false)
    expect(world({ hostAvailable: false }).tray.available).toBe(false)
    expect(world({ createOk: false }).tray.available).toBe(false)
  })

  it('menu actions reach the services; the menu and the icon follow the state', () => {
    const w = world()
    expect(w.tray.available).toBe(true)
    expect(w.calls[0]).toBe('create tray-idle-white-24.png')
    w.click()
    w.act('open')
    expect(w.windows.showMain).toHaveBeenCalledTimes(2)
    w.act('settings')
    expect(w.windows.showMain).toHaveBeenLastCalledWith({ view: 'settings', section: 'general' })
    w.act('copy-id')
    expect(w.copyText).toHaveBeenCalledWith('111222333')
    w.act('set-paused')
    expect(w.setIncomingPaused).toHaveBeenCalledWith(true)
    expect(w.labels()).toContain('Reanudar las conexiones entrantes')

    w.state.sessions = [hostSession('connected', 'Ana')]
    w.sessionEvents.emit('changed', w.state.sessions)
    expect(w.calls).toContain('icon tray-active-color-white-24.png')
    expect(w.calls).toContain('tooltip GalmaDesk · Ana está conectado')
    w.act('disconnect')
    expect(w.end).toHaveBeenCalledWith('h1')

    w.state.sessions = []
    w.sessionEvents.emit('changed', [])
    expect(w.calls.at(-2)).toBe('icon tray-idle-white-24.png')
    w.act('quit')
    expect(w.quit).toHaveBeenCalledTimes(1)
    w.tray.destroy()
    expect(w.calls.at(-1)).toBe('destroy')
    expect(w.tray.available).toBe(false)
  })
})

describe('lifecycle decisions', () => {
  it('the main window is hidden only with the tray setting AND a tray', () => {
    expect(mainCloseAction('tray', true)).toBe('hide')
    expect(mainCloseAction('tray', false)).toBe('quit')
    expect(mainCloseAction('quit', true)).toBe('quit')
  })

  it('quitting asks only while a session is negotiating, connected or reconnecting', () => {
    expect(sessionBlockingQuit([])).toBeNull()
    expect(sessionBlockingQuit([hostSession('awaiting-decision')])).toBeNull()
    expect(sessionBlockingQuit([hostSession('awaiting-decision'), viewerSession])?.sessionId).toBe('v1')
    expect(sessionBlockingQuit([hostSession('reconnecting')])?.sessionId).toBe('h1')
  })
})
