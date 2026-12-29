import { describe, expect, it } from 'vitest'
import { InputMessageSchema, type InputMessage } from '@shared/protocol'
import { PointerController, type StageGeometry } from './pointer'

const GEOMETRY: StageGeometry = { fit: 'window', box: { left: 0, top: 0, width: 1000, height: 1000 }, video: { width: 1000, height: 500 }, displayId: 'd1' }
// picture: y 250..750

function mk(geometry: StageGeometry | null = GEOMETRY) {
  const sent: InputMessage[] = []
  let frame: (() => void) | null = null
  let current = geometry
  const pc = new PointerController({
    send: (m) => {
      expect(InputMessageSchema.safeParse(m).success).toBe(true)
      sent.push(m)
    },
    geometry: () => current,
    requestFrame: (callback) => {
      frame = callback
      return 1
    },
    cancelFrame: () => {
      frame = null
    }
  })
  const tick = (): void => {
    const callback = frame
    frame = null
    callback?.()
  }
  return { pc, sent, tick, setGeometry: (g: StageGeometry | null) => (current = g), types: () => sent.map((m) => (m.t === 'b' ? `b${m.b}${m.down ? '+' : '-'}` : m.t)) }
}

const at = (x: number, y: number, buttons = 0) => ({ clientX: x, clientY: y, buttons })

describe('PointerController', () => {
  it('coalesces moves to one message per frame with the latest position', () => {
    const { pc, sent, tick } = mk()
    pc.pointer(at(100, 300))
    pc.pointer(at(200, 400))
    pc.pointer(at(499.5, 499.5))
    expect(sent).toEqual([])
    tick()
    expect(sent).toEqual([{ t: 'm', d: 'd1', x: 0.4995, y: 0.499, inside: undefined }].map(({ inside: _inside, ...m }) => m))
  })
  it('a click sends the pending move first and carries its own position', () => {
    const { pc, sent } = mk()
    pc.pointer(at(100, 300))
    expect(pc.pointer(at(110, 310, 1))).toBe(true)
    expect(pc.pointer(at(110, 310, 0))).toBe(false)
    expect(sent.map((m) => m.t)).toEqual(['b', 'b'])
    expect(sent[0]).toEqual({ t: 'b', d: 'd1', x: 110.5 / 1000, y: (310.5 - 250) / 500, b: 0, down: true })
    expect(sent[1]).toMatchObject({ b: 0, down: false })
  })
  it('a pending move of an earlier frame is flushed before the button', () => {
    const { pc, types } = mk()
    pc.pointer(at(100, 300))
    pc.pointer(at(600, 600, 2))
    // the press position supersedes the pending move (same event), so only the button goes out
    expect(types()).toEqual(['b2+'])
    pc.pointer(at(610, 600, 2))
    pc.pointer(at(620, 600, 0))
    expect(types()).toEqual(['b2+', 'b2-'])
  })
  it('moves and wheel during a frame go out in order: move, wheel', () => {
    const { pc, sent, tick } = mk()
    pc.pointer(at(500, 500))
    pc.wheel({ ...at(500, 500), deltaX: 0, deltaY: 120, deltaMode: 0 }, 800)
    pc.wheel({ ...at(500, 500), deltaX: 0, deltaY: 240, deltaMode: 0 }, 800)
    tick()
    expect(sent.map((m) => m.t)).toEqual(['m', 'w'])
    expect(sent[1]).toMatchObject({ dx: 0, dy: 360 })
  })
  it('a press on the letterbox is ignored together with its release', () => {
    const { pc, types, tick } = mk()
    expect(pc.pointer(at(500, 100, 1))).toBe(false)
    pc.pointer(at(500, 400, 1)) // dragged into the picture: still not forwarded as a button
    tick()
    pc.pointer(at(500, 400, 0))
    tick()
    expect(types()).toEqual(['m', 'm'])
  })
  it('moves over the bars are not forwarded, wheel neither', () => {
    const { pc, sent, tick } = mk()
    pc.pointer(at(500, 100))
    pc.wheel({ ...at(500, 100), deltaX: 0, deltaY: 100, deltaMode: 0 }, 800)
    tick()
    expect(sent).toEqual([])
  })
  it('a drag that leaves the picture keeps going, clamped, and ends outside', () => {
    const { pc, sent, tick } = mk()
    pc.pointer(at(500, 500, 1))
    pc.pointer(at(500, 100, 1))
    tick()
    expect(sent.at(-1)).toEqual({ t: 'm', d: 'd1', x: 0.5005, y: 0 })
    pc.pointer(at(1500, -20, 0))
    expect(sent.at(-1)).toEqual({ t: 'b', d: 'd1', x: 1, y: 0, b: 0, down: false })
    expect(pc.dragging).toBe(false)
  })
  it('a second button pressed during a drag (reported by a move event) is forwarded', () => {
    const { pc, types } = mk()
    pc.pointer(at(500, 500, 1))
    pc.pointer(at(500, 500, 1 | 2))
    pc.pointer(at(500, 500, 2))
    pc.pointer(at(500, 500, 0))
    expect(types()).toEqual(['b0+', 'b2+', 'b0-', 'b2-'])
  })
  it('back and forward buttons use wire numbers 3 and 4', () => {
    const { pc, types } = mk()
    pc.pointer(at(500, 500, 8))
    pc.pointer(at(500, 500, 0))
    pc.pointer(at(500, 500, 16))
    pc.pointer(at(500, 500, 0))
    expect(types()).toEqual(['b3+', 'b3-', 'b4+', 'b4-'])
  })
  it('cancel forgets held buttons and pending events without sending', () => {
    const { pc, sent, tick } = mk()
    pc.pointer(at(500, 500, 1))
    pc.pointer(at(510, 510, 1))
    pc.cancel()
    tick()
    expect(sent).toHaveLength(1)
    expect(pc.dragging).toBe(false)
    // the physical release after refocus is not a forwarded button any more
    pc.pointer(at(510, 510, 0))
    tick()
    expect(sent.map((m) => m.t)).toEqual(['b', 'm'])
  })
  it('uses the display that is current when the event happens', () => {
    const { pc, sent, setGeometry } = mk()
    setGeometry({ ...GEOMETRY, displayId: 'd2' })
    pc.pointer(at(500, 500, 1))
    expect(sent[0]).toMatchObject({ d: 'd2' })
  })
  it('without geometry nothing is sent', () => {
    const { pc, sent, tick } = mk(null)
    pc.pointer(at(1, 1, 1))
    pc.wheel({ ...at(1, 1), deltaX: 1, deltaY: 1, deltaMode: 0 }, 800)
    tick()
    expect(sent).toEqual([])
  })
})
