import { describe, expect, it } from 'vitest'
import { CHAT_HISTORY_MAX } from '@shared/constants'
import type { ChatMessage, IndicatorInit } from '@shared/ipc'
import { createFakeBridge, type FakeInvokeHandlers } from '../shared/bridge/fake'
import { appendChat, createIndicatorStore, effectivePermissions, type HostSession } from './indicator-store'

function session(overrides: Partial<HostSession> = {}): HostSession {
  return {
    sessionId: 'h1',
    role: 'host',
    phase: 'connected',
    peer: { id: '218640775', alias: 'Portátil de Andrés', name: 'PC-Andrés', platform: 'darwin', appVersion: '0.1.0', fingerprint: 'AAAA' },
    trust: 'known',
    mode: 'interactive',
    permissions: { control: true, clipboard: true, files: false },
    connectedAt: 1000,
    ...overrides
  }
}

const message = (id: string, from: ChatMessage['from'] = 'remote'): ChatMessage => ({ id, from, text: `texto ${id}`, ts: 1 })

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

async function ready(init: Partial<IndicatorInit> = {}, handlers: FakeInvokeHandlers = {}) {
  const bridge = createFakeBridge({
    'indicator:getInit': () => ({ session: session(), chat: [], layout: 'expanded', controlAvailable: true, ...init }),
    'indicator:setLayout': () => undefined,
    'sessions:setPermissions': () => ({ ok: true }),
    'sessions:end': () => undefined,
    ...handlers
  })
  const store = createIndicatorStore(bridge)
  store.retain()
  await flush()
  const view = () => {
    const state = store.getState()
    if (state.status !== 'ready') throw new Error('not ready')
    return state
  }
  return { bridge, store, view }
}

describe('appendChat', () => {
  it('appends, ignores a repeated id from the same side, and bounds the history', () => {
    const one = appendChat([], message('a'))
    expect(appendChat(one, message('a'))).toBe(one)
    expect(appendChat(one, message('a', 'local'))).toHaveLength(2)
    let history: ChatMessage[] = []
    for (let i = 0; i < CHAT_HISTORY_MAX + 5; i++) history = appendChat(history, message(`m${i}`))
    expect(history).toHaveLength(CHAT_HISTORY_MAX)
    expect(history[0]?.id).toBe('m5')
  })
})

describe('effectivePermissions', () => {
  it('shows control off when the device cannot inject input', () => {
    expect(effectivePermissions({ control: true, clipboard: true, files: true }, false)).toEqual({ control: false, clipboard: true, files: true })
    expect(effectivePermissions({ control: true, clipboard: false, files: false }, true).control).toBe(true)
  })
})

