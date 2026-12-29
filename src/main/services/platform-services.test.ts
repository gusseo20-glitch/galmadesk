import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEmitter } from '@shared/emitter'
import type { IpcEventChannel, SessionOutcome, SessionSummary, WindowRole } from '@shared/ipc'
import type { Permissions } from '@shared/protocol'
import type { Rectangle } from 'electron'
import type { DisplayEvent, RawDisplay, ScreenLike } from '../displays'
import type { InjectorBackend, InputInjector } from '../input'
import { createFakeIpc } from '../ipc/testing'
import { registerPlatformIpc } from '../ipc/platform'
import { createPlatformServices, grantFile, type PlatformDeps } from './platform-services'
import type { Logger, MainContext, RuntimeEnv, WindowInfo } from './types'

type SessionEvents = { changed: [SessionSummary[]]; connected: [SessionSummary]; permissions: [SessionSummary]; ended: [SessionSummary, SessionOutcome]; incomingPaused: [boolean] }
type WindowEvents = { closed: [WindowInfo]; focus: [WindowInfo, boolean] }

const PERMS: Permissions = { control: true, clipboard: true, files: true }
const ENDED: SessionOutcome = { kind: 'ended', reason: 'hangup', by: 'local' }

function hostSession(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 'h1', role: 'host', phase: 'connected', peer: { id: '123456789', alias: null, name: null, platform: 'linux', appVersion: null, fingerprint: null },
    trust: 'known', mode: 'interactive', permissions: { ...PERMS }, connectedAt: 1, ...over
  } as SessionSummary
}
function viewerSession(over: Partial<SessionSummary> = {}): SessionSummary {
  return { ...hostSession(), sessionId: 'v1', role: 'viewer', viewOnly: false, ...over } as SessionSummary
}

function recordingInjector() {
  const calls: unknown[][] = []
  const backend = { name: 'fake' } as unknown as InjectorBackend
  const injector: InputInjector = {
    backendName: 'fake', backend,
    moveTo: (x, y) => { calls.push(['move', x, y]) },
    button: (button, down) => { calls.push(['button', button, down]); return true },
    scroll: (dx, dy) => { calls.push(['scroll', dx, dy]) },
    key: (code, down) => { calls.push(['key', code, down]); return true },
    typeText: async (text) => { calls.push(['text', text]); return { typed: text.length, skipped: 0 } },
    releaseAll: () => { calls.push(['releaseAll']) },
    displaysChanged: () => { calls.push(['displaysChanged']) },
    close: () => { calls.push(['close']) }
  }
  return { injector, calls }
}

