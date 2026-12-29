import { describe, expect, it } from 'vitest'
import { CLIPBOARD_CHUNK_CHARS, CLIPBOARD_MAX_BYTES } from '@shared/constants'
import { HostControlMessageSchema, ViewerControlMessageSchema, type ClipboardChunk } from '@shared/protocol'
import { createClipboardLink } from './clipboard-link'

function pair(gate = { a: true, b: true }) {
  const wire: ClipboardChunk[] = []
  const received: string[] = []
  const b = createClipboardLink({ allowed: () => gate.b, send: () => true, deliver: (text) => received.push(text) })
  const a = createClipboardLink({
    allowed: () => gate.a,
    send: (chunk) => {
      wire.push(chunk)
      b.receive(chunk)
      return true
    },
    deliver: () => {}
  })
  return { a, b, wire, received, gate }
}

describe('clipboard link', () => {
  it('carries a short text in one valid message', () => {
    const { a, wire, received } = pair()
    expect(a.sendLocal('hola ñ €')).toBe(true)
    expect(wire).toHaveLength(1)
    expect(HostControlMessageSchema.safeParse(wire[0]).success).toBe(true)
    expect(ViewerControlMessageSchema.safeParse(wire[0]).success).toBe(true)
    expect(received).toEqual(['hola ñ €'])
  })

  it('splits a long text into ordered chunks without cutting surrogate pairs', () => {
    const { a, wire, received } = pair()
    const text = 'x'.repeat(CLIPBOARD_CHUNK_CHARS - 1) + '😀'.repeat(20_000)
    expect(a.sendLocal(text)).toBe(true)
    expect(wire.length).toBeGreaterThan(2)
    expect(wire.map((chunk) => chunk.index)).toEqual(wire.map((_, index) => index))
    for (const chunk of wire) {
      expect(chunk.text.length).toBeLessThanOrEqual(CLIPBOARD_CHUNK_CHARS)
      expect(chunk.text.charCodeAt(chunk.text.length - 1) & 0xfc00).not.toBe(0xd800)
    }
    expect(received).toEqual([text])
  })

  it('never sends an empty or oversized content', () => {
    const { a, wire } = pair()
    expect(a.sendLocal('')).toBe(false)
    expect(a.sendLocal('a'.repeat(CLIPBOARD_MAX_BYTES + 1))).toBe(false)
    expect(wire).toHaveLength(0)
    expect(a.sendLocal('a'.repeat(CLIPBOARD_MAX_BYTES))).toBe(true)
  })

  it('sends and applies nothing while the gate is closed', () => {
    const { a, wire, received, gate } = pair()
    gate.a = false
    expect(a.sendLocal('secret')).toBe(false)
    expect(wire).toHaveLength(0)
    gate.a = true
    gate.b = false
    expect(a.sendLocal('secret')).toBe(true)
    expect(received).toEqual([])
  })

  it('a content interrupted by a closed gate is not completed later', () => {
    const received: string[] = []
    let allowed = true
    const link = createClipboardLink({ allowed: () => allowed, send: () => true, deliver: (text) => received.push(text) })
    link.receive({ t: 'clipboard', id: 1, index: 0, count: 2, text: 'ab' })
    allowed = false
    link.receive({ t: 'clipboard', id: 1, index: 1, count: 2, text: 'cd' })
    allowed = true
    link.receive({ t: 'clipboard', id: 1, index: 1, count: 2, text: 'cd' })
    expect(received).toEqual([])
    link.receive({ t: 'clipboard', id: 2, index: 0, count: 1, text: 'ok' })
    expect(received).toEqual(['ok'])
  })

  it('uses a new id for every content and stops at the first chunk that cannot be sent', () => {
    const ids: number[] = []
    let budget = 1
    const link = createClipboardLink({
      allowed: () => true,
      send: (chunk) => {
        ids.push(chunk.id)
        return budget-- > 0
      },
      deliver: () => {}
    })
    expect(link.sendLocal('x'.repeat(CLIPBOARD_CHUNK_CHARS * 3))).toBe(false)
    expect(ids).toHaveLength(2)
    budget = 10
    expect(link.sendLocal('y')).toBe(true)
    expect(ids[2]).not.toBe(ids[0])
  })
})
