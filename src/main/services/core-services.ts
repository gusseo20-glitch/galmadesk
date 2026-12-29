/**
 * M2 main-core: creates the core services and wires the events that feed the main window
 * (`device:status`, `peers:changed`, `config:changed`, `localServer:status`, `app:appearance`).
 *
 * The factory touches no service of another module; `start()` subscribes to them through the
 * context it is given by the composition root.
 */
import { app, clipboard, safeStorage } from 'electron'
import { fingerprint } from '@core/identity'
import { unattendedOffered } from '@shared/config'
import type { DeviceStatus, MainInit, PeerEntry } from '@shared/ipc'
import { fromB64u } from '@core/encoding'
import { createTypedIpc } from '../ipc/typed'
import { createWindowManager, type WindowManagerHandle, type WindowManagerOptions } from '../windows/window-manager'
import { autostartCommand, trayHostAvailable, trayIconDirs, xdgConfigHome } from '../env'
import { createTray, type TrayHandle } from '../tray'
import { createAppearance } from './appearance'
import { applyAutostart } from './autostart'
import { createConfigStore } from './config'
import { loadIdentity } from './identity'
import { createLocalServer } from './local-server'
import { createLogger } from './logger'
import { loadSealer } from './seal'
import { createNotifier } from './notifier'
import { createPeerStore, type PeerStoreHandle } from './peers'
import type { CoreServices, MainContext, ModuleHandle, RuntimeEnv } from './types'

export interface CoreOptions {
  env: RuntimeEnv
  /** Absolute path of the bundled preload script. */
  preloadFile: string
  onMainCloseRequest: NonNullable<WindowManagerOptions['onMainCloseRequest']>
  onQuitRequest: NonNullable<WindowManagerOptions['onQuitRequest']>
}

export interface CoreHandle extends ModuleHandle<CoreServices> {
  /** The context of the whole app; set by the composition root before `start()`. */
  attach(ctx: MainContext): void
  /** Snapshots composed from the services of all three modules (ARCHITECTURE.md 5.2). */
  deviceStatus(): DeviceStatus
  peerEntries(): PeerEntry[]
  mainInit(): MainInit
  /** The tray, once `start()` created it; null before. `available` is false when no tray can exist. */
  readonly tray: TrayHandle | null
  /** App exit: pending writes go to disk, windows are destroyed. */
  shutdown(): void
}

/** `peers:changed` is sent at most once per this many milliseconds (ipc.ts). */
const PEERS_COALESCE_MS = 100

/** Fingerprint of a pinned key given in wire form; '' when it cannot be decoded. */
function pinFingerprint(pub: string): string {
  try {
    return fingerprint(fromB64u(pub))
  } catch {
    return ''
  }
}