function fakeScreen(displays: RawDisplay[]) {
  const listeners = new Map<DisplayEvent, Set<() => void>>()
  const state = { displays }
  const screen: ScreenLike = {
    getAllDisplays: () => state.displays,
    getPrimaryDisplay: () => state.displays[0]!,
    on: (event, listener) => { (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(listener) },
    removeListener: (event, listener) => { listeners.get(event)?.delete(listener) }
  }
  return { screen, state, emit: (event: DisplayEvent) => { for (const l of [...(listeners.get(event) ?? [])]) l() } }
}

const display = (id: number, x: number, width = 1000, height = 500): RawDisplay => ({ id, label: '', bounds: { x, y: 0, width, height }, scaleFactor: 1, nativeOrigin: { x, y: 0 } })

async function setup(options: { env?: Partial<RuntimeEnv>; deps?: Partial<PlatformDeps>; injector?: InputInjector | null } = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'gd-platform-'))
  const sessions = new Map<string, SessionSummary>()
  const sessionEvents = createEmitter<SessionEvents>()
  const windowEvents = createEmitter<WindowEvents>()
  const sent: { role: WindowRole; sessionId: string | undefined; channel: IpcEventChannel; arg: unknown }[] = []
  const logs: { level: string; message: string; meta: unknown }[] = []
  const makeLog = (): Logger => ({
    debug: (message, meta) => { logs.push({ level: 'debug', message, meta }) },
    info: (message, meta) => { logs.push({ level: 'info', message, meta }) },
    warn: (message, meta) => { logs.push({ level: 'warn', message, meta }) },
    error: (message, meta) => { logs.push({ level: 'error', message, meta }) },
    child: () => makeLog()
  })
  const win = { visible: [] as Rectangle[], anyFocused: false, focused: new Set<string>() }
  const notifications: unknown[] = []
  const env: RuntimeEnv = {
    platform: 'linux', appVersion: '0', isPackaged: false, e2e: false, userDataDir: path.join(tmp, 'user'), logsDir: path.join(tmp, 'logs'),
    downloadsDir: path.join(tmp, 'Downloads', 'GalmaDesk'), hostname: 'h', serverUrlOverride: null, buildDefaultServer: '', languageOverride: null,
    inputBackend: 'auto', devServerUrl: null, sessionType: 'x11', startHidden: false, ...options.env
  }
  const ipc = createFakeIpc()
  const ctx = {
    env, log: makeLog(), ipc,
    notifier: { show: (n: unknown) => { notifications.push(n) } },
    sessions: { on: sessionEvents.on, once: sessionEvents.once, off: sessionEvents.off, get: (id: string) => sessions.get(id) ?? null, list: () => [...sessions.values()] },
    windows: {
      on: windowEvents.on, once: windowEvents.once, off: windowEvents.off,
      visibleBounds: () => win.visible, anyFocused: () => win.anyFocused,
      isFocused: (target: { role: WindowRole; sessionId?: string }) => win.focused.has(`${target.role}:${target.sessionId ?? ''}`),
      send: (target: { role: WindowRole; sessionId?: string }, channel: IpcEventChannel, arg: unknown) => { sent.push({ role: target.role, sessionId: target.sessionId, channel, arg }); return true },
      infoOf: () => null
    }
  } as unknown as MainContext
  const rec = recordingInjector()
  const scr = fakeScreen([display(1, 0), display(2, 1000)])
  const clip = { text: 'baseline' }
  const power = { ids: new Set<number>(), next: 1 }
  const intervals = new Map<number, () => void>()
  let nextInterval = 1
  let exit: (() => void) | null = null
  const run = vi.fn(async (_file: string, _args: readonly string[]) => true)
  const createInjector = vi.fn((): InputInjector => {
    if (options.injector === null) throw new Error('no backend')
    return options.injector ?? rec.injector
  })
  const deps: Partial<PlatformDeps> = {
    screen: scr.screen,
    desktopCapturer: { getSources: vi.fn(async () => [{ id: 'screen:0:0', display_id: '1', name: 'a' }, { id: 'screen:1:0', display_id: '2', name: 'b' }, { id: 'window:9:0', display_id: '', name: 'w' }] as never) },
    systemPreferences: null,
    shell: { openExternal: vi.fn(async () => undefined), showItemInFolder: vi.fn() },
    clipboard: { readText: vi.fn(async () => clip.text), writeText: vi.fn(async (text: string) => { clip.text = text }) },
    powerSaveBlocker: { start: () => { const id = power.next++; power.ids.add(id); return id }, stop: (id) => power.ids.delete(id), isStarted: (id) => power.ids.has(id) },
    pickFiles: vi.fn(async () => []),
    createInjector,
    run,
    fileExists: () => false,
    homedir: () => tmp,
    onAppExit: (listener) => { exit = listener },
    setInterval: (fn) => { const id = nextInterval++; intervals.set(id, fn); return id },
    clearInterval: (handle) => { intervals.delete(handle as number) },
    ...options.deps
  }
  const handle = createPlatformServices(ctx, deps)
  Object.assign(ctx, handle.services)
  registerPlatformIpc(ctx)
  handle.start()
  /** Lets queued clipboard and file-system work finish. */
  const tick = (): Promise<void> => new Promise<void>((r) => setTimeout(r, 30))
  return {
    tmp, ctx, env, handle, ipc, sessions, sent, logs, win, notifications, rec, scr, clip, power, intervals, run, createInjector, deps, tick,
    connect(session: SessionSummary) { sessions.set(session.sessionId, session); sessionEvents.emit('connected', session); sessionEvents.emit('changed', [...sessions.values()]) },
    update(session: SessionSummary, event: 'permissions' | 'changed' = 'changed') { sessions.set(session.sessionId, session); if (event === 'permissions') sessionEvents.emit('permissions', session); sessionEvents.emit('changed', [...sessions.values()]) },
    end(sessionId: string) { const s = sessions.get(sessionId)!; sessionEvents.emit('ended', s, ENDED); sessions.delete(sessionId); sessionEvents.emit('changed', [...sessions.values()]) },
    windowEvents,
    exit: () => exit?.(),
    pollClipboard: async () => { for (const fn of [...intervals.values()]) fn(); await tick() }
  }
}

let cleanup: string[] = []
const make: typeof setup = async (options) => { const t = await setup(options); cleanup.push(t.tmp); return t }
beforeEach(() => { cleanup = [] })
afterEach(async () => { for (const dir of cleanup) await rm(dir, { recursive: true, force: true }) })

