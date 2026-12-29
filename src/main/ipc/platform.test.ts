import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/ipc'
import { registerPlatformIpc } from './platform'
import { createFakeIpc } from './testing'
import type { MainContext } from '../services/types'

function setup() {
  const ipc = createFakeIpc()
  const sessions = new Map<string, Partial<SessionSummary>>([['h1', { sessionId: 'h1', role: 'host' }], ['v1', { sessionId: 'v1', role: 'viewer' }]])
  const errors: unknown[] = []
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: (message: string, meta: unknown) => { errors.push([message, meta]) }, child: () => log }
  const services = {
    capability: { openOsSettings: vi.fn() },
    displays: { select: vi.fn((_s: string, id: string) => id === '2'), list: vi.fn(() => [{ id: '1' }, { id: '2' }]), current: vi.fn(() => '2') },
    input: { handle: vi.fn(), action: vi.fn() },
    clipboard: { applyRemote: vi.fn() },
    files: {
      pick: vi.fn(async () => [{ path: '/a', name: 'a', size: 1 }]),
      list: vi.fn(async () => ({ ok: true, path: '/', parent: null, entries: [], truncated: false })),
      openRead: vi.fn(async () => ({ ok: true, name: 'a', size: 1 })),
      read: vi.fn(async () => ({ ok: true, data: new Uint8Array(1) })),
      closeRead: vi.fn(async () => ({ ok: true, sha256: 'x' })),
      openWrite: vi.fn(async () => ({ ok: true })),
      write: vi.fn(async () => ({ ok: true, received: 1 })),
      closeWrite: vi.fn(async () => ({ ok: true, name: 'a' })),
      abort: vi.fn(),
      showInFolder: vi.fn()
    }
  }
  const ctx = { ipc, log, sessions: { get: (id: string) => sessions.get(id) ?? null }, ...services } as unknown as MainContext
  registerPlatformIpc(ctx)
  return { ipc, errors, ...services }
}

const SHA = 'A'.repeat(43)
const host = { role: 'host', sessionId: 'h1' } as const
const viewer = { role: 'viewer', sessionId: 'v1' } as const

