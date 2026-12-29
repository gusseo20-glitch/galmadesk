// The bridge of src/preload/index.ts against a fake `electron` (changelog A5: `files:grant`).
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  exposed: {} as Record<string, unknown>,
  sent: [] as { channel: string; args: unknown[] }[],
  invoked: [] as { channel: string; args: unknown[] }[],
  paths: new Map<unknown, string>()
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => { state.exposed[key] = api } },
  ipcRenderer: {
    on: () => undefined,
    send: (channel: string, ...args: unknown[]) => { state.sent.push({ channel, args }) },
    invoke: async (channel: string, ...args: unknown[]) => { state.invoked.push({ channel, args }); return null }
  },
  webUtils: {
    getPathForFile: (file: unknown) => {
      const path = state.paths.get(file)
      if (path === undefined) throw new Error('not a file')
      return path
    }
  }
}))

interface Bridge {
  send(channel: unknown, ...args: unknown[]): void
  invoke(channel: unknown, ...args: unknown[]): Promise<unknown>
  getPathForFile(file: unknown): string
}

async function bridge(): Promise<Bridge> {
  await import('./index')
  return state.exposed['galma'] as Bridge
}

describe('preload bridge', () => {
  beforeEach(() => {
    state.sent.length = 0
    state.invoked.length = 0
    state.paths.clear()
  })

  it('forwards allowed send channels and refuses unknown ones', async () => {
    const galma = await bridge()
    galma.send('files:abort', { id: 1 })
    expect(state.sent).toEqual([{ channel: 'files:abort', args: [{ id: 1 }] }])
    expect(() => galma.send('nope:nope')).toThrow(/not allowed/)
    expect(() => galma.send('files:pick')).toThrow(/not allowed/) // an invoke channel
  })

  it('the page cannot send files:grant itself', async () => {
    const galma = await bridge()
    expect(() => galma.send('files:grant', { path: '/etc/shadow' })).toThrow(/not allowed/)
    await expect(galma.invoke('files:grant', { path: '/etc/shadow' })).rejects.toThrow(/not allowed/)
    expect(state.sent).toEqual([])
    expect(state.invoked).toEqual([])
  })

  it('getPathForFile reports the path of a real file to main and returns it', async () => {
    const galma = await bridge()
    const file = {}
    state.paths.set(file, '/home/u/report.pdf')
    expect(galma.getPathForFile(file)).toBe('/home/u/report.pdf')
    expect(state.sent).toEqual([{ channel: 'files:grant', args: [{ path: '/home/u/report.pdf' }] }])
  })

  it('getPathForFile grants nothing for objects without a path', async () => {
    const galma = await bridge()
    const blob = {}
    state.paths.set(blob, '')
    expect(galma.getPathForFile(blob)).toBe('')
    expect(galma.getPathForFile({ path: '/etc/passwd' })).toBe('')
    expect(state.sent).toEqual([])
  })
})
