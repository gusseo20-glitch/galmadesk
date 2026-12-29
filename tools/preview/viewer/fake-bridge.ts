// A GalmaBridge that plays main: answers the viewer channels from a script and lets the preview
// (or a Playwright script) push `viewer:state` changes.
import type { AppInfo, GalmaBridge, IpcEventChannel, IpcEventMap, IpcInvokeChannel, ViewerInit, ViewerState } from '@shared/ipc'
import type { LogEntry } from './fake-connection'
import { stateOf, type PreviewParams } from './scenario'

export interface FakeBridge extends GalmaBridge {
  emit<K extends IpcEventChannel>(channel: K, ...args: IpcEventMap[K]): void
  /** Push a new viewer state as main would. */
  setState(state: ViewerState): void
  readonly state: ViewerState
  /** Called when the scripted flow needs the connection to follow (accept, end). */
  hooks: { onAccepted?: () => void; onEnded?: (by: 'local' | 'remote') => void }
}

export function createFakeBridge(params: PreviewParams, initial: ViewerState, log: (entry: LogEntry) => void): FakeBridge {
  type AnyListener = (...args: unknown[]) => void
  const listeners = new Map<string, Set<AnyListener>>()
  let state = initial
  let attemptsLeft = 5

  const emit = <K extends IpcEventChannel>(channel: K, ...args: IpcEventMap[K]): void => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(...args)
  }
  const setState = (next: ViewerState): void => {
    state = next
    emit('viewer:state', next)
  }
  const later = (fn: () => void, ms: number): void => {
    setTimeout(fn, ms)
  }
  const accept = (mode: 'interactive' | 'password'): void => {
    const base = { sessionId: state.sessionId, attempt: state.attempt, peer: state.peer, trust: state.trust, viewOnly: state.viewOnly, sas: '582 107', mode, granted: params.permissions }
    setState({ ...base, phase: 'negotiating' })
    later(() => {
      bridge.hooks.onAccepted?.()
      setState({ ...base, phase: 'connected', connectedAt: Date.now() })
    }, 500)
  }

  const info: AppInfo = {
    name: 'GalmaDesk',
    version: '0.1.0',
    platform: params.platform,
    role: 'viewer',
    isPackaged: false,
    e2e: params.e2e,
    arch: 'x64',
    appearance: { language: params.lang, theme: params.theme },
    versions: { electron: 'preview', chrome: 'preview', node: 'preview' }
  }
  const init = (): ViewerInit => ({ state, prefs: params.prefs, downloadsDir: params.platform === 'win32' ? 'C:\\Users\\Lucía\\Downloads\\GalmaDesk' : '/home/lucia/Descargas/GalmaDesk', self: { name: 'Portátil de Lucía', platform: params.platform } })

  const invoke = (channel: IpcInvokeChannel, ...args: unknown[]): Promise<unknown> => {
    log({ kind: 'call', name: channel, data: channel === 'viewer:submitPassword' ? { remember: (args[0] as { remember: boolean }).remember, length: (args[0] as { password: string }).password.length } : args[0] })
    switch (channel) {
      case 'app:getInfo':
        return Promise.resolve(info)
      case 'viewer:getInit':
        return Promise.resolve(init())
      case 'viewer:submitPassword': {
        const { password } = args[0] as { password: string }
        if (state.phase !== 'awaiting-auth') return Promise.resolve()
        const awaiting = state
        setState({ sessionId: state.sessionId, attempt: state.attempt, peer: state.peer, trust: state.trust, viewOnly: state.viewOnly, phase: 'authorizing', sas: awaiting.sas })
        later(() => {
          if (password === 'correcta-2026') accept('password')
          else {
            attemptsLeft -= 1
            const locked = attemptsLeft <= 0
            setState({ ...awaiting, password: { status: locked ? 'locked' : 'wrong', attemptsLeft: Math.max(0, attemptsLeft), retryAt: locked ? Date.now() + 30_000 : null, usedSaved: false } })
            if (locked) attemptsLeft = 1
          }
        }, 600)
        return Promise.resolve()
      }
      case 'viewer:end': {
        if (state.phase === 'ended') {
          log({ kind: 'call', name: 'window-closed' })
          return Promise.resolve()
        }
        const connectedAt = 'connectedAt' in state ? state.connectedAt : null
        bridge.hooks.onEnded?.('local')
        setState({ sessionId: state.sessionId, attempt: state.attempt, peer: state.peer, trust: state.trust, viewOnly: state.viewOnly, phase: 'ended', outcome: { kind: 'ended', reason: connectedAt === null ? 'cancelled' : 'hangup', by: 'local' }, connectedAt, endedAt: Date.now(), canRetry: true })
        return Promise.resolve()
      }
      case 'viewer:retry': {
        const { want, trustNewKey } = args[0] as { want: 'interactive' | 'password'; trustNewKey: boolean }
        if (state.phase !== 'ended') return Promise.resolve({ ok: false, error: 'internal' })
        if (!state.canRetry) return Promise.resolve({ ok: false, error: 'server-offline' })
        const attempt = state.attempt + 1
        const trust = trustNewKey ? ('key-changed' as const) : state.trust
        setState({ ...stateOf('connecting', params, attempt), trust })
        later(() => {
          const awaiting = stateOf(want === 'password' ? 'password-only' : 'waiting', params, attempt)
          setState(awaiting.phase === 'awaiting-auth' ? { ...awaiting, trust, expiresAt: Date.now() + 30_000 } : awaiting)
          if (want === 'interactive' && params.flow) later(() => state.phase === 'awaiting-auth' && accept('interactive'), 2500)
        }, 700)
        return Promise.resolve({ ok: true })
      }
      case 'files:pick':
        return Promise.resolve([
          { path: '/home/lucia/Documentos/instalador-impresora.zip', name: 'instalador-impresora.zip', size: 48_000_000 },
          { path: '/home/lucia/Documentos/guia-rapida.pdf', name: 'guia-rapida.pdf', size: 212_000 }
        ])
      case 'files:showInFolder':
        return Promise.resolve()
      default:
        return Promise.reject(new Error(`preview bridge: channel ${channel} is not available to the viewer UI`))
    }
  }

  const bridge: FakeBridge = {
    invoke: invoke as GalmaBridge['invoke'],
    send(channel, ...args) {
      log({ kind: 'call', name: `send:${channel}`, data: args[0] })
    },
    on(channel, listener) {
      let set = listeners.get(channel)
      if (!set) listeners.set(channel, (set = new Set()))
      const entry = listener as unknown as AnyListener
      set.add(entry)
      return () => {
        set.delete(entry)
      }
    },
    getPathForFile(file) {
      return file.name.startsWith('nopath') ? '' : `/home/lucia/Escritorio/${file.name}`
    },
    emit,
    setState,
    get state() {
      return state
    },
    hooks: {}
  }

  if (params.flow) {
    // connect -> wait -> the host accepts -> connected
    later(() => {
      const waiting = stateOf('waiting', params)
      if (state.phase === 'requesting' && waiting.phase === 'awaiting-auth') setState({ ...waiting, expiresAt: Date.now() + 30_000 })
    }, 900)
    later(() => state.phase === 'awaiting-auth' && state.password.status === 'idle' && accept('interactive'), 4000)
  }
  return bridge
}
