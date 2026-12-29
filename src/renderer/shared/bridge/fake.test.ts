import { describe, expect, it } from 'vitest'
import { createFakeBridge } from './fake'

describe('createFakeBridge', () => {
  it('answers invokes from its handlers and records the calls', async () => {
    const bridge = createFakeBridge({ 'system:copyText': () => undefined, 'server:test': ({ url }) => ({ ok: true, url, serverVersion: '1', latencyMs: 5 }) })
    await bridge.invoke('system:copyText', { text: 'hola' })
    await expect(bridge.invoke('server:test', { url: 'wss://a.example/ws' })).resolves.toEqual({ ok: true, url: 'wss://a.example/ws', serverVersion: '1', latencyMs: 5 })
    expect(bridge.callsTo('system:copyText')).toEqual([[{ text: 'hola' }]])
    expect(bridge.calls.map((call) => call.channel)).toEqual(['system:copyText', 'server:test'])
  })

  it('rejects an invoke without a handler, and one whose handler throws', async () => {
    const bridge = createFakeBridge({
      'system:copyText': () => {
        throw new Error('boom')
      }
    })
    await expect(bridge.invoke('main:getInit')).rejects.toThrow('no handler for main:getInit')
    await expect(bridge.invoke('system:copyText', { text: 'x' })).rejects.toThrow('boom')
  })

  it('delivers events to current listeners only', () => {
    const bridge = createFakeBridge()
    const seen: boolean[] = []
    const off = bridge.on('peers:changed', (peers) => seen.push(peers.length === 0))
    expect(bridge.listenerCount('peers:changed')).toBe(1)
    bridge.emit('peers:changed', [])
    off()
    bridge.emit('peers:changed', [])
    expect(seen).toEqual([true])
    expect(bridge.listenerCount('peers:changed')).toBe(0)
  })

  it('lets handlers be replaced later', async () => {
    const bridge = createFakeBridge({ 'system:readDeviceIdFromClipboard': () => ({ id: null }) })
    bridge.handle({ 'system:readDeviceIdFromClipboard': () => ({ id: '731204968' }) })
    await expect(bridge.invoke('system:readDeviceIdFromClipboard')).resolves.toEqual({ id: '731204968' })
  })
})
