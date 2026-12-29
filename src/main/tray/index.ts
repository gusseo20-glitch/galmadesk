/**
 * The tray icon and its menu (ARCHITECTURE.md 6.5): idle / active icon, open, copy the id, one
 * "disconnect" entry per live session, pause incoming connections, settings, quit.
 *
 * `available` is false when no tray can exist (no icon files, the OS refused, or a Linux session
 * without a session bus, where a status-notifier icon cannot be published); the main window is then
 * never hidden on close.
 */
import { Menu, Tray, nativeImage, nativeTheme } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import type { Lang } from '@shared/i18n'
import type { Logger, SessionManager, SignalingClient, WindowManager } from '../services/types'
import { trayIconFile, trayModel, type TrayAction, type TrayItem, type TrayModel } from './model'

/** The native side, replaceable in unit tests. */
export interface TrayBackend {
  /** False when the icon cannot be shown at all. */
  create(iconPath: string, onClick: () => void): boolean
  setIcon(iconPath: string): void
  setTooltip(text: string): void
  setMenu(items: readonly TrayItem[], run: (action: TrayAction) => void): void
  destroy(): void
}

export interface TrayDeps {
  platform: NodeJS.Platform
  log: Logger
  /** Directories that may hold the tray PNGs, in order of preference. */
  iconDirs: readonly string[]
  /** False on a Linux session without a session bus. */
  hostAvailable: boolean
  language(): Lang
  darkPanel?(): boolean
  windows: Pick<WindowManager, 'showMain'>
  sessions: Pick<SessionManager, 'list' | 'end' | 'setIncomingPaused' | 'incomingPaused' | 'on'>
  signaling: Pick<SignalingClient, 'status' | 'deviceId' | 'on'>
  copyText(text: string): void
  quit(): void
  backend?: TrayBackend
}

export interface TrayHandle {
  readonly available: boolean
  /** Re-reads the state (language or theme changed). */
  refresh(): void
  /** The current model (tests, diagnostics). */
  model(): TrayModel
  destroy(): void
}

function electronBackend(platform: NodeJS.Platform): TrayBackend {
  let tray: Tray | null = null
  const image = (file: string): Electron.NativeImage => {
    const icon = nativeImage.createFromPath(file)
    if (platform === 'darwin') icon.setTemplateImage(true)
    return icon
  }
  return {
    create(iconPath, onClick) {
      const icon = image(iconPath)
      if (icon.isEmpty()) return false
      tray = new Tray(icon)
      // Windows and Linux: a click opens the app; macOS shows the menu on click by itself.
      if (platform !== 'darwin') tray.on('click', onClick)
      return true
    },
    setIcon(iconPath) {
      const icon = image(iconPath)
      if (!icon.isEmpty()) tray?.setImage(icon)
    },
    setTooltip(text) {
      tray?.setToolTip(text)
    },
    setMenu(items, run) {
      tray?.setContextMenu(
        Menu.buildFromTemplate(items.map((item) => (item.separator ? { type: 'separator' as const } : { label: item.label, click: () => run(item.action) })))
      )
    },
    destroy() {
      tray?.destroy()
      tray = null
    }
  }
}

export function createTray(deps: TrayDeps): TrayHandle {
  const { log } = deps
  const backend = deps.backend ?? electronBackend(deps.platform)
  const darkPanel = deps.darkPanel ?? ((): boolean => (deps.platform === 'win32' ? nativeTheme.shouldUseDarkColors : true))
  const dir = deps.iconDirs.find((candidate) => existsSync(path.join(candidate, trayIconFile(deps.platform, 'idle', true)))) ?? null

  const current = (): TrayModel =>
    trayModel({
      language: deps.language(),
      server: deps.signaling.status.state,
      deviceId: deps.signaling.deviceId,
      incomingPaused: deps.sessions.incomingPaused,
      sessions: deps.sessions.list()
    })

  const run = (action: TrayAction): void => {
    switch (action.type) {
      case 'open':
        return deps.windows.showMain()
      case 'copy-id':
        return deps.copyText(action.id)
      case 'disconnect':
        return deps.sessions.end(action.sessionId)
      case 'set-paused':
        return deps.sessions.setIncomingPaused(action.paused)
      case 'settings':
        return deps.windows.showMain({ view: 'settings', section: 'general' })
      case 'quit':
        return deps.quit()
    }
  }

  let available = false
  let shownIcon = ''
  if (dir !== null && deps.hostAvailable) {
    try {
      const first = path.join(dir, trayIconFile(deps.platform, 'idle', darkPanel()))
      available = backend.create(first, () => run({ type: 'open' }))
      shownIcon = first
    } catch (error) {
      log.warn('tray: could not be created', { error: error instanceof Error ? error.message : String(error) })
      available = false
    }
  }
  if (!available) log.info('tray: not available', { icons: dir !== null, host: deps.hostAvailable })

  const refresh = (): void => {
    if (!available || dir === null) return
    const model = current()
    try {
      const icon = path.join(dir, trayIconFile(deps.platform, model.icon, darkPanel()))
      if (icon !== shownIcon) {
        backend.setIcon(icon)
        shownIcon = icon
      }
      backend.setTooltip(model.tooltip)
      backend.setMenu(model.items, run)
    } catch (error) {
      log.warn('tray: update failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  const offs = [
    deps.sessions.on('changed', refresh),
    deps.sessions.on('incomingPaused', refresh),
    deps.signaling.on('status', refresh),
    deps.signaling.on('registered', refresh)
  ]
  refresh()

  return {
    get available() {
      return available
    },
    refresh,
    model: current,
    destroy() {
      for (const off of offs) off()
      if (available) backend.destroy()
      available = false
    }
  }
}
