/**
 * M4 main-platform: the services `capability`, `displays`, `input`, `clipboard`, `files`, `power`.
 *
 * Thin wiring of the libraries in src/main/{capability,displays,input,clipboard,files,power} onto
 * Electron. Every Electron API comes in through `PlatformDeps` (defaults: the real modules), so the
 * whole file is unit-tested with fakes.
 *
 *   const platform = createPlatformServices(ctx)        // after app ready; calls no other module
 *   Object.assign(ctx, platform.services)
 *   registerPlatformIpc(ctx)                            // src/main/ipc/platform.ts
 *   platform.start()                                    // subscribes to ctx.sessions / ctx.windows
 *
 * Reactions to the session manager (ARCHITECTURE.md 6.4, 7.1 - 7.4), all in the same tick:
 *   connected     host: track the display set; both roles: clipboard baseline, power blocker
 *   permissions   `control` gone -> release held input; `files` gone -> drop handles (.part deleted);
 *                 `clipboard` decides whether the clipboard is polled
 *   changed       a session that left `connected` releases its input; power follows the list
 *   ended         release input, forget the display selection, drop file handles and grants,
 *                 stop clipboard polling
 * and to the window manager: a host window that disappears releases the input of its session.
 *
 * NOT EXECUTED ON THEIR OS (this project is built and tested on Linux): every `win32` and `darwin`
 * branch below - the macOS permission probes and the System Settings link, the Windows lock command,
 * the Windows coordinate path through `screen.dipToScreenRect` - is covered by unit tests with fakes only.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import { BrowserWindow, app, clipboard, desktopCapturer, dialog, powerSaveBlocker, screen, shell, systemPreferences } from 'electron'
import type { DesktopCapturerSource } from 'electron'
import { createEmitter } from '@shared/emitter'
import type { HostCapability, OsPermission, SessionSummary } from '@shared/ipc'
import { CAPABILITY, type ActionName, type DisplayInfo, type InputMessage } from '@shared/protocol'
import { computeCapability, controlAvailable, osSettingsUrl, sameCapability, type MacPermissionProbe } from '../capability'
import { ClipboardSync } from '../clipboard'
import { DisplayRegistry, type ScreenLike } from '../displays'
import { FileStore, readPickList, sweepOrphanParts, type PickDialog } from '../files'
import { createInputInjector, type InputInjector } from '../input'
import { InputPipeline } from '../input/pipeline'
import { PowerBlocker, type PowerSaveBlockerLike } from '../power'
import type {
  ClipboardService,
  DisplayService,
  FileService,
  HostCapabilityService,
  InputService,
  Logger,
  MainContext,
  ModuleHandle,
  PlatformServices,
  PowerService
} from './types'

/** Every OS / Electron entry point this module uses. Tests replace any of them. */
export interface PlatformDeps {
  screen: ScreenLike
  desktopCapturer: { getSources(options: { types: ('screen' | 'window')[]; thumbnailSize?: { width: number; height: number } }): Promise<DesktopCapturerSource[]> }
  /** macOS only (never called elsewhere). */
  systemPreferences: MacPermissionProbe | null
  shell: { openExternal(url: string): Promise<void>; showItemInFolder(fullPath: string): void }
  clipboard: { readText(): Promise<string>; writeText(text: string): Promise<void> }
  powerSaveBlocker: PowerSaveBlockerLike
  /** Native "open files" dialog attached to the viewer window of `sessionId`; resolves to absolute paths. */
  pickFiles: PickDialog
  /** Loads the injector backend; throws when none is available. */
  createInjector(options: { backend: 'auto' | 'koffi' | 'robotjs'; onWarning(message: string): void }): InputInjector
  /** Runs a system command for `action{lock}`; resolves to true when it exited with 0. */
  run(file: string, args: readonly string[]): Promise<boolean>
  fileExists(path: string): boolean
  homedir(): string
  /** Called once when the app is about to exit (default: Electron's `will-quit`). */
  onAppExit(listener: () => void): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

function defaultPickFiles(ctx: MainContext): PickDialog {
  return async (sessionId) => {
    const window = BrowserWindow.getAllWindows().find((w) => {
      const info = ctx.windows.infoOf(w.webContents.id)
      return info?.role === 'viewer' && info.sessionId === sessionId
    })
    if (!window) return []
    const result = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections', 'dontAddToRecent'] })
    return result.canceled ? [] : result.filePaths
  }
}

function defaultDeps(ctx: MainContext): PlatformDeps {
  return {
    screen,
    desktopCapturer,
    systemPreferences: ctx.env.platform === 'darwin' ? systemPreferences : null,
    shell,
    clipboard,
    powerSaveBlocker,
    pickFiles: defaultPickFiles(ctx),
    createInjector: (options) => createInputInjector({ backend: options.backend, onWarning: options.onWarning }),
    run: (file, args) =>
      new Promise((resolve) => {
        try {
          execFile(file, [...args], { timeout: 5_000, windowsHide: true }, (error) => resolve(!error))
        } catch {
          resolve(false)
        }
      }),
    fileExists: (path) => existsSync(path),
    homedir: () => os.homedir(),
    onAppExit: (listener) => void app.once('will-quit', listener),
    setInterval: (fn, ms) => {
      const handle = setInterval(fn, ms)
      handle.unref?.()
      return handle
    },
    clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout)
  }
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// ───────────────────────────── injector holder ─────────────────────────────

/** Loads the injector backend once, on first use; never on Wayland. */
class InjectorHolder {
  private injector: InputInjector | null = null
  private tried = false

