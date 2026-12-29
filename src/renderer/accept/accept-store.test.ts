import { describe, expect, it } from 'vitest'
import type { AcceptInit, AcceptRespondResult, IncomingRequest } from '@shared/ipc'
import { createFakeBridge } from '../shared/bridge/fake'
import { createAcceptStore, decisionPermissions } from './accept-store'

function request(overrides: Partial<IncomingRequest> = {}): IncomingRequest {
  return {
    sessionId: 's1',
    viewer: { id: '218640775', alias: null, name: 'PC-Andrés', platform: 'darwin', appVersion: '0.1.0', fingerprint: 'AAAA' },
    trust: 'new',
    sas: '482 913',
    permissions: { control: true, clipboard: true, files: false },
    controlAvailable: true,
    canRemember: false,
    receivedAt: 1000,
    lastConnectedAt: null,
    expiresAt: 61_000,
    armedAt: 2000,
    ...overrides
  }
}

const init = (overrides: Partial<IncomingRequest> = {}, status: AcceptInit['state']['status'] = 'pending'): AcceptInit => ({ request: request(overrides), state: { sessionId: 's1', status } })

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

async function ready(initial: AcceptInit, respond: (decision: unknown) => AcceptRespondResult | Promise<AcceptRespondResult> = () => ({ ok: true })) {
  const bridge = createFakeBridge({ 'accept:getInit': () => initial, 'accept:respond': (decision) => respond(decision) })
  const store = createAcceptStore(bridge)
  store.retain()
  await flush()
  return { bridge, store }
}

describe('decisionPermissions', () => {
  it('never grants control when this device cannot inject input', () => {
    expect(decisionPermissions(request({ controlAvailable: false }), { control: true, clipboard: true, files: true })).toEqual({ control: false, clipboard: true, files: true })
    expect(decisionPermissions(request(), { control: true, clipboard: false, files: false })).toEqual({ control: true, clipboard: false, files: false })
  })
})

describe('createAcceptStore', () => {
  it('subscribes before reading the snapshot and shows the request', async () => {
    const bridge = createFakeBridge({ 'accept:getInit': () => init() })
    const store = createAcceptStore(bridge)
    store.retain()
    expect(bridge.listenerCount('accept:state')).toBe(1)
    expect(bridge.calls.map((call) => call.channel)).toEqual(['accept:getInit'])
    expect(store.getState()).toEqual({ status: 'loading' })
    await flush()
    const view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('pending')
  })

  it('starts in the state main reports (a request cancelled before the window was ready)', async () => {
    const { store } = await ready(init({}, 'cancelled'))
    const view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('cancelled')
  })

  it('follows accept:state for its own session only', async () => {
    const { bridge, store } = await ready(init())
    bridge.emit('accept:state', { sessionId: 'other', status: 'cancelled' })
    let view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('pending')
    bridge.emit('accept:state', { sessionId: 's1', status: 'expired' })
    view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('expired')
  })

  it('sends a rejection with the request id and never remembers it', async () => {
    const { bridge, store } = await ready(init({ canRemember: true }))
    await store.respond(false, { control: true, clipboard: true, files: true }, true)
    expect(bridge.callsTo('accept:respond')).toEqual([[{ sessionId: 's1', accept: false, permissions: { control: true, clipboard: true, files: true }, remember: false }]])
    const view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('answered')
  })

  it('sends the chosen permissions; remember only when it is offered', async () => {
    const offered = await ready(init({ canRemember: true }))
    await offered.store.respond(true, { control: false, clipboard: true, files: false }, true)
    expect(offered.bridge.callsTo('accept:respond')[0]).toEqual([{ sessionId: 's1', accept: true, permissions: { control: false, clipboard: true, files: false }, remember: true }])

    const notOffered = await ready(init({ canRemember: false, controlAvailable: false }))
    await notOffered.store.respond(true, { control: true, clipboard: true, files: false }, true)
    expect(notOffered.bridge.callsTo('accept:respond')[0]).toEqual([{ sessionId: 's1', accept: true, permissions: { control: false, clipboard: true, files: false }, remember: false }])
  })

  it('stays pending when main says the accept came too early, so the user can press again', async () => {
    let verdict: AcceptRespondResult = { ok: false, error: 'too-early' }
    const { bridge, store } = await ready(init(), () => verdict)
    await expect(store.respond(true, { control: false, clipboard: false, files: false }, false)).resolves.toEqual({ ok: false, error: 'too-early' })
    let view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('pending')
    expect(view.status === 'ready' && view.sending).toBe(false)
    verdict = { ok: true }
    await store.respond(true, { control: false, clipboard: false, files: false }, false)
    view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('answered')
    expect(bridge.callsTo('accept:respond')).toHaveLength(2)
  })

  it('treats a request that is gone, or a failed call, as over', async () => {
    const gone = await ready(init(), () => ({ ok: false, error: 'gone' }))
    await gone.store.respond(true, { control: false, clipboard: false, files: false }, false)
    let view = gone.store.getState()
    expect(view.status === 'ready' && view.phase).toBe('expired')

    const broken = await ready(init(), () => {
      throw new Error('ipc closed')
    })
    await expect(broken.store.respond(false, { control: false, clipboard: false, files: false }, false)).resolves.toEqual({ ok: false, error: 'gone' })
    view = broken.store.getState()
    expect(view.status === 'ready' && view.phase).toBe('expired')
  })

  it('sends nothing twice while an answer is in flight, nor after the request is over', async () => {
    let release: (result: AcceptRespondResult) => void = () => undefined
    const { bridge, store } = await ready(init(), () => new Promise<AcceptRespondResult>((resolve) => (release = resolve)))
    const first = store.respond(true, { control: false, clipboard: false, files: false }, false)
    await expect(store.respond(false, { control: false, clipboard: false, files: false }, false)).resolves.toBeNull()
    release({ ok: true })
    await first
    await expect(store.respond(true, { control: true, clipboard: true, files: true }, false)).resolves.toBeNull()
    expect(bridge.callsTo('accept:respond')).toHaveLength(1)
  })

  it('keeps what main said if the request was cancelled while the answer travelled', async () => {
    let release: (result: AcceptRespondResult) => void = () => undefined
    const { bridge, store } = await ready(init(), () => new Promise<AcceptRespondResult>((resolve) => (release = resolve)))
    const pending = store.respond(true, { control: false, clipboard: false, files: false }, false)
    bridge.emit('accept:state', { sessionId: 's1', status: 'cancelled' })
    release({ ok: false, error: 'gone' })
    await pending
    const view = store.getState()
    expect(view.status === 'ready' && view.phase).toBe('cancelled')
  })
})