describe('createPlatformServices', () => {
  it('registers every M4 channel exactly once and creates all six services', async () => {
    const t = await make()
    expect(Object.keys(t.handle.services).sort()).toEqual(['capability', 'clipboard', 'displays', 'files', 'input', 'power'])
    const mine = ['system:openOsPermission', 'host:selectDisplay', 'files:pick', 'files:showInFolder', 'files:list', 'files:openRead', 'files:read', 'files:closeRead', 'files:openWrite', 'files:write', 'files:closeWrite', 'files:abort', 'files:grant', 'session:clipboard', 'host:input', 'host:action']
    for (const channel of mine) expect(t.ipc.missing(), channel).not.toContain(channel)
  })

  it('does not touch the injector, the clipboard or other modules while it is created', async () => {
    const t = await make()
    expect(t.createInjector).not.toHaveBeenCalled()
    expect(t.deps.clipboard?.readText).not.toHaveBeenCalled()
  })
})

describe('capability service', () => {
  it('X11 with a backend: hosting ok, control available, capability tokens', async () => {
    const t = await make()
    expect(t.ctx.capability.get()).toEqual({ hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' })
    expect(t.ctx.capability.controlAvailable()).toBe(true)
    expect(t.ctx.input.capabilities()).toEqual(['input', 'action:ctrl-alt-del'])
    expect(t.createInjector).toHaveBeenCalledTimes(1)
    expect(t.createInjector).toHaveBeenCalledWith(expect.objectContaining({ backend: 'auto' }))
  })

  it('Wayland: cannot host, never loads a backend, no capability tokens', async () => {
    const t = await make({ env: { sessionType: 'wayland' } })
    expect(t.ctx.capability.get()).toEqual({ hosting: 'wayland-unsupported', screenCapture: 'granted', inputControl: 'unavailable' })
    expect(t.ctx.input.capabilities()).toEqual([])
    expect(t.createInjector).not.toHaveBeenCalled()
  })

  it('no backend: view only', async () => {
    const t = await make({ injector: null })
    expect(t.ctx.capability.get().inputControl).toBe('unavailable')
    expect(t.ctx.capability.controlAvailable()).toBe(false)
    t.connect(hostSession())
    t.ctx.input.handle('h1', [{ t: 'k', code: 'KeyA', down: true, mods: 0 }])
    expect(t.rec.calls).toEqual([])
  })

  it('macOS: follows the permissions and emits `changed` on refresh (window focus)', async () => {
    const mac = { trusted: false, screen: 'denied' }
    const t = await make({ env: { platform: 'darwin', sessionType: 'other' }, deps: { systemPreferences: { getMediaAccessStatus: () => mac.screen, isTrustedAccessibilityClient: () => mac.trusted } } })
    const changes: unknown[] = []
    t.ctx.capability.on('changed', (c) => changes.push(c))
    expect(t.ctx.capability.get()).toEqual({ hosting: 'ok', screenCapture: 'denied', inputControl: 'denied' })
    expect(t.ctx.input.capabilities()).toEqual([])
    mac.trusted = true
    mac.screen = 'granted'
    t.windowEvents.emit('focus', { role: 'main', sessionId: null, webContentsId: 1 }, true)
    expect(changes).toEqual([{ hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' }])
    t.ctx.capability.refresh()
    expect(changes).toHaveLength(1)
    expect(t.ctx.input.capabilities()).toEqual(['input'])
  })

  it('openOsSettings: deep link on macOS, nothing elsewhere, nothing under E2E', async () => {
    const linux = await make()
    await linux.ipc.invoke({ role: 'main' }, 'system:openOsPermission', { permission: 'accessibility' })
    expect(linux.deps.shell?.openExternal).not.toHaveBeenCalled()
    const mac = await make({ env: { platform: 'darwin', sessionType: 'other' } })
    await mac.ipc.invoke({ role: 'main' }, 'system:openOsPermission', { permission: 'screen-recording' })
    expect(mac.deps.shell?.openExternal).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    const e2e = await make({ env: { platform: 'darwin', sessionType: 'other', e2e: true } })
    await e2e.ipc.invoke({ role: 'main' }, 'system:openOsPermission', { permission: 'accessibility' })
    expect(e2e.deps.shell?.openExternal).not.toHaveBeenCalled()
    await expect(linux.ipc.invoke({ role: 'viewer', sessionId: 'v1' }, 'system:openOsPermission', { permission: 'accessibility' })).rejects.toThrow(/not allowed/)
  })
})

describe('display service', () => {
  it('lists, selects per session and answers host:selectDisplay', async () => {
    const t = await make()
    expect(t.ctx.displays.list().map((d) => [d.id, d.primary])).toEqual([['1', true], ['2', false]])
    t.connect(hostSession())
    expect(t.ctx.displays.current('h1')).toBe('1')
    expect(await t.ipc.invoke({ role: 'host', sessionId: 'h1' }, 'host:selectDisplay', { id: '2' })).toEqual({ ok: true, displays: t.ctx.displays.list(), current: '2' })
    expect(await t.ipc.invoke({ role: 'host', sessionId: 'h1' }, 'host:selectDisplay', { id: '7' })).toEqual({ ok: false })
    expect(await t.ipc.invoke({ role: 'host', sessionId: 'unknown' }, 'host:selectDisplay', { id: '2' })).toEqual({ ok: false })
    expect(await t.ipc.invoke({ role: 'host' }, 'host:selectDisplay', { id: '2' })).toEqual({ ok: false })
    expect(t.ctx.displays.current('h1')).toBe('2')
  })

  it('captureSource asks for screens only and matches the selected display', async () => {
    const t = await make()
    t.connect(hostSession())
    expect((await t.ctx.displays.captureSource('h1'))?.id).toBe('screen:0:0')
    t.ctx.displays.select('h1', '2')
    expect((await t.ctx.displays.captureSource('h1'))?.id).toBe('screen:1:0')
    expect(t.deps.desktopCapturer?.getSources).toHaveBeenCalledWith({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
  })

  it('captureSource is null when nothing matches or the capturer fails', async () => {
    const t = await make({ deps: { desktopCapturer: { getSources: vi.fn(async () => [{ id: 'screen:5:0', display_id: '99', name: '' }] as never) } } })
    expect(await t.ctx.displays.captureSource('h1')).toBeNull()
    const broken = await make({ deps: { desktopCapturer: { getSources: vi.fn(async () => { throw new Error('x') }) } } })
    expect(await broken.ctx.displays.captureSource('h1')).toBeNull()
  })

  it('an OS display change is announced to the host window, falls back to the primary display and reaches the injector', async () => {
    const t = await make()
    const lists: unknown[] = []
    t.ctx.displays.on('changed', (list) => lists.push(list.map((d) => d.id)))
    t.connect(hostSession())
    t.ctx.capability.get() // loads the injector
    t.ctx.displays.select('h1', '2')
    t.scr.state.displays = [display(1, 0)]
    t.scr.emit('display-removed')
    expect(lists).toEqual([['1']])
    expect(t.sent).toEqual([{ role: 'host', sessionId: 'h1', channel: 'session:command', arg: { cmd: 'displays', sessionId: 'h1', list: t.ctx.displays.list(), current: '1' } }])
    expect(t.rec.calls).toContainEqual(['displaysChanged'])
    t.end('h1')
    t.scr.state.displays = [display(1, 0), display(3, 1000)]
    t.scr.emit('display-added')
    expect(t.sent).toHaveLength(1) // the ended session is no longer told
  })
})

describe('input service', () => {
  const move = { t: 'm', d: '1', x: 0.5, y: 0.5 } as const
  const keyDown = { t: 'k', code: 'KeyA', down: true, mods: 0 } as const
  const keyUp = { t: 'k', code: 'KeyA', down: false, mods: 0 } as const

  it('injects for a connected host session with control, mapped to the captured display', async () => {
    const t = await make()
    t.connect(hostSession())
    expect(t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:input', [move, { t: 'b', d: '1', x: 0, y: 0, b: 0, down: true }, keyDown])).toBe(true)
    expect(t.rec.calls).toEqual([['move', 500, 250], ['move', 0, 0], ['button', 'left', true], ['key', 'KeyA', true]])
    t.ctx.displays.select('h1', '2')
    t.rec.calls.length = 0
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:input', [move, { t: 'm', d: '2', x: 0, y: 0 }])
    expect(t.rec.calls).toEqual([['move', 1000, 0]]) // display 1 is no longer the captured one
  })

  it('drops everything unless host + connected + control + injectable', async () => {
    const t = await make()
    t.ipc.emit({ role: 'host', sessionId: 'nope' }, 'host:input', [move])
    t.connect(viewerSession())
    t.ipc.emit({ role: 'host', sessionId: 'v1' }, 'host:input', [move])
    t.connect(hostSession({ phase: 'negotiating' } as never))
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:input', [move])
    t.update(hostSession({ permissions: { ...PERMS, control: false } }))
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:input', [move, keyDown])
    expect(t.ipc.emit({ role: 'viewer', sessionId: 'h1' }, 'host:input', [move])).toBe(false) // wrong role
    expect(t.ipc.emit({ role: 'host' }, 'host:input', [move])).toBe(true) // no session: ignored
    expect(t.rec.calls).toEqual([])
  })

  it('own-window guards: pointer inside a GalmaDesk window and keys while one is focused are dropped', async () => {
    const t = await make()
    t.connect(hostSession())
    t.win.visible = [{ x: 400, y: 200, width: 200, height: 100 }]
    t.ctx.input.handle('h1', [move, { t: 'b', d: '1', x: 0.5, y: 0.5, b: 0, down: true }, { t: 'w', d: '1', x: 0.5, y: 0.5, dx: 0, dy: 100 }])
    expect(t.rec.calls).toEqual([])
    t.win.anyFocused = true
    t.ctx.input.handle('h1', [keyDown, { t: 'x', s: 'hola' }])
    t.ctx.input.action('h1', 'ctrl-alt-del')
    expect(t.rec.calls).toEqual([])
  })

  it('S3: a release is never dropped by the guards (button-up without moving, key-up while focused)', async () => {
    const t = await make()
    t.connect(hostSession())
    t.ctx.input.handle('h1', [{ t: 'b', d: '1', x: 0.1, y: 0.1, b: 0, down: true }, keyDown])
    t.rec.calls.length = 0
    t.win.visible = [{ x: 0, y: 0, width: 1000, height: 500 }]
    t.win.anyFocused = true
    t.ctx.input.handle('h1', [{ t: 'b', d: '1', x: 0.5, y: 0.5, b: 0, down: false }, keyUp])
    expect(t.rec.calls).toEqual([['button', 'left', false], ['key', 'KeyA', false]])
    t.rec.calls.length = 0
    t.ctx.input.handle('h1', [{ t: 'b', d: '1', x: 0.5, y: 0.5, b: 0, down: false }, keyUp]) // nothing held any more
    expect(t.rec.calls).toEqual([])
  })

  it('releases held input on {t:r}, control revoked, leaving connected, host window gone and session end', async () => {
    const t = await make()
    const hold = (): void => { t.ctx.input.handle('h1', [keyDown, { t: 'b', d: '1', x: 0, y: 0, b: 2, down: true }]); t.rec.calls.length = 0 }
    const released = [['button', 'right', false], ['key', 'KeyA', false]]
    t.connect(hostSession())
    hold()
    t.ctx.input.handle('h1', [{ t: 'r' }])
    expect(t.rec.calls).toEqual(released)
    hold()
    t.update(hostSession({ permissions: { ...PERMS, control: false } }), 'permissions')
    expect(t.rec.calls).toEqual(released)
    t.update(hostSession(), 'permissions')
    hold()
    t.update(hostSession({ phase: 'reconnecting' } as never))
    expect(t.rec.calls).toEqual(released)
    t.update(hostSession())
    hold()
    t.windowEvents.emit('closed', { role: 'host', sessionId: 'h1', webContentsId: 3 })
    expect(t.rec.calls).toEqual(released)
    hold()
    t.end('h1')
    expect(t.rec.calls).toEqual(released)
    t.ctx.input.releaseAll('h1')
    expect(t.rec.calls).toEqual(released) // idempotent
  })

  it('dispose (app exit) releases everything, closes the backend and injects nothing afterwards', async () => {
    const t = await make()
    t.connect(hostSession())
    t.ctx.input.handle('h1', [keyDown])
    t.rec.calls.length = 0
    t.exit()
    expect(t.rec.calls).toEqual([['key', 'KeyA', false], ['close']])
    t.ctx.input.handle('h1', [keyDown])
    t.ctx.input.dispose()
    expect(t.rec.calls).toHaveLength(2)
    expect(t.ctx.input.capabilities()).toEqual([])
  })

  it('sweeps stuck keys periodically only while something is held', async () => {
    const t = await make()
    t.connect(hostSession())
    const before = t.intervals.size
    t.ctx.input.handle('h1', [keyDown])
    expect(t.intervals.size).toBe(before + 1)
    t.ctx.input.handle('h1', [keyUp])
    for (const fn of [...t.intervals.values()]) fn()
    await t.tick()
    expect(t.intervals.size).toBe(before)
  })

  it('actions: ctrl-alt-del on Linux as a chord, lock through the session manager when present', async () => {
    const t = await make({ deps: { fileExists: (p) => p === '/usr/bin/loginctl' } })
    expect(t.ctx.input.capabilities()).toEqual(['input', 'action:ctrl-alt-del', 'action:lock'])
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:action', { name: 'lock' })
    expect(t.run).not.toHaveBeenCalled() // no such session
    t.connect(hostSession())
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:action', { name: 'ctrl-alt-del' })
    expect(t.rec.calls).toEqual([['key', 'ControlLeft', true], ['key', 'AltLeft', true], ['key', 'Delete', true], ['key', 'Delete', false], ['key', 'AltLeft', false], ['key', 'ControlLeft', false]])
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:action', { name: 'lock' })
    expect(t.run).toHaveBeenCalledWith('loginctl', ['lock-session'])
    t.update(hostSession({ permissions: { ...PERMS, control: false } }), 'permissions')
    t.run.mockClear()
    t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'host:action', { name: 'lock' })
    expect(t.run).not.toHaveBeenCalled()
  })

  it('actions per platform: Windows offers lock only, macOS none', async () => {
    const win = await make({ env: { platform: 'win32', sessionType: 'other' } })
    expect(win.ctx.input.capabilities()).toEqual(['input', 'action:lock'])
    win.connect(hostSession())
    win.ctx.input.action('h1', 'ctrl-alt-del')
    expect(win.rec.calls).toEqual([])
    win.ctx.input.action('h1', 'lock')
    expect(win.run).toHaveBeenCalledWith('rundll32.exe', ['user32.dll,LockWorkStation'])
    const mac = await make({ env: { platform: 'darwin', sessionType: 'other' }, deps: { systemPreferences: { getMediaAccessStatus: () => 'granted', isTrustedAccessibilityClient: () => true } } })
    expect(mac.ctx.input.capabilities()).toEqual(['input'])
  })
})

describe('clipboard service', () => {
  it('polls only while a connected session has the clipboard permission; the baseline is not sent', async () => {
    const t = await make()
    expect(t.intervals.size).toBe(0)
    t.connect(hostSession({ permissions: { ...PERMS, clipboard: false } }))
    expect(t.intervals.size).toBe(0)
    expect(t.deps.clipboard?.readText).not.toHaveBeenCalled()
    t.update(hostSession(), 'permissions')
    expect(t.intervals.size).toBe(1)
    await t.pollClipboard()
    expect(t.sent).toEqual([])
    t.clip.text = 'copied on the host'
    await t.pollClipboard()
    await t.pollClipboard()
    expect(t.sent).toEqual([{ role: 'host', sessionId: 'h1', channel: 'session:command', arg: { cmd: 'clipboard', sessionId: 'h1', text: 'copied on the host' } }])
    t.update(hostSession({ permissions: { ...PERMS, clipboard: false } }), 'permissions')
    expect(t.intervals.size).toBe(0)
    t.update(hostSession(), 'permissions')
    t.update(hostSession({ phase: 'reconnecting' } as never))
    expect(t.intervals.size).toBe(0)
    t.update(hostSession())
    t.end('h1')
    expect(t.intervals.size).toBe(0)
  })

  it('session:clipboard writes the text and never echoes it back', async () => {
    const t = await make()
    t.connect(hostSession())
    await t.tick()
    expect(t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'session:clipboard', { text: 'from the viewer' })).toBe(true)
    await t.tick()
    expect(t.clip.text).toBe('from the viewer')
    await t.pollClipboard()
    expect(t.sent).toEqual([])
  })

  it('refuses remote text without the permission, for unknown sessions and above 1 MiB', async () => {
    const t = await make()
    t.connect(hostSession({ permissions: { ...PERMS, clipboard: false } }))
    t.ctx.clipboard.applyRemote('h1', 'x')
    t.ctx.clipboard.applyRemote('nope', 'x')
    t.update(hostSession(), 'permissions')
    await t.tick()
    t.ctx.clipboard.applyRemote('h1', 'é'.repeat(600_000)) // 1.2 MB of UTF-8, under the character limit
    await t.tick()
    expect(t.clip.text).toBe('baseline')
    expect(t.deps.clipboard?.writeText).not.toHaveBeenCalled()
  })

  it('viewer: sends only while its window is focused, and once on focus gain', async () => {
    const t = await make()
    t.connect(viewerSession())
    await t.tick()
    t.clip.text = 'copied elsewhere'
    await t.pollClipboard()
    expect(t.sent).toEqual([])
    t.windowEvents.emit('focus', { role: 'viewer', sessionId: 'v1', webContentsId: 5 }, true)
    await t.tick()
    expect(t.sent).toEqual([{ role: 'viewer', sessionId: 'v1', channel: 'session:command', arg: { cmd: 'clipboard', sessionId: 'v1', text: 'copied elsewhere' } }])
    t.windowEvents.emit('focus', { role: 'viewer', sessionId: 'v1', webContentsId: 5 }, false)
    t.windowEvents.emit('focus', { role: 'viewer', sessionId: 'v1', webContentsId: 5 }, true)
    await t.tick()
    expect(t.sent).toHaveLength(1)
  })

  it('readText / writeText use the asynchronous clipboard', async () => {
    const t = await make()
    await t.ctx.clipboard.writeText('abc')
    expect(await t.ctx.clipboard.readText()).toBe('abc')
  })
})

describe('file service', () => {
  it('receives a file on the host: .part, verified, notified, revealed', async () => {
    const t = await make()
    t.connect(hostSession())
    const host = { role: 'host', sessionId: 'h1' } as const
    const data = new Uint8Array([1, 2, 3, 4])
    expect(await t.ipc.invoke(host, 'files:openWrite', { id: 1, name: '../evil\u202E.txt', size: 4 })).toEqual({ ok: true })
    expect(await readdir(t.env.downloadsDir)).toEqual(['evil.txt.part'])
    expect(await t.ipc.invoke(host, 'files:write', { id: 1, data })).toEqual({ ok: true, received: 4 })
    const { createHash } = await import('node:crypto')
    const sha256 = createHash('sha256').update(data).digest('base64url')
    expect(await t.ipc.invoke(host, 'files:closeWrite', { id: 1, sha256 })).toEqual({ ok: true, name: 'evil.txt' })
    expect(await readdir(t.env.downloadsDir)).toEqual(['evil.txt'])
    expect(t.notifications).toEqual([{ kind: 'file-received', name: 'evil.txt' }])
    t.ctx.files.showInFolder('h1', 1)
    expect(t.deps.shell?.showItemInFolder).toHaveBeenCalledWith(path.join(t.env.downloadsDir, 'evil.txt'))
    t.ctx.files.showInFolder('h1', 2)
    expect(t.deps.shell?.showItemInFolder).toHaveBeenCalledTimes(1)
  })

  it('host: everything needs the files permission; revoking it deletes partial files', async () => {
    const t = await make()
    t.connect(hostSession())
    const host = { role: 'host', sessionId: 'h1' } as const
    expect(await t.ipc.invoke(host, 'files:openWrite', { id: 1, name: 'a.bin', size: 10 })).toEqual({ ok: true })
    t.update(hostSession({ permissions: { ...PERMS, files: false } }), 'permissions')
    await t.tick()
    expect(await readdir(t.env.downloadsDir)).toEqual([])
    expect(await t.ipc.invoke(host, 'files:openWrite', { id: 3, name: 'a.bin', size: 10 })).toEqual({ ok: false, reason: 'not-permitted' })
    expect(await t.ipc.invoke(host, 'files:list', { path: null })).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.ipc.invoke(host, 'files:openRead', { id: 2, path: '/etc/hostname' })).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.ipc.invoke(host, 'files:write', { id: 1, data: new Uint8Array(1) })).toEqual({ ok: false, error: 'io-error' })
  })

  it('ending the session and files:abort clean up', async () => {
    const t = await make()
    t.connect(hostSession())
    const host = { role: 'host', sessionId: 'h1' } as const
    await t.ipc.invoke(host, 'files:openWrite', { id: 1, name: 'a.bin', size: 10 })
    await t.ipc.invoke(host, 'files:openWrite', { id: 3, name: 'b.bin', size: 10 })
    expect(t.ipc.emit(host, 'files:abort', { id: 1 })).toBe(true)
    await t.tick()
    expect(await readdir(t.env.downloadsDir)).toEqual(['b.bin.part'])
    t.end('h1')
    await t.tick()
    expect(await readdir(t.env.downloadsDir)).toEqual([])
  })

  it('A5: a viewer window reads only files its user chose (dialog or drop), and only while connected', async () => {
    const t = await make()
    const chosen = path.join(t.tmp, 'chosen.txt')
    const dropped = path.join(t.tmp, 'dropped.txt')
    const secret = path.join(t.tmp, 'secret.txt')
    for (const file of [chosen, dropped, secret]) await writeFile(file, 'hello')
    const viewer = { role: 'viewer', sessionId: 'v1' } as const
    t.connect(viewerSession())
    ;(t.deps.pickFiles as ReturnType<typeof vi.fn>).mockResolvedValueOnce([chosen, path.join(t.tmp, 'missing'), t.tmp])
    expect(await t.ipc.invoke(viewer, 'files:pick')).toEqual([{ path: chosen, name: 'chosen.txt', size: 5 }])
    expect(await t.ipc.invoke(viewer, 'files:openRead', { id: 1, path: secret })).toEqual({ ok: false, error: 'access-denied' })
    expect(await t.ipc.invoke(viewer, 'files:openRead', { id: 1, path: chosen })).toEqual({ ok: true, name: 'chosen.txt', size: 5 })
    expect(await t.ipc.invoke(viewer, 'files:openRead', { id: 3, path: dropped })).toEqual({ ok: false, error: 'access-denied' })
    expect(t.ipc.emit(viewer, 'files:grant', { path: dropped })).toBe(true)
    await t.tick()
    expect(await t.ipc.invoke(viewer, 'files:openRead', { id: 3, path: dropped })).toEqual({ ok: true, name: 'dropped.txt', size: 5 })
    const block = await t.ipc.invoke(viewer, 'files:read', { id: 3, offset: 0, length: 1024 })
    expect(block.ok && Buffer.from(block.data).toString()).toBe('hello')
    const closed = await t.ipc.invoke(viewer, 'files:closeRead', { id: 3 })
    expect(closed.ok).toBe(true)
    // not connected any more: refused even for a granted path
    t.update(viewerSession({ phase: 'reconnecting' } as never))
    expect(await t.ipc.invoke(viewer, 'files:openRead', { id: 5, path: chosen })).toEqual({ ok: false, error: 'access-denied' })
    // grants are per session and die with it
    t.update(viewerSession())
    t.connect(viewerSession({ sessionId: 'v2' }))
    expect(await t.ipc.invoke({ role: 'viewer', sessionId: 'v2' }, 'files:openRead', { id: 1, path: chosen })).toEqual({ ok: false, error: 'access-denied' })
    t.end('v1')
    t.connect(viewerSession())
    expect(await t.ipc.invoke(viewer, 'files:openRead', { id: 7, path: chosen })).toEqual({ ok: false, error: 'access-denied' })
  })

  it('A5: files:grant is refused from the host engine and for host sessions', async () => {
    const t = await make()
    const file = path.join(t.tmp, 'f.txt')
    await writeFile(file, 'x')
    t.connect(hostSession())
    expect(t.ipc.emit({ role: 'host', sessionId: 'h1' }, 'files:grant', { path: file })).toBe(false)
    expect(await grantFile(t.ctx.files, 'h1', file)).toBe(false)
    expect(await grantFile({} as never, 'h1', file)).toBe(false)
  })

  it('files:pick under E2E reads e2e-pick.json and shows no dialog; host sessions get nothing', async () => {
    const t = await make({ env: { e2e: true } })
    const file = path.join(t.tmp, 'picked.bin')
    await writeFile(file, 'abc')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(t.env.userDataDir, { recursive: true })
    t.connect(viewerSession())
    expect(await t.ipc.invoke({ role: 'viewer', sessionId: 'v1' }, 'files:pick')).toEqual([])
    await writeFile(path.join(t.env.userDataDir, 'e2e-pick.json'), JSON.stringify([file, 'relative.txt', 5]))
    expect(await t.ipc.invoke({ role: 'viewer', sessionId: 'v1' }, 'files:pick')).toEqual([{ path: file, name: 'picked.bin', size: 3 }])
    expect(t.deps.pickFiles).not.toHaveBeenCalled()
    t.ctx.files.showInFolder('v1', 1)
    expect(t.deps.shell?.showItemInFolder).not.toHaveBeenCalled()
    t.connect(hostSession())
    expect(await t.ctx.files.pick('h1')).toEqual([])
  })

  it('files:list serves the host home directory', async () => {
    const t = await make()
    await writeFile(path.join(t.tmp, 'note.txt'), 'abc')
    t.connect(hostSession())
    const result = await t.ipc.invoke({ role: 'host', sessionId: 'h1' }, 'files:list', { path: null })
    expect(result).toEqual({ ok: true, path: t.tmp, parent: path.dirname(t.tmp), truncated: false, entries: [{ name: 'note.txt', kind: 'file', size: 3, mtime: expect.any(Number) }] })
    await expect(t.ipc.invoke({ role: 'viewer', sessionId: 'h1' }, 'files:list', { path: null })).rejects.toThrow(/not allowed/)
  })

  it('S2: stale .part files are removed at start, fresh ones and other files stay', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'gd-sweep-'))
    cleanup.push(tmp)
    const dir = path.join(tmp, 'Downloads', 'GalmaDesk')
    const { mkdir, utimes } = await import('node:fs/promises')
    await mkdir(dir, { recursive: true })
    const old = new Date(Date.now() - 25 * 3600_000)
    for (const name of ['old.bin.part', 'new.bin.part', 'kept.bin']) await writeFile(path.join(dir, name), 'x')
    await utimes(path.join(dir, 'old.bin.part'), old, old)
    await utimes(path.join(dir, 'kept.bin'), old, old)
    const { sweepOrphanParts } = await import('../files')
    expect(await sweepOrphanParts(dir)).toBe(1)
    expect((await readdir(dir)).sort()).toEqual(['kept.bin', 'new.bin.part'])
    expect(await readFile(path.join(dir, 'kept.bin'), 'utf8')).toBe('x')
  })
})

describe('power service', () => {
  it('blocks display sleep while a session is connected or reconnecting', async () => {
    const t = await make()
    expect(t.ctx.power.blocking).toBe(false)
    t.connect(viewerSession())
    expect(t.ctx.power.blocking).toBe(true)
    t.update(viewerSession({ phase: 'reconnecting' } as never))
    expect(t.ctx.power.blocking).toBe(true)
    t.connect(hostSession())
    t.end('v1')
    expect(t.ctx.power.blocking).toBe(true)
    t.end('h1')
    expect(t.ctx.power.blocking).toBe(false)
    expect(t.power.ids.size).toBe(0)
  })

  it('app exit releases the blocker', async () => {
    const t = await make()
    t.connect(hostSession())
    t.exit()
    expect(t.ctx.power.blocking).toBe(false)
  })
})