  private readonly ctx: MainContext
  private readonly deps: PlatformDeps
  private readonly log: Logger

  constructor(
    ctx: MainContext,
    deps: PlatformDeps,
    log: Logger
  ) {
    this.ctx = ctx
    this.deps = deps
    this.log = log
  }

  get(): InputInjector | null {
    if (this.tried) return this.injector
    this.tried = true
    if (this.ctx.env.platform === 'linux' && this.ctx.env.sessionType === 'wayland') {
      this.log.info('input injection is not available on Wayland')
      return null
    }
    try {
      this.injector = this.deps.createInjector({ backend: this.ctx.env.inputBackend, onWarning: (message) => this.log.warn(message) })
      this.log.info('input backend loaded', { backend: this.injector.backendName })
    } catch (error) {
      this.injector = null
      this.log.warn('no input backend available', { error: errorMessage(error) })
    }
    return this.injector
  }

  /** The loaded injector, without loading one. */
  peek(): InputInjector | null {
    return this.injector
  }

  close(): void {
    const injector = this.injector
    this.injector = null
    this.tried = true
    try {
      injector?.close()
    } catch (error) {
      this.log.warn('closing the input backend failed', { error: errorMessage(error) })
    }
  }
}

// ───────────────────────────── capability ─────────────────────────────

export class CapabilityServiceImpl implements HostCapabilityService {
  private readonly emitter = createEmitter<{ changed: [capability: HostCapability] }>()
  readonly on = this.emitter.on
  readonly once = this.emitter.once
  readonly off = this.emitter.off
  private last: HostCapability | null = null

  private readonly ctx: MainContext
  private readonly deps: PlatformDeps
  private readonly injector: InjectorHolder
  private readonly log: Logger

  constructor(
    ctx: MainContext,
    deps: PlatformDeps,
    injector: InjectorHolder,
    log: Logger
  ) {
    this.ctx = ctx
    this.deps = deps
    this.injector = injector
    this.log = log
  }

  private compute(): HostCapability {
    return computeCapability({
      platform: this.ctx.env.platform,
      sessionType: this.ctx.env.sessionType,
      injectorAvailable: this.injector.get() !== null,
      mac: this.deps.systemPreferences
    })
  }

  get(): HostCapability {
    this.last ??= this.compute()
    return { ...this.last }
  }

  refresh(): void {
    const next = this.compute()
    const previous = this.last
    this.last = next
    if (previous && !sameCapability(previous, next)) {
      this.log.info('host capability changed', { ...next })
      this.emitter.emit('changed', { ...next })
    }
  }

  controlAvailable(): boolean {
    return controlAvailable(this.get())
  }