describe('createIndicatorStore', () => {
  it('subscribes before reading the snapshot', async () => {
    const bridge = createFakeBridge({ 'indicator:getInit': () => ({ session: session(), chat: [], layout: 'expanded', controlAvailable: true }) })
    const store = createIndicatorStore(bridge)
    store.retain()
    expect(bridge.listenerCount('sessions:changed')).toBe(1)
    expect(bridge.listenerCount('chat:message')).toBe(1)
    expect(bridge.calls.map((call) => call.channel)).toEqual(['indicator:getInit'])
    await flush()
    expect(store.getState().status).toBe('ready')
  })

  it('follows its own session in sessions:changed and notices when it ends', async () => {
    const { bridge, view } = await ready()
    bridge.emit('sessions:changed', [session({ sessionId: 'other', permissions: { control: false, clipboard: false, files: false } }), session({ phase: 'reconnecting' })])
    expect(view().session?.phase).toBe('reconnecting')
    expect(view().session?.permissions.control).toBe(true)
    bridge.emit('sessions:changed', [])
    expect(view().session).toBeNull()
  })

  it('tells main about layout changes, once per change', async () => {
    const { bridge, store, view } = await ready()
    store.setLayout('collapsed')
    store.setLayout('collapsed')
    store.setLayout('expanded')
    expect(view().layout).toBe('expanded')
    expect(bridge.callsTo('indicator:setLayout')).toEqual([[{ layout: 'collapsed' }], [{ layout: 'expanded' }]])
  })

  it('revokes a permission through main and shows it at once', async () => {
    const { bridge, store, view } = await ready()
    const done = store.setPermission('control', false)
    expect(view().session?.permissions).toEqual({ control: false, clipboard: true, files: false })
    await expect(done).resolves.toBe(true)
    expect(bridge.callsTo('sessions:setPermissions')).toEqual([[{ sessionId: 'h1', permissions: { control: false, clipboard: true, files: false } }]])
  })

  it('puts the switch back when main refuses or the call fails', async () => {
    const refused = await ready({}, { 'sessions:setPermissions': () => ({ ok: false }) })
    await expect(refused.store.setPermission('files', true)).resolves.toBe(false)
    expect(refused.view().session?.permissions.files).toBe(false)

    const broken = await ready({}, {
      'sessions:setPermissions': () => {
        throw new Error('ipc')
      }
    })
    await expect(broken.store.setPermission('clipboard', false)).resolves.toBe(false)
    expect(broken.view().session?.permissions.clipboard).toBe(true)
  })

  it('never asks for control when the device cannot inject input', async () => {
    const { bridge, store, view } = await ready({ controlAvailable: false, session: session({ permissions: { control: false, clipboard: true, files: false } }) })
    await expect(store.setPermission('control', true)).resolves.toBe(false)
    expect(bridge.callsTo('sessions:setPermissions')).toEqual([])
    expect(view().session?.permissions.control).toBe(false)
  })

  it('opens the chat when the viewer writes, and counts nothing once it is open', async () => {
    const { bridge, view } = await ready()
    bridge.emit('chat:message', { sessionId: 'h1', message: message('r1') })
    expect(view().layout).toBe('chat')
    expect(view().chat.map((entry) => entry.id)).toEqual(['r1'])
    expect(view().unread).toBe(0)
    expect(bridge.callsTo('indicator:setLayout')).toEqual([[{ layout: 'chat' }]])
    bridge.emit('chat:message', { sessionId: 'h1', message: message('r1') })
    bridge.emit('chat:message', { sessionId: 'other', message: message('x') })
    expect(view().chat).toHaveLength(1)
  })

  it('sends chat text trimmed, appends the stored message and reports failures', async () => {
    const { bridge, store, view } = await ready({ layout: 'chat' }, { 'chat:send': ({ text }) => ({ ok: true, message: { id: 'l1', from: 'local', text, ts: 5 } }) })
    await expect(store.sendChat('   ')).resolves.toBe(false)
    await expect(store.sendChat('  hola  ')).resolves.toBe(true)
    expect(bridge.callsTo('chat:send')).toEqual([[{ sessionId: 'h1', text: 'hola' }]])
    expect(view().chat).toEqual([{ id: 'l1', from: 'local', text: 'hola', ts: 5 }])
    // main also echoes it as an event: it must not appear twice
    bridge.emit('chat:message', { sessionId: 'h1', message: { id: 'l1', from: 'local', text: 'hola', ts: 5 } })
    expect(view().chat).toHaveLength(1)
    bridge.handle({ 'chat:send': () => ({ ok: false }) })
    await expect(store.sendChat('otra')).resolves.toBe(false)
    expect(view().chat).toHaveLength(1)
  })

  it('ends the session on disconnect, and does nothing once it is over', async () => {
    const { bridge, store } = await ready()
    store.disconnect()
    expect(bridge.callsTo('sessions:end')).toEqual([[{ sessionId: 'h1' }]])
    bridge.emit('sessions:changed', [])
    store.disconnect()
    await expect(store.setPermission('files', true)).resolves.toBe(false)
    await expect(store.sendChat('hola')).resolves.toBe(false)
    expect(bridge.callsTo('sessions:end')).toHaveLength(1)
  })
})
