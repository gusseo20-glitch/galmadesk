import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigPatch } from '@shared/config'
import type { AppInfo, ConfigUpdateResult, MainInit, WindowRole } from '@shared/ipc'
// The bare specifier 'electron' is aliased to this same file by vitest.config.ts.
import { __resetElectronMock, FakeWebContents, ipcMain } from '../../../test/mocks/electron'
import { createFakeIpc } from './testing'
import { createTypedIpc, IPC_EVENT_QUEUE_MAX, type IpcCaller, type IpcIncomingEvent, type TypedIpc } from './typed'

// `electron` is the hand-written mock (vitest alias): its ipcMain records handlers and is an EventEmitter.
const mock = ipcMain as unknown as {
  handlers: Map<string, (event: IpcIncomingEvent, ...args: unknown[]) => unknown>
  emit(channel: string, event: IpcIncomingEvent, ...args: unknown[]): boolean
  listenerCount(channel: string): number
}

const windows = new Map<number, { role: WindowRole; sessionId: string | null }>()
const warn = vi.fn()
let ipc: TypedIpc

function makeWindow(role: WindowRole, sessionId: string | null = null): FakeWebContents {
  const contents = new FakeWebContents()
  windows.set(contents.id, { role, sessionId })
  return contents
}
const eventFrom = (contents: FakeWebContents, frame: { origin: string; url: string } | null = contents.mainFrame): IpcIncomingEvent => ({
  sender: contents,
  senderFrame: frame
})
const invoke = async (contents: FakeWebContents, channel: string, ...args: unknown[]): Promise<unknown> => {
  const handler = mock.handlers.get(channel)
  if (!handler) throw new Error(`no handler for ${channel}`)
  return handler(eventFrom(contents), ...args)
}
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const INFO = { name: 'GalmaDesk' } as AppInfo
const INIT = { firstRun: true } as MainInit

beforeEach(() => {
  __resetElectronMock()
  windows.clear()
  warn.mockReset()
  ipc = createTypedIpc({ resolveWindow: (id) => windows.get(id) ?? null, log: { warn } })
})

