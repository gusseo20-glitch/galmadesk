/**
 * LocalServerService: the signaling server embedded in the app for LAN mode (ARCHITECTURE.md 6.2).
 *
 * It follows `network.localServer` of the config by itself: enabling, disabling or changing the port
 * stops and starts the server. The server listens on every interface (other devices of the LAN dial
 * it by address); this device reaches it at `ws://127.0.0.1:<port>/ws` (`effectiveServerUrl`).
 * A failed start is reported in the status (`port-in-use` / `failed`) and retried on the next
 * configuration change.
 */
import os from 'node:os'
import path from 'node:path'
import { SIGNALING_PATH } from '@shared/constants'
import { createEmitter } from '@shared/emitter'
import type { LocalServerStatus } from '@shared/ipc'
import { startServer, type EmbeddedServer, type EmbeddedServerOptions } from '../../../server/embed'
import type { ConfigStore, LocalServerService, Logger } from '../types'

/** Sub-directory of userData that holds the registry of the embedded server. */
export const LOCAL_SERVER_DIR = 'local-server'

export interface LocalServerOptions {
  config: Pick<ConfigStore, 'get' | 'on'>
  log: Logger
  userDataDir: string
  appVersion: string
  /** Injected by tests; defaults to the real `startServer`. */
  startServer?: (options: EmbeddedServerOptions) => Promise<EmbeddedServer>
  /** Injected by tests; defaults to `os.networkInterfaces()`. */
  networkInterfaces?: () => ReturnType<typeof os.networkInterfaces>
}

/**
 * URLs other devices of the LAN can type: one per IPv4 address of a network interface that is not
 * the loopback, in the order the OS lists them. IPv6 is left out (link-local addresses need a zone
 * id and are useless to type by hand).
 */
export function lanUrls(port: number, interfaces: ReturnType<typeof os.networkInterfaces>): string[] {
  const urls: string[] = []
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue
      const url = `ws://${entry.address}:${port}${SIGNALING_PATH}`
      if (!urls.includes(url)) urls.push(url)
    }
  }
  return urls
}

export function createLocalServer(options: LocalServerOptions): LocalServerService {
  const { config, log } = options
  const start = options.startServer ?? startServer
  const interfaces = options.networkInterfaces ?? ((): ReturnType<typeof os.networkInterfaces> => os.networkInterfaces())
  const emitter = createEmitter<{ changed: [status: LocalServerStatus] }>()

  let server: EmbeddedServer | null = null
  let state: LocalServerStatus['state'] = 'stopped'
  let error: LocalServerStatus['error'] = null
  /** Port of the running server, or of the last start attempt. */
  let port = config.get().network.localServer.port
  /** `start()` was called and `stop()` was not: the service follows the config. */
  let following = false
  /** Reconciliations run one after the other. */
  let chain: Promise<void> = Promise.resolve()

  const status = (): LocalServerStatus => ({
    state,
    port: state === 'stopped' ? config.get().network.localServer.port : port,
    urls: state === 'running' ? lanUrls(port, interfaces()) : [],
    error
  })

  const set = (nextState: LocalServerStatus['state'], nextError: LocalServerStatus['error'] = null): void => {
    if (state === nextState && error === nextError) return
    state = nextState
    error = nextError
    emitter.emit('changed', status())
  }

  const close = async (): Promise<void> => {
    const old = server
    server = null
    if (!old) return
    try {
      await old.close()
    } catch (cause) {
      log.warn('embedded server: close failed', { error: cause instanceof Error ? cause.message : String(cause) })
    }
  }

  const reconcile = async (): Promise<void> => {
    const want = following ? config.get().network.localServer : { enabled: false, port }
    if (server && (!want.enabled || want.port !== port)) await close()
    if (!want.enabled) {
      set('stopped')
      return
    }
    if (server) return
    port = want.port
    // From `error` straight to the new result: a retry does not flash "starting".
    if (state !== 'error') set('starting')
    try {
      server = await start({
        host: '0.0.0.0',
        port,
        dataDir: path.join(options.userDataDir, LOCAL_SERVER_DIR),
        serverVersion: options.appVersion,
        log: (entry) => {
          const { level, msg, ...meta } = entry
          if (level !== 'debug') log[level](`embedded server: ${msg}`, meta)
        }
      })
      log.info('embedded server: listening', { port })
      set('running')
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | null)?.code
      log.warn('embedded server: start failed', { port, code: code ?? null, error: cause instanceof Error ? cause.message : String(cause) })
      const nextError = code === 'EADDRINUSE' ? 'port-in-use' : 'failed'
      if (state === 'error' && error !== nextError) state = 'starting'
      set('error', nextError)
    }
  }

  const apply = (): Promise<void> => {
    chain = chain.then(reconcile, reconcile)
    return chain
  }

  config.on('changed', (next, prev) => {
    if (!following) return
    const a = next.network.localServer
    const b = prev.network.localServer
    // An unrelated change still retries a failed start (the port may be free by now).
    if (a.enabled !== b.enabled || a.port !== b.port || (state === 'error' && a.enabled)) void apply()
  })

  return {
    on: emitter.on,
    once: emitter.once,
    off: emitter.off,
    get status() {
      return status()
    },
    start() {
      following = true
      return apply()
    },
    stop() {
      following = false
      return apply()
    }
  }
}
