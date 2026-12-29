/**
 * WindowManager: creates, tracks and closes the windows of the five roles (ARCHITECTURE.md 4).
 * At most one window exists per (role, sessionId).
 */
import { app, BrowserWindow, screen, type BrowserWindowConstructorOptions, type Rectangle } from 'electron'
import { INDICATOR_REASSERT_MS, WINDOW_SIZES } from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import { IPC_EVENT_ROLES, type IndicatorLayout, type IpcEventChannel, type IpcEventMap, type MainRoute, type WindowRole } from '@shared/ipc'
import { APP_ORIGIN, isAppUrl } from '../app-protocol'
import type { TypedIpc } from '../ipc/typed'
import type { Logger, WindowInfo, WindowManager, WindowTarget } from '../services/types'

const ROLE_HTML: Record<WindowRole, string> = {
  main: 'index.html',
  accept: 'accept.html',
  indicator: 'indicator.html',
  viewer: 'session.html',
  host: 'host.html'
}
/** Theme canvas colour (--gd-bg) so a window never flashes white before its first paint. */
const CANVAS = { light: '#F3F6F5', dark: '#0D1412' } as const
const INDICATOR_MARGIN = 16

export interface WindowManagerOptions {
  preloadFile: string
  devServerUrl: string | null
  e2e: boolean
  log: Logger
  theme(): 'light' | 'dark'
  /** Closing the main window: the composition root decides (hide to the tray or quit). */
  onMainCloseRequest?(window: BrowserWindow): void
  /** Ctrl/Cmd+Q in the main window (G4): the composition root quits (with its confirmation). */
  onQuitRequest?(): void
}

export interface WindowManagerHandle extends WindowManager {
  /** The typed IPC layer is created after the window manager (it needs `infoOf`). */
  bindIpc(ipc: TypedIpc): void
  /** Destroys every window (app exit). */
  destroyAll(): void
  /** Route requested by `showMain` before the main window asked for its init. */
  readonly pendingRoute: MainRoute
}

interface Entry {
  info: WindowInfo
  window: BrowserWindow
  /** Set by `close()`: the window may really go away now. */
  closing: boolean
  layout: IndicatorLayout
  /** Pending delayed `close()`; cancelled when the window is opened again (A9). */
  closeTimer: ReturnType<typeof setTimeout> | null
  /** Indicator only: the periodic re-assertion (A6). */
  reassertTimer: ReturnType<typeof setInterval> | null
}

const keyOf = (role: WindowRole, sessionId: string | null): string => `${role}:${sessionId ?? ''}`