  openOsSettings(permission: OsPermission): void {
    const url = osSettingsUrl(this.ctx.env.platform, permission)
    if (!url) return
    if (this.ctx.env.e2e) {
      this.log.info('e2e: would open the OS settings', { permission })
      return
    }
    this.deps.shell.openExternal(url).catch((error: unknown) => this.log.warn('opening the OS settings failed', { error: errorMessage(error) }))
  }
}

// ───────────────────────────── displays ─────────────────────────────

export class DisplayServiceImpl implements DisplayService {
  private readonly emitter = createEmitter<{ changed: [displays: DisplayInfo[]] }>()
  readonly on = this.emitter.on
  readonly once = this.emitter.once
  readonly off = this.emitter.off
  readonly registry: DisplayRegistry

  private readonly ctx: MainContext
  private readonly deps: PlatformDeps
  private readonly log: Logger

  constructor(
    ctx: MainContext,
    deps: PlatformDeps,
    injector: InjectorHolder,
    log: Logger
  ) {
    this.ctx = ctx
    this.deps = deps
    this.log = log

    this.registry = new DisplayRegistry({
      screen: deps.screen,
      platform: ctx.env.platform,
      onGeometryChanged: () => {
        try {
          injector.peek()?.displaysChanged()
        } catch (error) {
          this.log.warn('input backend: displaysChanged failed', { error: errorMessage(error) })
        }
      },
      onListChanged: (list) => this.emitter.emit('changed', list),
      onSessionChanged: (sessionId, list, current) => {
        this.ctx.windows.send({ role: 'host', sessionId }, 'session:command', { cmd: 'displays', sessionId, list, current })
      }
    })
  }

  list(): DisplayInfo[] {
    return this.registry.list()
  }

  current(sessionId: string): string {
    return this.registry.current(sessionId)
  }

  select(sessionId: string, displayId: string): boolean {
    return this.registry.select(sessionId, displayId)
  }

  async captureSource(sessionId: string): Promise<DesktopCapturerSource | null> {
    let sources: DesktopCapturerSource[]
    try {
      sources = await this.deps.desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
    } catch (error) {
      this.log.warn('desktopCapturer failed', { error: errorMessage(error) })
      return null
    }
    const match = this.registry.matchSource(sessionId, sources)
    if (match.source === null) {
      this.log.warn('no capture source for the selected display', { reason: match.reason, sources: sources.length })
      return null
    }
    return match.source
  }
}

// ───────────────────────────── input ─────────────────────────────

const SWEEP_INTERVAL_MS = 5_000
const LOGINCTL_PATHS = ['/usr/bin/loginctl', '/bin/loginctl']

export class InputServiceImpl implements InputService {
  readonly pipeline: InputPipeline
  private sweepHandle: unknown = null
  private disposed = false

  private readonly ctx: MainContext
  private readonly deps: PlatformDeps
  private readonly injector: InjectorHolder
  private readonly log: Logger

  constructor(
    ctx: MainContext,
    deps: PlatformDeps,
    injector: InjectorHolder,
    displays: DisplayRegistry,
    log: Logger
  ) {
    this.ctx = ctx
    this.deps = deps
    this.injector = injector
    this.log = log

    this.pipeline = new InputPipeline({
      platform: ctx.env.platform,
      injector: () => (this.disposed ? null : this.injector.get()),
      sessionAllowed: (sessionId) => this.allowed(sessionId),
      peerPlatform: (sessionId) => this.ctx.sessions.get(sessionId)?.peer.platform ?? null,
      currentDisplay: (sessionId) => displays.current(sessionId) || null,
      displayGeometry: (displayId) => displays.geometry(displayId),
      visibleWindowBounds: () => this.ctx.windows.visibleBounds(),
      anyWindowFocused: () => this.ctx.windows.anyFocused(),
      onError: (error, where) => this.log.warn('input injection failed', { where, error: errorMessage(error) })
    })
  }