export async function createCoreServices(options: CoreOptions): Promise<CoreHandle> {
  const { env } = options
  const log = createLogger({ dir: env.logsDir, stderr: env.e2e || !env.isPackaged })
  // A7: what decides who may connect is sealed on disk; the key comes first.
  const sealer = await loadSealer({ userDataDir: env.userDataDir, safeStorage, log: log.child('seal') })
  const config = createConfigStore({ env, log: log.child('config'), sealer })
  const identity = await loadIdentity({ userDataDir: env.userDataDir, safeStorage, log: log.child('identity') })
  const peers: PeerStoreHandle = createPeerStore({ userDataDir: env.userDataDir, log: log.child('peers'), sealer, safeStorage })
  const appearance = createAppearance(config, env)
  // Declared before the notifier: a click on a notification opens the main window.
  let showMain = (): void => {}
  const notifier = createNotifier({ log: log.child('notifier'), e2e: env.e2e, language: () => appearance.current().language, onClick: () => showMain() })
  const windows: WindowManagerHandle = createWindowManager({
    preloadFile: options.preloadFile,
    devServerUrl: env.devServerUrl,
    e2e: env.e2e,
    log: log.child('windows'),
    theme: () => appearance.current().theme,
    onMainCloseRequest: options.onMainCloseRequest,
    onQuitRequest: options.onQuitRequest
  })
  showMain = () => windows.showMain()
  const ipc = createTypedIpc({ resolveWindow: (id) => windows.infoOf(id), devServerUrl: env.devServerUrl, log: log.child('ipc') })
  windows.bindIpc(ipc)
  const localServer = createLocalServer({ config, log: log.child('local-server'), userDataDir: env.userDataDir, appVersion: env.appVersion })

  let ctx: MainContext | null = null
  const context = (): MainContext => {
    if (!ctx) throw new Error('core services used before the context was attached')
    return ctx
  }

  const deviceStatus = (): DeviceStatus => {
    const c = context()
    return {
      id: c.signaling.deviceId,
      deviceName: config.get().general.deviceName,
      fingerprint: identity.error ? '' : identity.fingerprint,
      identityError: identity.error,
      server: c.signaling.status,
      incomingPaused: c.sessions.incomingPaused,
      unattendedActive: unattendedOffered(config.get()),
      capability: c.capability.get(),
      securityNotice: config.securityReset ? 'unattended-reset' : peers.pinsReset ? 'pins-reset' : null
    }
  }

  const peerEntries = (): PeerEntry[] => {
    const c = context()
    const server = c.signaling.serverName
    if (server === null) return []
    return peers.list(server).map((record) => ({
      id: record.id,
      alias: record.alias,
      name: record.name,
      platform: record.platform,
      favorite: record.favorite,
      lastConnectedAt: record.lastOutgoingAt,
      online: c.signaling.presenceOf(record.id),
      savedPassword: record.hasSavedPassword,
      pin: record.pin ? { fingerprint: pinFingerprint(record.pin.pub), since: record.pin.since } : null
    }))
  }

  const mainInit = (): MainInit => ({
    config: config.getPublic(),
    device: deviceStatus(),
    localServer: localServer.status,
    peers: peerEntries(),
    sessions: context().sessions.list(),
    firstRun: config.firstRun,
    route: windows.pendingRoute
  })

  let peersTimer: ReturnType<typeof setTimeout> | null = null
  const peersChanged = (): void => {
    if (peersTimer) return
    peersTimer = setTimeout(() => {
      peersTimer = null
      windows.broadcast('peers:changed', peerEntries())
    }, PEERS_COALESCE_MS)
  }
  const statusChanged = (): void => windows.broadcast('device:status', deviceStatus())

  let tray: TrayHandle | null = null
  const autostart = (enabled: boolean): void => {
    applyAutostart(enabled, {
      platform: process.platform,
      e2e: env.e2e,
      command: autostartCommand(),
      configHome: xdgConfigHome(),
      setLoginItem: (settings) => app.setLoginItemSettings(settings),
      log: log.child('autostart')
    })
  }

  return {
    get tray() {
      return tray
    },
    services: { env, log, config, identity, peers, appearance, notifier, ipc, windows, localServer },
    attach(value) {
      ctx = value
    },
    deviceStatus,
    peerEntries,
    mainInit,
    start() {
      const c = context()
      config.on('changed', (next, prev) => {
        windows.broadcast('config:changed', config.getPublic())
        statusChanged()
        if (next.general.autostart !== prev.general.autostart) autostart(next.general.autostart)
      })
      // Keeps the login item pointing at the current location of the app (a moved AppImage, an update).
      if (config.get().general.autostart) autostart(true)
      tray = createTray({
        platform: process.platform,
        log: log.child('tray'),
        iconDirs: trayIconDirs(),
        hostAvailable: trayHostAvailable(),
        language: () => appearance.current().language,
        windows,
        sessions: c.sessions,
        signaling: c.signaling,
        copyText: (text) => void Promise.resolve(clipboard.writeText(text)).catch(() => {}),
        quit: options.onQuitRequest
      })
      appearance.on('changed', (next) => {
        windows.broadcast('app:appearance', next)
        tray?.refresh()
      })
      localServer.on('changed', (status) => windows.broadcast('localServer:status', status))
      peers.on('changed', peersChanged)
      c.signaling.on('status', statusChanged)
      c.signaling.on('registered', () => {
        statusChanged()
        peersChanged()
      })
      c.signaling.on('presence', peersChanged)
      c.sessions.on('incomingPaused', statusChanged)
      c.capability.on('changed', statusChanged)
      void localServer.start()
    },
    shutdown() {
      if (peersTimer) clearTimeout(peersTimer)
      tray?.destroy()
      peers.flush()
      windows.destroyAll()
      ipc.dispose()
    }
  }
}
