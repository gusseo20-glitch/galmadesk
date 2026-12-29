/**
 * State of the incoming-request dialog (accept.html), fed by `accept:getInit` and `accept:state`.
 * Plain TypeScript, unit-tested with the fake bridge. The decision itself is always validated
 * again by main (arm delay, expiry): this store never decides anything on its own.
 */
import type { AcceptRespondResult, AcceptState, GalmaBridge, IncomingRequest } from '@shared/ipc'
import type { Permissions } from '@shared/protocol'
import { createLifecycle, createStore, type ReadableStore } from '../shared/lib/store'

export type AcceptView =
  | { status: 'loading' }
  | { status: 'error' }
  | {
      status: 'ready'
      request: IncomingRequest
      /** `pending` until main says otherwise. */
      phase: AcceptState['status']
      /** A response is on its way to main. */
      sending: boolean
    }

export interface AcceptStore extends ReadableStore<AcceptView> {
  retain(): void
  release(): void
  /** Sends the decision. Resolves with main's verdict; nothing is sent while another answer is in flight. */
  respond(accept: boolean, permissions: Permissions, remember: boolean): Promise<AcceptRespondResult | null>
}

/** What to send: view is implicit, `control` can never be granted when this device cannot inject input. */
export function decisionPermissions(request: IncomingRequest, chosen: Permissions): Permissions {
  return { control: chosen.control && request.controlAvailable, clipboard: chosen.clipboard, files: chosen.files }
}

export function createAcceptStore(bridge: GalmaBridge): AcceptStore {
  const store = createStore<AcceptView>({ status: 'loading' })
  let off: (() => void) | null = null
  let generation = 0

  const apply = (state: AcceptState): void => {
    const view = store.getState()
    // before the snapshot: ignored, the snapshot supersedes it (ARCHITECTURE.md 5.3)
    if (view.status !== 'ready' || state.sessionId !== view.request.sessionId) return
    store.setState({ ...view, phase: state.status })
  }

  const start = (): void => {
    const mine = ++generation
    off = bridge.on('accept:state', apply)
    bridge.invoke('accept:getInit').then(
      (init) => {
        if (mine !== generation) return
        store.setState({ status: 'ready', request: init.request, phase: init.state.sessionId === init.request.sessionId ? init.state.status : 'pending', sending: false })
      },
      () => {
        if (mine === generation) store.setState({ status: 'error' })
      }
    )
  }

  const stop = (): void => {
    generation++
    off?.()
    off = null
    store.setState({ status: 'loading' })
  }

  const lifecycle = createLifecycle(start, stop)

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    retain: lifecycle.retain,
    release: lifecycle.release,
    async respond(accept, permissions, remember) {
      const view = store.getState()
      if (view.status !== 'ready' || view.phase !== 'pending' || view.sending) return null
      store.setState({ ...view, sending: true })
      const request = view.request
      let result: AcceptRespondResult
      try {
        result = await bridge.invoke('accept:respond', {
          sessionId: request.sessionId,
          accept,
          permissions: decisionPermissions(request, permissions),
          remember: accept && remember && request.canRemember
        })
      } catch {
        result = { ok: false, error: 'gone' }
      }
      const now = store.getState()
      if (now.status === 'ready' && now.request.sessionId === request.sessionId) {
        // 'too-early' leaves the dialog usable; anything else is final and main closes the window
        const phase = now.phase !== 'pending' ? now.phase : result.ok ? 'answered' : result.error === 'gone' ? 'expired' : 'pending'
        store.setState({ ...now, sending: false, phase })
      }
      return result
    }
  }
}