  /** A connected host session with the `control` permission, while input can be injected. */
  private allowed(sessionId: string): boolean {
    if (this.disposed) return false
    const session = this.ctx.sessions.get(sessionId)
    return session !== null && session.role === 'host' && session.phase === 'connected' && session.permissions.control && this.ctx.capability.controlAvailable()
  }

  private lockSupported(): boolean {
    const platform = this.ctx.env.platform
    if (platform === 'win32') return true
    if (platform === 'linux') return LOGINCTL_PATHS.some((path) => this.deps.fileExists(path))
    return false
  }

  capabilities(): string[] {
    if (this.disposed || !this.ctx.capability.controlAvailable()) return []
    const tokens: string[] = [CAPABILITY.input]
    // Windows: the secure attention sequence cannot be injected with SendInput. macOS has no equivalent.
    if (this.ctx.env.platform === 'linux') tokens.push(CAPABILITY.actionCtrlAltDel)
    if (this.lockSupported()) tokens.push(CAPABILITY.actionLock)
    return tokens
  }

  handle(sessionId: string, messages: readonly InputMessage[]): void {
    this.pipeline.handle(sessionId, messages)
    this.ensureSweep()
  }

  action(sessionId: string, name: ActionName): void {
    if (!this.allowed(sessionId)) return
    // Same guard as keys: never while a GalmaDesk window has the keyboard focus.
    if (this.ctx.windows.anyFocused()) return
    if (name === 'ctrl-alt-del') {
      if (this.ctx.env.platform !== 'linux') return
      const injector = this.injector.get()
      if (!injector) return
      this.pipeline.releaseAll(sessionId)
      const chord = ['ControlLeft', 'AltLeft', 'Delete']
      try {
        for (const code of chord) injector.key(code, true)
      } catch (error) {
        this.log.warn('action failed', { name, error: errorMessage(error) })
      } finally {
        for (const code of [...chord].reverse()) {
          try {
            injector.key(code, false)
          } catch {
            // keep releasing the others
          }
        }
      }
      return
    }
    if (name === 'lock') {
      if (!this.lockSupported()) return
      // Windows branch: never executed on Windows.
      const command: [string, string[]] = this.ctx.env.platform === 'win32' ? ['rundll32.exe', ['user32.dll,LockWorkStation']] : ['loginctl', ['lock-session']]
      this.pipeline.releaseAll(sessionId)
      void this.deps.run(command[0], command[1]).then((ok) => {
        if (!ok) this.log.warn('action failed', { name })
      })
    }
  }

  releaseAll(sessionId: string): void {
    this.pipeline.releaseAll(sessionId)
  }

  /** The session is over: release and forget its state. */
  endSession(sessionId: string): void {
    this.pipeline.endSession(sessionId)
  }

  private ensureSweep(): void {
    if (this.sweepHandle !== null || this.disposed) return
    this.sweepHandle = this.deps.setInterval(() => {
      this.pipeline.sweep()
      if (!this.pipeline.anythingHeld()) this.stopSweep()
    }, SWEEP_INTERVAL_MS)
  }

  private stopSweep(): void {
    if (this.sweepHandle === null) return
    this.deps.clearInterval(this.sweepHandle)
    this.sweepHandle = null
  }

  dispose(): void {
    if (this.disposed) return
    this.pipeline.releaseEverything()
    this.disposed = true
    this.stopSweep()
    this.injector.close()
  }
}

// ───────────────────────────── clipboard ─────────────────────────────

export class ClipboardServiceImpl implements ClipboardService {
  readonly sync: ClipboardSync

  private readonly ctx: MainContext
  private readonly deps: PlatformDeps
  private readonly log: Logger

  constructor(
    ctx: MainContext,
    deps: PlatformDeps,
    log: Logger
  ) {
    this.ctx = ctx
    this.deps = deps
    this.log = log

    this.sync = new ClipboardSync({
      read: () => this.deps.clipboard.readText(),
      write: (text) => this.deps.clipboard.writeText(text),
      send: (sessionId, role, text) => {
        this.ctx.windows.send({ role, sessionId }, 'session:command', { cmd: 'clipboard', sessionId, text })
      },
      onError: (error, where) => this.log.warn('clipboard access failed', { where, error: errorMessage(error) }),
      setInterval: (fn, ms) => this.deps.setInterval(fn, ms),
      clearInterval: (handle) => this.deps.clearInterval(handle)
    })
  }

