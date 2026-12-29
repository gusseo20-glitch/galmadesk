/**
 * State of the host session indicator (indicator.html), fed by `indicator:getInit`,
 * `sessions:changed` and `chat:message`. Plain TypeScript, unit-tested with the fake bridge.
 *
 * Permissions are owned by main: a toggle is shown optimistically and reverted when main refuses
 * or does not confirm. The indicator can be collapsed but never closed while the session lives.
 */
import { CHAT_HISTORY_MAX } from '@shared/constants'
import type { ChatMessage, GalmaBridge, IndicatorLayout, SessionSummary } from '@shared/ipc'
import type { PermissionName, Permissions } from '@shared/protocol'
import { createLifecycle, createStore, type ReadableStore } from '../shared/lib/store'

export type HostSession = Extract<SessionSummary, { role: 'host' }>

export type IndicatorView =
  | { status: 'loading' }
  | { status: 'error' }
  | {
      status: 'ready'
      /** null once the session is over (main closes the window). */
      session: HostSession | null
      chat: ChatMessage[]
      layout: IndicatorLayout
      controlAvailable: boolean
      /** Messages from the viewer that arrived while the chat was not shown. */
      unread: number
    }

export interface IndicatorStore extends ReadableStore<IndicatorView> {
  retain(): void
  release(): void
  setLayout(layout: IndicatorLayout): void
  /** Grants or revokes one permission of the session. */
  setPermission(name: PermissionName, granted: boolean): Promise<boolean>
  sendChat(text: string): Promise<boolean>
  disconnect(): void
}

/** Appends a message unless one with the same id is already there; keeps the history bounded. */
export function appendChat(history: ReadonlyArray<ChatMessage>, message: ChatMessage): ChatMessage[] {
  if (history.some((entry) => entry.id === message.id && entry.from === message.from)) return history as ChatMessage[]
  const next = [...history, message]
  return next.length > CHAT_HISTORY_MAX ? next.slice(next.length - CHAT_HISTORY_MAX) : next
}

/** What the toggles show: `control` can never be on when this device cannot inject input. */
export function effectivePermissions(permissions: Permissions, controlAvailable: boolean): Permissions {
  return { ...permissions, control: permissions.control && controlAvailable }
}

export function createIndicatorStore(bridge: GalmaBridge): IndicatorStore {
  const store = createStore<IndicatorView>({ status: 'loading' })
  let unsubscribe: Array<() => void> = []
  let generation = 0

  // before the snapshot: ignored, the snapshot supersedes it (ARCHITECTURE.md 5.3)
  const whenReady = (change: () => void): void => {
    if (store.getState().status === 'ready') change()
  }

  const applyLayout = (layout: IndicatorLayout): void => {
    store.setState((view) => (view.status === 'ready' ? { ...view, layout, unread: layout === 'chat' ? 0 : view.unread } : view))
    void bridge.invoke('indicator:setLayout', { layout }).catch(() => undefined)
  }

  const start = (): void => {
    const mine = ++generation
    unsubscribe = [
      bridge.on('sessions:changed', (sessions) =>
        whenReady(() =>
          store.setState((view) => {
            if (view.status !== 'ready' || !view.session) return view
            const id = view.session.sessionId
            const session = sessions.find((entry): entry is HostSession => entry.role === 'host' && entry.sessionId === id) ?? null
            return { ...view, session }
          })
        )
      ),
      bridge.on('chat:message', (event) =>
        whenReady(() => {
          const view = store.getState()
          if (view.status !== 'ready' || !view.session || event.sessionId !== view.session.sessionId) return
          const chat = appendChat(view.chat, event.message)
          if (chat === view.chat) return
          const fromViewer = event.message.from === 'remote'
          if (fromViewer && view.layout !== 'chat') {
            // the host user must see what the viewer writes: open the conversation
            store.setState({ ...view, chat, unread: view.unread + 1 })
            applyLayout('chat')
          } else {
            store.setState({ ...view, chat })
          }
        })
      )
    ]
    bridge.invoke('indicator:getInit').then(
      (init) => {
        if (mine !== generation) return
        store.setState({ status: 'ready', session: init.session, chat: init.chat.slice(-CHAT_HISTORY_MAX), layout: init.layout, controlAvailable: init.controlAvailable, unread: 0 })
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

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    retain: lifecycle.retain,
    release: lifecycle.release,
    setLayout(layout) {
      const view = store.getState()
      if (view.status === 'ready' && view.layout !== layout) applyLayout(layout)
    },
    async setPermission(name, granted) {
      const view = store.getState()
      if (view.status !== 'ready' || !view.session) return false
      if (name === 'control' && granted && !view.controlAvailable) return false
      const session = view.session
      const before = session.permissions
      const wanted: Permissions = { ...before, [name]: granted }
      store.setState({ ...view, session: { ...session, permissions: wanted } })
      let ok = false
      try {
        ok = (await bridge.invoke('sessions:setPermissions', { sessionId: session.sessionId, permissions: wanted })).ok
      } catch {
        ok = false
      }
      if (!ok) {
        // put back what main last told us, unless a newer state arrived meanwhile
        store.setState((now) => (now.status === 'ready' && now.session && now.session.sessionId === session.sessionId && now.session.permissions === wanted ? { ...now, session: { ...now.session, permissions: before } } : now))
      }
      return ok
    },
    async sendChat(text) {
      const view = store.getState()
      const body = text.trim()
      if (view.status !== 'ready' || !view.session || body === '') return false
      try {
        const result = await bridge.invoke('chat:send', { sessionId: view.session.sessionId, text: body })
        if (!result.ok) return false
        store.setState((now) => (now.status === 'ready' ? { ...now, chat: appendChat(now.chat, result.message) } : now))
        return true
      } catch {
        return false
      }
    },
    disconnect() {
      const view = store.getState()
      if (view.status === 'ready' && view.session) void bridge.invoke('sessions:end', { sessionId: view.session.sessionId }).catch(() => undefined)
    }
  }
}