export function createWindowManager(options: WindowManagerOptions): WindowManagerHandle {
  const { log } = options
  const emitter = createEmitter<{ closed: [info: WindowInfo]; focus: [info: WindowInfo, focused: boolean] }>()
  const byContents = new Map<number, Entry>()
  const byKey = new Map<string, Entry>()
  let ipc: TypedIpc | null = null
  let route: MainRoute = { view: 'home' }

  const harden = (window: BrowserWindow): void => {
    const contents = window.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    const blockForeign = (event: { preventDefault(): void }, url: string): void => {
      const own = isAppUrl(url) || (options.devServerUrl !== null && url.startsWith(options.devServerUrl))
      if (!own) event.preventDefault()
    }
    contents.on('will-navigate', (event, url) => blockForeign(event, url))
    contents.on('will-redirect', (event, url) => blockForeign(event, url))
    contents.on('will-attach-webview', (event) => event.preventDefault())
  }

  const indicatorBounds = (layout: IndicatorLayout): Rectangle => {
    const size = layout === 'collapsed' ? WINDOW_SIZES.indicatorCollapsed : layout === 'chat' ? WINDOW_SIZES.indicatorChat : WINDOW_SIZES.indicator
    const area = screen.getPrimaryDisplay().workArea
    return {
      x: area.x + area.width - size.width - INDICATOR_MARGIN,
      y: area.y + area.height - size.height - INDICATOR_MARGIN,
      width: size.width,
      height: size.height
    }
  }

  const optionsFor = (role: WindowRole, title: string): BrowserWindowConstructorOptions => {
    const base: BrowserWindowConstructorOptions = {
      useContentSize: true,
      show: false,
      title,
      backgroundColor: CANVAS[options.theme()],
      webPreferences: {
        preload: options.preloadFile,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        devTools: !app.isPackaged,
        ...(role === 'host' ? { backgroundThrottling: false } : {})
      }
    }
    switch (role) {
      case 'main':
        return { ...base, ...WINDOW_SIZES.main }
      case 'viewer':
        return { ...base, ...WINDOW_SIZES.viewer }
      case 'accept':
        return {
          ...base,
          ...WINDOW_SIZES.accept,
          frame: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          alwaysOnTop: true,
          center: true
        }
      case 'indicator':
        return {
          ...base,
          ...indicatorBounds('expanded'),
          frame: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          alwaysOnTop: true,
          skipTaskbar: true,
          focusable: false
        }
      case 'host':
        return { ...base, width: 320, height: 240, skipTaskbar: true, focusable: false }
    }
  }

  const create = (role: WindowRole, sessionId: string | null, title: string): Entry => {
    const window = new BrowserWindow(optionsFor(role, title))
    const info: WindowInfo = { role, sessionId, webContentsId: window.webContents.id }
    const entry: Entry = { info, window, closing: false, layout: 'expanded', closeTimer: null, reassertTimer: null }
    byContents.set(info.webContentsId, entry)
    byKey.set(keyOf(role, sessionId), entry)
    harden(window)

    if (role === 'accept') window.setAlwaysOnTop(true, 'screen-saver')
    if (role === 'indicator') window.setAlwaysOnTop(true, 'floating')
    // The page title must not replace the title main chose (peer label of a viewer window).
    window.on('page-title-updated', (event) => event.preventDefault())

    window.on('close', (event) => {
      if (entry.closing) return
      if (role === 'indicator' || role === 'host') {
        // Not closable while the session lives; the session manager closes them in its teardown.
        event.preventDefault()
      } else if (role === 'main' && options.onMainCloseRequest) {
        event.preventDefault()
        options.onMainCloseRequest(window)
      }
    })
    window.on('closed', () => {
      if (entry.closeTimer) clearTimeout(entry.closeTimer)
      if (entry.reassertTimer) clearInterval(entry.reassertTimer)
      byContents.delete(info.webContentsId)
      if (byKey.get(keyOf(role, sessionId)) === entry) byKey.delete(keyOf(role, sessionId))
      emitter.emit('closed', info)
    })
    window.on('focus', () => emitter.emit('focus', info, true))
    window.on('blur', () => emitter.emit('focus', info, false))
    window.webContents.on('render-process-gone', (_event, details) => {
      log.error('window: renderer gone', { role, reason: details.reason })
      entry.closing = true
      if (!window.isDestroyed()) window.destroy()
    })

    if (role === 'main') {
      // G4: Ctrl/Cmd+W closes the main window as `general.onClose` says, Ctrl/Cmd+Q quits.
      window.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || input.shift) return
        const primary = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta
        if (!primary) return
        if (input.code === 'KeyW') {
          event.preventDefault()
          window.close()
        } else if (input.code === 'KeyQ' && options.onQuitRequest) {
          event.preventDefault()
          options.onQuitRequest()
        }
      })
    }
    if (role === 'indicator') {
      // A6: the indicator of a live session cannot be hidden, minimised or moved away.
      const reassert = (): void => reassertIndicator(entry)
      window.on('hide', reassert)
      window.on('minimize', reassert)
      window.on('moved', reassert)
      entry.reassertTimer = setInterval(reassert, INDICATOR_REASSERT_MS)
    }
    if (role !== 'host') {
      window.once('ready-to-show', () => {
        if (window.isDestroyed()) return
        // Under E2E nothing is activated (ARCHITECTURE 9.3 point 2); the indicator never is.
        if (role === 'indicator' || options.e2e) window.showInactive()
        else window.show()
      })
    }
    const html = ROLE_HTML[role]
    const target = options.devServerUrl !== null ? `${options.devServerUrl.replace(/\/$/, '')}/${html}` : `${APP_ORIGIN}/${html}`
    window.loadURL(target).catch((error: unknown) => {
      if (!entry.closing) log.error('window: load failed', { role, error: error instanceof Error ? error.message : String(error) })
    })
    return entry
  }

  /** A6: back on screen, inside the work area, on top. Never while the window is being closed. */
  const reassertIndicator = (entry: Entry): void => {
    const window = entry.window
    if (entry.closing || window.isDestroyed()) return
    try {
      if (window.isMinimized()) window.restore()
      const wanted = indicatorBounds(entry.layout)
      const now = window.getContentBounds()
      if (now.x !== wanted.x || now.y !== wanted.y || now.width !== wanted.width || now.height !== wanted.height) window.setContentBounds(wanted)
      if (!window.isVisible()) window.showInactive()
      if (!window.isAlwaysOnTop()) window.setAlwaysOnTop(true, 'floating')
    } catch (error) {
      log.warn('window: indicator re-assert failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  const open = (role: Exclude<WindowRole, 'main'>, sessionId: string, title: string): void => {
    const existing = byKey.get(keyOf(role, sessionId))
    if (existing && !existing.closing && !existing.window.isDestroyed()) {
      // A9: a delayed close that is still pending must not take the re-opened window away.
      if (existing.closeTimer) {
        clearTimeout(existing.closeTimer)
        existing.closeTimer = null
      }
      if (role !== 'host' && !existing.window.isVisible()) {
        if (role === 'indicator' || options.e2e) existing.window.showInactive()
        else existing.window.show()
      }
      return
    }
    create(role, sessionId, title)
  }

  const find = (target: WindowTarget): Entry | undefined => byKey.get(keyOf(target.role, target.role === 'main' ? null : (target.sessionId ?? null)))

  return {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    bindIpc(value) {
      ipc = value
    },
    get pendingRoute() {
      return route
    },
    destroyAll() {
      for (const entry of [...byContents.values()]) {
        entry.closing = true
        if (!entry.window.isDestroyed()) entry.window.destroy()
      }
    },

    showMain(next) {
      if (next) route = next
      let entry = byKey.get(keyOf('main', null))
      if (!entry) entry = create('main', null, 'GalmaDesk')
      else {
        if (entry.window.isMinimized()) entry.window.restore()
        if (options.e2e) entry.window.showInactive()
        else {
          entry.window.show()
          entry.window.focus()
        }
      }
      if (next && ipc) ipc.sendTo(entry.window.webContents, 'main:navigate', next)
    },
    openViewer: (sessionId, title) => open('viewer', sessionId, title),
    openAccept: (sessionId) => open('accept', sessionId, 'GalmaDesk'),
    openHost: (sessionId) => open('host', sessionId, 'GalmaDesk'),
    openIndicator: (sessionId) => open('indicator', sessionId, 'GalmaDesk'),
    close(role, sessionId, delayMs = 0) {
      const entry = byKey.get(keyOf(role, sessionId))
      if (!entry) return
      const run = (): void => {
        entry.closeTimer = null
        entry.closing = true
        if (!entry.window.isDestroyed()) entry.window.destroy()
      }
      if (entry.closeTimer) clearTimeout(entry.closeTimer)
      if (delayMs > 0) entry.closeTimer = setTimeout(run, delayMs)
      else run()
    },
    setIndicatorLayout(sessionId, layout) {
      const entry = byKey.get(keyOf('indicator', sessionId))
      if (!entry || entry.window.isDestroyed()) return
      entry.layout = layout
      entry.window.setFocusable(layout === 'chat')
      entry.window.setContentBounds(indicatorBounds(layout))
    },
    indicatorLayout: (sessionId) => byKey.get(keyOf('indicator', sessionId))?.layout ?? 'expanded',

    send<K extends IpcEventChannel>(target: WindowTarget, channel: K, ...args: IpcEventMap[K]): boolean {
      const entry = find(target)
      if (!entry || !ipc || entry.window.isDestroyed()) return false
      return ipc.sendTo(entry.window.webContents, channel, ...args)
    },
    broadcast<K extends IpcEventChannel>(channel: K, ...args: IpcEventMap[K]): void {
      if (!ipc) return
      for (const entry of byContents.values()) {
        if (entry.window.isDestroyed() || !IPC_EVENT_ROLES[channel].includes(entry.info.role)) continue
        ipc.sendTo(entry.window.webContents, channel, ...args)
      }
    },

    infoOf: (webContentsId) => byContents.get(webContentsId)?.info ?? null,
    isFocused(target) {
      const entry = find(target)
      return !!entry && !entry.window.isDestroyed() && entry.window.isFocused()
    },
    anyFocused() {
      for (const entry of byContents.values()) if (!entry.window.isDestroyed() && entry.window.isFocused()) return true
      return false
    },
    visibleBounds() {
      const out: Rectangle[] = []
      for (const entry of byContents.values()) {
        const window = entry.window
        if (window.isDestroyed() || !window.isVisible() || window.isMinimized()) continue
        out.push(window.getBounds())
      }
      return out
    }
  }
}