describe('registerPlatformIpc', () => {
  it('registers exactly the M4 channels', () => {
    const t = setup()
    const all = ['system:openOsPermission', 'host:selectDisplay', 'files:pick', 'files:showInFolder', 'files:list', 'files:openRead', 'files:read', 'files:closeRead', 'files:openWrite', 'files:write', 'files:closeWrite', 'files:abort', 'files:grant', 'session:clipboard', 'host:input', 'host:action']
    const missing = t.ipc.missing()
    for (const channel of all) expect(missing, channel).not.toContain(channel)
    const other = createFakeIpc()
    expect(other.missing().length - missing.length).toBe(all.length)
    expect(() => registerPlatformIpc({ ipc: t.ipc, log: { child: () => ({}) } } as never)).toThrow(/already/)
  })

  it('routes every call with the session of the CALLING window', async () => {
    const t = setup()
    await t.ipc.invoke({ role: 'main' }, 'system:openOsPermission', { permission: 'accessibility' })
    expect(t.capability.openOsSettings).toHaveBeenCalledWith('accessibility')
    expect(await t.ipc.invoke(host, 'host:selectDisplay', { id: '2' })).toEqual({ ok: true, displays: [{ id: '1' }, { id: '2' }], current: '2' })
    expect(t.displays.select).toHaveBeenCalledWith('h1', '2')
    expect(await t.ipc.invoke(host, 'host:selectDisplay', { id: '9' })).toEqual({ ok: false })
    expect(await t.ipc.invoke({ role: 'host', sessionId: 'v1' }, 'host:selectDisplay', { id: '2' })).toEqual({ ok: false }) // not a host session
    t.ipc.emit(host, 'host:input', [{ t: 'r' }])
    expect(t.input.handle).toHaveBeenCalledWith('h1', [{ t: 'r' }])
    t.ipc.emit(host, 'host:action', { name: 'lock' })
    expect(t.input.action).toHaveBeenCalledWith('h1', 'lock')
    t.ipc.emit(viewer, 'session:clipboard', { text: 'hola' })
    expect(t.clipboard.applyRemote).toHaveBeenCalledWith('v1', 'hola')
    await t.ipc.invoke(host, 'files:list', { path: null })
    expect(t.files.list).toHaveBeenCalledWith('h1', null)
    expect(await t.ipc.invoke(viewer, 'files:pick')).toEqual([{ path: '/a', name: 'a', size: 1 }])
    expect(t.files.pick).toHaveBeenCalledWith('v1')
    await t.ipc.invoke(viewer, 'files:showInFolder', { id: 2 })
    expect(t.files.showInFolder).toHaveBeenCalledWith('v1', 2)
    await t.ipc.invoke(viewer, 'files:openRead', { id: 1, path: '/a' })
    expect(t.files.openRead).toHaveBeenCalledWith('v1', { id: 1, path: '/a' })
    await t.ipc.invoke(viewer, 'files:read', { id: 1, offset: 0, length: 10 })
    expect(t.files.read).toHaveBeenCalledWith('v1', { id: 1, offset: 0, length: 10 })
    await t.ipc.invoke(viewer, 'files:closeRead', { id: 1 })
    expect(t.files.closeRead).toHaveBeenCalledWith('v1', 1)
    await t.ipc.invoke(host, 'files:openWrite', { id: 1, name: 'a', size: 1 })
    expect(t.files.openWrite).toHaveBeenCalledWith('h1', { id: 1, name: 'a', size: 1 })
    await t.ipc.invoke(host, 'files:write', { id: 1, data: new Uint8Array(1) })
    expect(t.files.write).toHaveBeenCalledWith('h1', { id: 1, data: new Uint8Array(1) })
    await t.ipc.invoke(host, 'files:closeWrite', { id: 1, sha256: SHA })
    expect(t.files.closeWrite).toHaveBeenCalledWith('h1', { id: 1, sha256: SHA })
    t.ipc.emit(host, 'files:abort', { id: 1 })
    expect(t.files.abort).toHaveBeenCalledWith('h1', 1)
    expect(t.errors).toEqual([])
  })

  it('a window without a session gets the refusal value and reaches no service', async () => {
    const t = setup()
    expect(await t.ipc.invoke({ role: 'host' }, 'host:selectDisplay', { id: '2' })).toEqual({ ok: false })
    expect(await t.ipc.invoke({ role: 'host' }, 'files:list', { path: null })).toEqual({ ok: false, error: 'not-permitted' })
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:pick')).toEqual([])
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:openRead', { id: 1, path: '/a' })).toEqual({ ok: false, error: 'access-denied' })
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:read', { id: 1, offset: 0, length: 1 })).toEqual({ ok: false, error: 'io-error' })
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:closeRead', { id: 1 })).toEqual({ ok: false, error: 'io-error' })
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:openWrite', { id: 1, name: 'a', size: 1 })).toEqual({ ok: false, reason: 'not-permitted' })
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:write', { id: 1, data: new Uint8Array(1) })).toEqual({ ok: false, error: 'io-error' })
    expect(await t.ipc.invoke({ role: 'viewer' }, 'files:closeWrite', { id: 1, sha256: SHA })).toEqual({ ok: false, error: 'io-error' })
    await t.ipc.invoke({ role: 'viewer' }, 'files:showInFolder', { id: 1 })
    t.ipc.emit({ role: 'host' }, 'host:input', [{ t: 'r' }])
    t.ipc.emit({ role: 'host' }, 'host:action', { name: 'lock' })
    t.ipc.emit({ role: 'viewer' }, 'files:abort', { id: 1 })
    t.ipc.emit({ role: 'viewer' }, 'files:grant', { path: '/a' })
    t.ipc.emit({ role: 'viewer' }, 'session:clipboard', { text: 'x' })
    for (const group of [t.input, t.clipboard, t.files]) for (const fn of Object.values(group)) expect(fn).not.toHaveBeenCalled()
  })

  it('role and schema checks come first', async () => {
    const t = setup()
    await expect(t.ipc.invoke(viewer, 'files:list', { path: null })).rejects.toThrow(/not allowed/)
    await expect(t.ipc.invoke(host, 'files:pick')).rejects.toThrow(/not allowed/)
    await expect(t.ipc.invoke({ role: 'indicator', sessionId: 'h1' }, 'files:openRead', { id: 1, path: '/a' })).rejects.toThrow(/not allowed/)
    await expect(t.ipc.invoke(host, 'files:read', { id: 1, offset: 0, length: 2 * 1024 * 1024 })).rejects.toThrow(/invalid/)
    expect(t.ipc.emit(viewer, 'host:input', [{ t: 'r' }])).toBe(false)
    expect(t.ipc.emit(host, 'host:input', [])).toBe(false)
    expect(t.ipc.emit(host, 'host:action', { name: 'reboot' as never })).toBe(false)
    expect(t.ipc.emit(host, 'files:grant', { path: '/a' })).toBe(false)
    expect(t.ipc.emit({ role: 'main' }, 'session:clipboard', { text: 'x' })).toBe(false)
  })

  it('a throwing service becomes a failure value, never a rejection', async () => {
    const t = setup()
    t.files.list.mockRejectedValueOnce(new Error('boom'))
    t.files.write.mockRejectedValueOnce(new Error('boom'))
    t.files.pick.mockRejectedValueOnce(new Error('boom'))
    t.files.openWrite.mockRejectedValueOnce(new Error('boom'))
    t.input.handle.mockImplementationOnce(() => { throw new Error('boom') })
    expect(await t.ipc.invoke(host, 'files:list', { path: null })).toEqual({ ok: false, error: 'io-error' })
    expect(await t.ipc.invoke(host, 'files:write', { id: 1, data: new Uint8Array(1) })).toEqual({ ok: false, error: 'io-error' })
    expect(await t.ipc.invoke(viewer, 'files:pick')).toEqual([])
    expect(await t.ipc.invoke(host, 'files:openWrite', { id: 1, name: 'a', size: 1 })).toEqual({ ok: false, reason: 'io-error' })
    expect(t.ipc.emit(host, 'host:input', [{ t: 'r' }])).toBe(true)
    expect(t.errors).toHaveLength(5)
  })
})