  readText(): Promise<string> {
    return this.deps.clipboard.readText()
  }

  writeText(text: string): Promise<void> {
    return this.deps.clipboard.writeText(text)
  }

  applyRemote(sessionId: string, text: string): void {
    this.sync.applyRemote(sessionId, text)
  }

  /** Re-evaluates whether `session` may share the clipboard (connected + `clipboard` permission). */
  update(session: SessionSummary): void {
    const eligible = session.phase === 'connected' && session.permissions.clipboard
    if (!eligible) {
      this.sync.remove(session.sessionId)
      return
    }
    const role = session.role === 'host' ? 'host' : 'viewer'
    const focused = role === 'viewer' ? this.ctx.windows.isFocused({ role: 'viewer', sessionId: session.sessionId }) : true
    this.sync.add(session.sessionId, role, focused)
  }

  dispose(): void {
    this.sync.dispose()
  }
}

// ───────────────────────────── files ─────────────────────────────

const fileExtras = new WeakMap<FileService, { grant(sessionId: string, path: string): Promise<boolean> }>()

/**
 * Changelog A5: records a path the user of a VIEWER session chose by dropping a file (reported by
 * the preload on `files:grant`). False for a service that is not this module's (a test fake).
 */
export function grantFile(files: FileService, sessionId: string, path: string): Promise<boolean> {
  return fileExtras.get(files)?.grant(sessionId, path) ?? Promise.resolve(false)
}

function createFileService(ctx: MainContext, deps: PlatformDeps, log: Logger): { service: FileService; store: FileStore } {
  const store = new FileStore({
    platform: ctx.env.platform,
    downloadsDir: ctx.env.downloadsDir,
    homedir: deps.homedir,
    session: (sessionId) => {
      const session = ctx.sessions.get(sessionId)
      if (!session) return null
      return { role: session.role, connected: session.phase === 'connected', files: session.permissions.files }
    },
    onReceived: (sessionId, name) => {
      if (ctx.sessions.get(sessionId)?.role === 'host') ctx.notifier.show({ kind: 'file-received', name })
    },
    onError: (error, where) => log.warn('file operation failed', { where, error: errorMessage(error) })
  })
  const service: FileService = {
    async pick(sessionId) {
      const session = ctx.sessions.get(sessionId)
      if (!session || session.role !== 'viewer') return []
      let paths: string[]
      try {
        paths = ctx.env.e2e ? await readPickList(ctx.env.userDataDir) : await deps.pickFiles(sessionId)
      } catch (error) {
        log.warn('file dialog failed', { error: errorMessage(error) })
        return []
      }
      return store.grantPicked(sessionId, paths)
    },
    list: (sessionId, path) => store.list(sessionId, path),
    openRead: (sessionId, args) => store.openRead(sessionId, args.id, args.path),
    read: (sessionId, args) => store.read(sessionId, args.id, args.offset, args.length),
    closeRead: (sessionId, id) => store.closeRead(sessionId, id),
    openWrite: (sessionId, args) => store.openWrite(sessionId, args.id, args.name, args.size),
    write: (sessionId, args) => store.write(sessionId, args.id, args.data),
    closeWrite: (sessionId, args) => store.closeWrite(sessionId, args.id, args.sha256),
    abort: (sessionId, id) => store.abort(sessionId, id),
    showInFolder(sessionId, id) {
      const path = store.completedPath(sessionId, id)
      if (!path) return
      if (ctx.env.e2e) {
        log.info('e2e: would reveal a received file')
        return
      }
      try {
        deps.shell.showItemInFolder(path)
      } catch (error) {
        log.warn('revealing a file failed', { error: errorMessage(error) })
      }
    }
  }
  fileExtras.set(service, { grant: (sessionId, path) => store.grant(sessionId, path) })
  return { service, store }
}

// ───────────────────────────── power ─────────────────────────────

class PowerServiceImpl implements PowerService {
  readonly blocker: PowerBlocker
  constructor(deps: PlatformDeps, log: Logger) {
    this.blocker = new PowerBlocker(deps.powerSaveBlocker, (error) => log.warn('power save blocker failed', { error: errorMessage(error) }))
  }
  get blocking(): boolean {
    return this.blocker.blocking
  }
}

// ───────────────────────────── factory ─────────────────────────────

const isLive = (session: SessionSummary): boolean => session.phase === 'connected' || session.phase === 'reconnecting'

/**
 * Creates the six platform services. Reads `ctx.env` and `ctx.log` only; everything else of `ctx`
 * is used later, from methods and from `start()`. `overrides` replaces OS entry points in tests.
 */
export function createPlatformServices(ctx: MainContext, overrides: Partial<PlatformDeps> = {}): ModuleHandle<PlatformServices> {
  const deps: PlatformDeps = { ...defaultDeps(ctx), ...overrides }
  const log = ctx.log.child('platform')
  const injector = new InjectorHolder(ctx, deps, log.child('input'))
  const capability = new CapabilityServiceImpl(ctx, deps, injector, log.child('capability'))
  const displays = new DisplayServiceImpl(ctx, deps, injector, log.child('displays'))
  const input = new InputServiceImpl(ctx, deps, injector, displays.registry, log.child('input'))
  const clipboardService = new ClipboardServiceImpl(ctx, deps, log.child('clipboard'))
  const files = createFileService(ctx, deps, log.child('files'))
  const power = new PowerServiceImpl(deps, log.child('power'))
  /** Host sessions seen `connected`: they release their input as soon as they leave that phase. */
  const controlling = new Set<string>()
  let started = false

  const shutdown = (): void => {
    input.dispose()
    clipboardService.dispose()
    files.store.dropAll()
    power.blocker.set(false)
    displays.registry.stop()
  }

  const start = (): void => {
    if (started) return
    started = true
    displays.registry.start()
    void sweepOrphanParts(ctx.env.downloadsDir).then(
      (removed) => {
        if (removed > 0) log.info('removed stale partial downloads', { count: removed })
      },
      (error: unknown) => log.warn('sweeping partial downloads failed', { error: errorMessage(error) })
    )

    ctx.sessions.on('connected', (session) => {
      if (session.role === 'host') {
        controlling.add(session.sessionId)
        displays.registry.track(session.sessionId)
      }
      clipboardService.update(session)
      power.blocker.set(true)
    })

    ctx.sessions.on('permissions', (session) => {
      if (session.role === 'host') {
        if (!session.permissions.control) input.releaseAll(session.sessionId)
        if (!session.permissions.files) files.store.dropHandles(session.sessionId)
      }
      clipboardService.update(session)
    })

    ctx.sessions.on('changed', (sessions) => {
      for (const session of sessions) {
        if (session.role === 'host' && session.phase !== 'connected' && controlling.has(session.sessionId)) input.releaseAll(session.sessionId)
        clipboardService.update(session)
      }
      power.blocker.set(sessions.some(isLive))
    })

    ctx.sessions.on('ended', (session) => {
      const { sessionId } = session
      controlling.delete(sessionId)
      input.endSession(sessionId)
      displays.registry.forget(sessionId)
      files.store.dropSession(sessionId)
      clipboardService.sync.remove(sessionId)
      power.blocker.set(ctx.sessions.list().some((other) => other.sessionId !== sessionId && isLive(other)))
    })

    ctx.windows.on('closed', (info) => {
      if (info.sessionId === null) return
      if (info.role === 'host') input.releaseAll(info.sessionId)
      if (info.role === 'host' || info.role === 'viewer') files.store.dropHandles(info.sessionId)
    })

    ctx.windows.on('focus', (info, focused) => {
      if (focused) capability.refresh() // macOS permissions are granted outside the app
      if (info.role === 'viewer' && info.sessionId !== null) clipboardService.sync.setFocused(info.sessionId, focused)
    })

    deps.onAppExit(shutdown)
  }

  return { services: { capability, displays, input, clipboard: clipboardService, files: files.service, power }, start }
}
