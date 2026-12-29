/**
 * Electron main process entry: the composition root (ARCHITECTURE.md 6.1). The only place that
 * creates services; everything else receives the `MainContext`.
 */
import { app, dialog, Menu, net, protocol } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatDeviceId } from '@shared/protocol'
import { t } from '@shared/i18n'
import { APP_SCHEME, createAppProtocolHandler } from './app-protocol'
import { E2E_FLAG, USER_DATA_OVERRIDE, readRuntimeEnv } from './env'
import { registerCoreIpc } from './ipc/core'
import { registerPlatformIpc } from './ipc/platform'
import { registerSessionIpc } from './ipc/session'
import { mainCloseAction, sessionBlockingQuit } from './lifecycle'
import { installSessionSecurity } from './security/hardening'
import { createCoreServices } from './services/core-services'
import { createPlatformServices } from './services/platform-services'
import { createSessionServices } from './services/session-services'
import type { MainContext } from './services/types'

// ───────────────────────────── fatal handlers (first) ─────────────────────────────

function fatal(kind: string, err: unknown): void {
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err)
  try {
    console.error(`[galmadesk] fatal ${kind}: ${text}`)
  } finally {
    app.exit(1)
  }
}
process.on('uncaughtException', (err) => fatal('uncaughtException', err))
process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason))

// ───────────────────────────── before `ready` ─────────────────────────────

const OUT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url))) // <app>/out
const RENDERER_ROOT = path.join(OUT_DIR, 'renderer')
const PRELOAD_FILE = path.join(OUT_DIR, 'preload', 'index.cjs')

app.setName('GalmaDesk')

// userData must be final BEFORE the single-instance lock: the lock is scoped to that directory.
if (USER_DATA_OVERRIDE !== null) app.setPath('userData', path.resolve(USER_DATA_OVERRIDE))

if (process.platform === 'linux') {
  // Hosting needs X11 (XTest injection, screen capture without a portal prompt); under a Wayland
  // session this runs the app through XWayland.
  app.commandLine.appendSwitch('ozone-platform', 'x11')
}
// No third-party service is contacted by default: Chromium's component updater, its background
// networking (variations, safe-browsing lists…), domain-reliability uploads and hyperlink pings are off.
app.commandLine.appendSwitch('disable-component-update')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-domain-reliability')
app.commandLine.appendSwitch('no-pings')

protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }])

let ctx: MainContext | null = null
let quitting = false

if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  app.on('second-instance', () => ctx?.windows.showMain())
  void app.whenReady().then(onReady)
}

// ───────────────────────────── quit (ARCHITECTURE.md 6.5) ─────────────────────────────

/** Asks when a session is active (never under E2E, where native dialogs do not exist). */
function confirmQuit(context: MainContext): boolean {
  if (context.env.e2e) return true
  const active = sessionBlockingQuit(context.sessions.list())
  if (!active) return true
  const lang = context.appearance.current().language
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    title: t(lang, 'quit.title'),
    message: t(lang, 'quit.title'),
    detail: t(lang, 'quit.bodyActive', { name: active.peer.alias ?? formatDeviceId(active.peer.id) }),
    buttons: [t(lang, 'quit.confirm'), t(lang, 'common.cancel')],
    defaultId: 1,
    cancelId: 1
  })
  return choice === 0
}

async function quit(shutdownCore: () => void): Promise<void> {
  const context = ctx
  if (quitting) return
  if (!context) return app.exit(0)
  if (!confirmQuit(context)) return
  quitting = true
  const log = context.log.child('app')
  log.info('quitting')
  try {
    await context.sessions.endAll('quit')
    await context.signaling.stop()
    await context.localServer.stop()
    context.input.dispose()
  } catch (error) {
    log.error('quit sequence failed', { error: error instanceof Error ? error.message : String(error) })
  }
  shutdownCore()
  app.exit(0)
}

// ───────────────────────────── ready ─────────────────────────────

async function onReady(): Promise<void> {
  // The default menu's accelerators would reload / close / zoom our windows.
  Menu.setApplicationMenu(null)

  const env = readRuntimeEnv()
  let requestQuit = (): void => {}
  let minimizedNotified = false
  const core = await createCoreServices({
    env,
    preloadFile: PRELOAD_FILE,
    onMainCloseRequest: (window) => {
      // Hidden to the tray only when a tray exists to bring it back (ARCHITECTURE.md 6.5).
      if (mainCloseAction(core.services.config.get().general.onClose, core.tray?.available ?? false) === 'quit') return requestQuit()
      window.hide()
      if (!minimizedNotified) {
        minimizedNotified = true
        core.services.notifier.show({ kind: 'minimized' })
      }
    },
    onQuitRequest: () => requestQuit()
  })
  requestQuit = () => void quit(() => core.shutdown())

  // One mutable object: later modules add their services (their factories read earlier ones only).
  const context = { ...core.services } as MainContext
  const platform = createPlatformServices(context)
  Object.assign(context, platform.services)
  const session = createSessionServices(context)
  Object.assign(context, session.services)
  core.attach(context)
  ctx = context

  registerCoreIpc(context, core)
  registerPlatformIpc(context)
  registerSessionIpc(context, session.manager)
  const missing = context.ipc.missing()
  if (missing.length > 0) throw new Error(`IPC channels without a handler: ${missing.join(', ')}`)

  installSessionSecurity(context)
  protocol.handle(APP_SCHEME, createAppProtocolHandler(RENDERER_ROOT, (fileUrl) => net.fetch(fileUrl)))
  if (env.devServerUrl === null && !existsSync(path.join(RENDERER_ROOT, 'index.html'))) {
    throw new Error(`renderer build not found in ${RENDERER_ROOT} (run "npm run build")`)
  }

  core.start()
  platform.start()
  session.start()
  context.log.child('app').info('started', { version: env.appVersion, platform: env.platform, e2e: E2E_FLAG, packaged: env.isPackaged })

  // Started at login: stay in the tray. Without a tray there would be no way to reach the app.
  if (!env.startHidden || !(core.tray?.available ?? false)) context.windows.showMain()

  app.on('activate', () => context.windows.showMain())
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    requestQuit()
  })
  // Quitting is always explicit (main window closed, Ctrl+Q, OS request): a session window that
  // closes while the main window is hidden must not end the app.
  app.on('window-all-closed', () => {})
}
