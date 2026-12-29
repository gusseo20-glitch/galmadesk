/**
 * State of the main window (Home + Settings), fed by `main:getInit` and the main-window events.
 * Plain TypeScript (no React, no DOM), so it is unit-tested with the fake bridge.
 *
 * Order matters (ARCHITECTURE.md 5.3): subscribe first, then call `main:getInit`. Main and the
 * preload hold events until that call is answered and the snapshot supersedes anything older, so
 * an event seen before the answer is ignored.
 */
import type { ConfigPatch, PublicConfig } from '@shared/config'
import type { ConfigUpdateResult, DeviceStatus, GalmaBridge, LocalServerStatus, MainInit, MainRoute, PeerEntry, SessionSummary } from '@shared/ipc'
import { createLifecycle, createStore, type ReadableStore, type WritableStore } from '../shared/lib/store'

export interface MainData {
  config: PublicConfig
  device: DeviceStatus
  localServer: LocalServerStatus
  peers: PeerEntry[]
  sessions: SessionSummary[]
  firstRun: boolean
  route: MainRoute
}

export type MainState = { status: 'loading' } | { status: 'error' } | ({ status: 'ready' } & MainData)

type Patch = Partial<MainData>

/** What one main-window event changes. */
export function applyPatch(state: MainState, patch: Patch): MainState {
  return state.status === 'ready' ? { ...state, ...patch } : state
}

export interface MainStore extends ReadableStore<MainState> {
  retain(): void
  release(): void
  /** Local navigation (main can also navigate with `main:navigate`). */
  navigate(route: MainRoute): void
  /** Hides the first-run welcome for this run. */
  dismissFirstRun(): void
  /** `config:update`; on success the new config is applied at once (the event confirms it). */
  updateConfig(patch: ConfigPatch): Promise<ConfigUpdateResult>
  /** Applies a config returned by another call (`security:setUnattendedPassword`). */
  acceptConfig(config: PublicConfig): void
  /** One-shot requests between views (Home asks Settings to open the password dialog). */
  readonly intents: WritableStore<MainIntents>
}

export interface MainIntents {
  /** Settings > Seguridad opens the unattended-password dialog when it is shown next. */
  passwordDialog: boolean
}

export function createMainStore(bridge: GalmaBridge): MainStore {
  const store = createStore<MainState>({ status: 'loading' })
  let unsubscribe: Array<() => void> = []
  let generation = 0

  const patch = (change: Patch): void => {
    store.setState((state) => applyPatch(state, change))
  }

  const start = (): void => {
    const mine = ++generation
    unsubscribe = [
      bridge.on('main:navigate', (route) => patch({ route })),
      bridge.on('config:changed', (config) => patch({ config })),
      bridge.on('device:status', (device) => patch({ device })),
      bridge.on('localServer:status', (localServer) => patch({ localServer })),
      bridge.on('peers:changed', (peers) => patch({ peers })),
      bridge.on('sessions:changed', (sessions) => patch({ sessions }))
    ]
    bridge.invoke('main:getInit').then(
      (init: MainInit) => {
        if (mine !== generation) return
        store.setState({ status: 'ready', ...init })
      },
      () => {
        if (mine === generation) store.setState({ status: 'error' })
      }
    )
  }

  const stop = (): void => {
    generation++
    for (const off of unsubscribe) off()
    unsubscribe = []
    store.setState({ status: 'loading' })
  }

  const lifecycle = createLifecycle(start, stop)
  const intents = createStore<MainIntents>({ passwordDialog: false })

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    retain: lifecycle.retain,
    release: lifecycle.release,
    navigate: (route) => patch({ route }),
    dismissFirstRun: () => patch({ firstRun: false }),
    async updateConfig(change) {
      const result = await bridge.invoke('config:update', change)
      if (result.ok) patch({ config: result.config })
      return result
    },
    acceptConfig: (config) => patch({ config }),
    intents
  }
}

// ───────────────────────────── derived views (pure) ─────────────────────────────

export type HomeStatus = 'unconfigured' | 'identity-error' | 'connecting' | 'online' | 'paused' | 'offline' | 'replaced'

/** The one status the "Este equipo" card shows. */
export function homeStatus(device: DeviceStatus): HomeStatus {
  if (device.identityError) return 'identity-error'
  const state = device.server.state
  if (state === 'online') return device.incomingPaused ? 'paused' : 'online'
  return state
}

export type RecentsTab = 'recent' | 'favorites'

function peerLabel(peer: PeerEntry): string {
  return (peer.alias ?? '').toLocaleLowerCase()
}

/** Rows of one tab, in display order, filtered by the search box (alias, reported name or id digits). */
export function listPeers(peers: ReadonlyArray<PeerEntry>, tab: RecentsTab, query: string): PeerEntry[] {
  const rows = peers.filter((peer) => (tab === 'favorites' ? peer.favorite : peer.lastConnectedAt !== null))
  rows.sort((a, b) => {
    const byTime = (b.lastConnectedAt ?? -1) - (a.lastConnectedAt ?? -1)
    if (tab === 'recent') return byTime || a.id.localeCompare(b.id)
    return peerLabel(a).localeCompare(peerLabel(b)) || byTime || a.id.localeCompare(b.id)
  })
  const needle = query.trim().toLocaleLowerCase()
  if (needle === '') return rows
  const digits = needle.replace(/[\s.\-\u00a0]/g, '')
  const numeric = /^[0-9]+$/.test(digits)
  return rows.filter((peer) => {
    if (numeric && peer.id.includes(digits)) return true
    return (peer.alias ?? '').toLocaleLowerCase().includes(needle) || (peer.name ?? '').toLocaleLowerCase().includes(needle)
  })
}

export type PresenceWord = 'online' | 'offline' | 'unknown'

/** Presence is only as good as our own connection: without it, "online" becomes "unknown" instead of lying. */
export function presenceOf(peer: PeerEntry, selfOnline: boolean): PresenceWord {
  if (peer.online === false) return 'offline'
  if (peer.online === true && selfOnline) return 'online'
  return 'unknown'
}

/** The host session shown in the Home banner, if somebody is connected to (or connecting to) this device. */
export function activeHostSession(sessions: ReadonlyArray<SessionSummary>): Extract<SessionSummary, { role: 'host' }> | null {
  for (const session of sessions) {
    if (session.role === 'host' && (session.phase === 'connected' || session.phase === 'reconnecting' || session.phase === 'negotiating')) return session
  }
  return null
}