describe('handle', () => {
  it('passes the caller and the parsed arguments to the handler and returns its result', async () => {
    const viewer = makeWindow('viewer', 's1')
    const handler = vi.fn(() => undefined)
    ipc.handle('viewer:submitPassword', handler)
    await expect(invoke(viewer, 'viewer:submitPassword', { password: 'secreto', remember: true })).resolves.toBeUndefined()
    expect(handler).toHaveBeenCalledWith({ role: 'viewer', sessionId: 's1', webContentsId: viewer.id }, { password: 'secreto', remember: true })
  })

  it('handlers get normalised values, not the raw ones', async () => {
    const main = makeWindow('main')
    const handler = vi.fn((_caller: IpcCaller, _patch: ConfigPatch): ConfigUpdateResult => ({ ok: false, issues: [] }))
    ipc.handle('config:update', handler)
    await invoke(main, 'config:update', { network: { serverUrl: ' wss://Signal.Example.org ' }, security: { blocklist: ['123456789', '123456789'] } })
    expect(handler.mock.calls[0]?.[1]).toEqual({ network: { serverUrl: 'wss://signal.example.org/ws' }, security: { blocklist: ['123456789'] } })
  })

  it('refuses a window whose role may not use the channel', async () => {
    const viewer = makeWindow('viewer', 's1')
    const host = makeWindow('host', 's2')
    const handler = vi.fn(() => ({ ok: true as const }))
    ipc.handle('accept:respond', handler)
    const decision = { sessionId: 's1', accept: true, permissions: { control: true, clipboard: true, files: true }, remember: false }
    await expect(invoke(viewer, 'accept:respond', decision)).rejects.toThrow('ipc: accept:respond not allowed')
    await expect(invoke(host, 'accept:respond', decision)).rejects.toThrow('not allowed')
    expect(handler).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('refuses unknown senders, sub-frames and foreign origins', async () => {
    const main = makeWindow('main')
    const handler = vi.fn(() => INFO)
    ipc.handle('app:getInfo', handler)
    const call = mock.handlers.get('app:getInfo')!

    const stranger = new FakeWebContents() // not one of our windows
    expect(() => call(eventFrom(stranger))).toThrow('not allowed')
    // a frame object that is not the window's main frame (an iframe), even on our origin
    expect(() => call(eventFrom(main, { origin: 'app://galmadesk', url: 'app://galmadesk/index.html' }))).toThrow('not allowed')
    expect(() => call(eventFrom(main, null))).toThrow('not allowed')
    // the main frame navigated somewhere else
    main.mainFrame = { origin: 'https://example.org', url: 'https://example.org/' }
    expect(() => call(eventFrom(main))).toThrow('not allowed')
    main.mainFrame = { origin: 'null', url: 'app://other/index.html' }
    expect(() => call(eventFrom(main))).toThrow('not allowed')
    main.mainFrame = { origin: 'http://localhost:5173', url: 'http://localhost:5173/index.html' }
    expect(() => call(eventFrom(main))).toThrow('not allowed') // no dev server configured
    expect(handler).not.toHaveBeenCalled()
  })

  it('accepts the dev server origin only when one is configured, compared as an origin', () => {
    ipc.dispose()
    ipc = createTypedIpc({ resolveWindow: (id) => windows.get(id) ?? null, devServerUrl: 'http://localhost:5173/' })
    const main = makeWindow('main')
    ipc.handle('app:getInfo', () => INFO)
    const call = mock.handlers.get('app:getInfo')!
    main.mainFrame = { origin: 'http://localhost:5173', url: 'http://localhost:5173/index.html' }
    expect(call(eventFrom(main))).toBe(INFO)
    main.mainFrame = { origin: 'http://localhost:5173.example.org', url: 'http://localhost:5173.example.org/index.html' }
    expect(() => call(eventFrom(main))).toThrow('not allowed')
    main.mainFrame = { origin: 'http://localhost:5174', url: 'http://localhost:5174/index.html' }
    expect(() => call(eventFrom(main))).toThrow('not allowed')
  })

  it('refuses arguments that do not parse, without telling the values', async () => {
    const main = makeWindow('main')
    const handler = vi.fn(async () => ({ ok: true as const, sessionId: 's' }))
    ipc.handle('connect:start', handler)
    await expect(invoke(main, 'connect:start', { id: '123456789' })).rejects.toThrow('ipc: connect:start invalid arguments')
    await expect(invoke(main, 'connect:start', { id: '123456789', viewOnly: false }, 'extra')).rejects.toThrow('invalid arguments')
    await expect(invoke(main, 'connect:start')).rejects.toThrow('invalid arguments')
    await expect(invoke(main, 'connect:start', { id: 'secret-looking-value', viewOnly: 'x' })).rejects.toThrow('invalid arguments')
    expect(handler).not.toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-looking-value')
  })

  it('allows one handler per channel', () => {
    ipc.handle('app:getInfo', () => INFO)
    expect(() => ipc.handle('app:getInfo', () => INFO)).toThrow('already has a handler')
  })
})

describe('on', () => {
  it('delivers valid one-way messages and silently drops the rest', () => {
    const host = makeWindow('host', 's2')
    const viewer = makeWindow('viewer', 's1')
    const listener = vi.fn()
    ipc.on('host:input', listener)
    const batch = [{ t: 'm', d: '1', x: 0.5, y: 0.5 }, { t: 'r' }]
    mock.emit('host:input', eventFrom(host), batch)
    expect(listener).toHaveBeenCalledWith({ role: 'host', sessionId: 's2', webContentsId: host.id }, batch)

    mock.emit('host:input', eventFrom(viewer), batch) // wrong role
    mock.emit('host:input', eventFrom(host), [{ t: 'm', d: '1', x: 7, y: 0.5 }]) // out of range
    mock.emit('host:input', eventFrom(host), [{ t: 'k', code: 'KeyA', down: true, mods: 0, key: 'a' }]) // unknown key
    mock.emit('host:input', eventFrom(host)) // no argument
    mock.emit('host:input', eventFrom(host, null), batch) // no frame
    expect(listener).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(5)
    expect(() => ipc.on('host:input', listener)).toThrow('already has a listener')
  })
})

describe('sendTo and the init queue', () => {
  it('holds events until getInit was answered, drops the ones older than the snapshot, then delivers in order', async () => {
    const main = makeWindow('main')
    ipc.handle('main:getInit', () => {
      // an event emitted while the snapshot is being built must reach the window after the answer
      ipc.sendTo(main, 'main:navigate', { view: 'settings', section: 'network' })
      return INIT
    })
    expect(ipc.sendTo(main, 'main:navigate', { view: 'home' })).toBe(true) // before init: covered by the snapshot
    expect(ipc.isReady(main)).toBe(false)
    expect(main.send).not.toHaveBeenCalled()

    const answer = await invoke(main, 'main:getInit')
    expect(answer).toBe(INIT)
    ipc.sendTo(main, 'main:navigate', { view: 'settings', section: 'about' }) // after the handler, before the flush
    expect(main.send).not.toHaveBeenCalled()
    await tick()
    expect(ipc.isReady(main)).toBe(true)
    expect(main.send.mock.calls).toEqual([
      ['main:navigate', { view: 'settings', section: 'network' }],
      ['main:navigate', { view: 'settings', section: 'about' }]
    ])
    ipc.sendTo(main, 'main:navigate', { view: 'home' })
    expect(main.send).toHaveBeenLastCalledWith('main:navigate', { view: 'home' })
  })

  it('a window that asks for its init again (reload) is queued again', async () => {
    const main = makeWindow('main')
    ipc.handle('main:getInit', () => INIT)
    await invoke(main, 'main:getInit')
    await tick()
    expect(ipc.isReady(main)).toBe(true)
    const pending = invoke(main, 'main:getInit')
    expect(ipc.isReady(main)).toBe(false)
    await pending
    await tick()
    expect(ipc.isReady(main)).toBe(true)
  })

  it('getInit handlers must be synchronous', async () => {
    const main = makeWindow('main')
    ipc.handle('main:getInit', (async () => INIT) as unknown as () => MainInit)
    await expect(invoke(main, 'main:getInit')).rejects.toThrow('must answer synchronously')
  })

  it('refuses roles that may not receive the event, unknown and destroyed targets', async () => {
    const main = makeWindow('main')
    const viewer = makeWindow('viewer', 's1')
    expect(() => ipc.sendTo(viewer, 'config:changed', {} as never)).toThrow('cannot be sent to a viewer window')
    expect(() => ipc.sendTo(main, 'viewer:state', {} as never)).toThrow('cannot be sent to a main window')
    expect(ipc.sendTo(new FakeWebContents(), 'app:appearance', { language: 'es', theme: 'dark' })).toBe(false)
    main.destroyed = true
    expect(ipc.sendTo(main, 'app:appearance', { language: 'es', theme: 'dark' })).toBe(false)
  })

  it('bounds the queue of a window that never initialises', () => {
    const main = makeWindow('main')
    for (let i = 0; i < IPC_EVENT_QUEUE_MAX + 10; i++) ipc.sendTo(main, 'app:appearance', { language: 'es', theme: i % 2 ? 'dark' : 'light' })
    expect(main.send).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(10)
  })
})

describe('bookkeeping', () => {
  it('missing() lists what has no handler yet; dispose() unregisters everything', () => {
    const before = ipc.missing()
    expect(before).toContain('app:getInfo')
    expect(before).toContain('host:input')
    ipc.handle('app:getInfo', () => INFO)
    ipc.on('host:input', () => {})
    expect(ipc.missing()).toHaveLength(before.length - 2)
    expect(mock.handlers.has('app:getInfo')).toBe(true)
    expect(mock.listenerCount('host:input')).toBe(1)
    ipc.dispose()
    expect(mock.handlers.has('app:getInfo')).toBe(false)
    expect(mock.listenerCount('host:input')).toBe(0)
    expect(ipc.missing()).toEqual(before)
  })
})

describe('createFakeIpc (test helper)', () => {
  it('applies the same role and schema checks as the real layer', async () => {
    const fake = createFakeIpc()
    const handler = vi.fn(async () => ({ ok: true as const, sessionId: 's1' }))
    const input = vi.fn()
    fake.handle('connect:start', handler)
    fake.on('host:input', input)
    await expect(fake.invoke({ role: 'main' }, 'connect:start', { id: '123456789', viewOnly: false })).resolves.toEqual({ ok: true, sessionId: 's1' })
    await expect(fake.invoke({ role: 'viewer' }, 'connect:start', { id: '123456789', viewOnly: false })).rejects.toThrow('not allowed')
    await expect(fake.invoke({ role: 'main' }, 'connect:start', { id: 1 } as never)).rejects.toThrow('invalid arguments')
    expect(fake.emit({ role: 'host', sessionId: 's2', webContentsId: 9 }, 'host:input', [{ t: 'r' }])).toBe(true)
    expect(fake.emit({ role: 'viewer' }, 'host:input', [{ t: 'r' }])).toBe(false)
    expect(input).toHaveBeenCalledTimes(1)
    expect(input).toHaveBeenCalledWith({ role: 'host', sessionId: 's2', webContentsId: 9 }, [{ t: 'r' }])
    const target = new FakeWebContents()
    fake.sendTo(target, 'app:appearance', { language: 'en', theme: 'light' })
    expect(fake.sent).toEqual([{ webContentsId: target.id, channel: 'app:appearance', args: [{ language: 'en', theme: 'light' }] }])
  })
})
