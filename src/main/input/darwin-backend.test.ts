// The macOS backend has never run on macOS. Its pure helpers are tested here, and the class is driven
// against a recording fake of the CoreGraphics functions to pin down the event sequences it builds.
import { describe, expect, it } from 'vitest'
import {
  CG, CG_BUTTON_NUMBER, DarwinBackend, modifierFlagsAfter, mouseEventType, nextClickCount, scrollPixels, textPieces, type CoreGraphics
} from './darwin-backend'

describe('constants', () => {
  it('have the values of CGEventTypes.h / IOLLEvent.h', () => {
    expect(CG).toMatchObject({
      kCGHIDEventTap: 0, kCGSessionEventTap: 1,
      kCGEventLeftMouseDown: 1, kCGEventLeftMouseUp: 2, kCGEventRightMouseDown: 3, kCGEventRightMouseUp: 4, kCGEventMouseMoved: 5,
      kCGEventLeftMouseDragged: 6, kCGEventRightMouseDragged: 7, kCGEventOtherMouseDown: 25, kCGEventOtherMouseUp: 26, kCGEventOtherMouseDragged: 27,
      kCGMouseButtonLeft: 0, kCGMouseButtonRight: 1, kCGMouseButtonCenter: 2, kCGMouseEventClickState: 1, kCGKeyboardEventAutorepeat: 8,
      kCGScrollEventUnitPixel: 0,
      kCGEventFlagMaskAlphaShift: 0x10000, kCGEventFlagMaskShift: 0x20000, kCGEventFlagMaskControl: 0x40000,
      kCGEventFlagMaskAlternate: 0x80000, kCGEventFlagMaskCommand: 0x100000,
      kVK_Return: 36, kVK_Tab: 48, kVK_Space: 49, kVK_CapsLock: 57
    })
    expect(CG_BUTTON_NUMBER).toEqual({ left: 0, right: 1, middle: 2, back: 3, forward: 4 })
  })
})

describe('pure helpers', () => {
  it('mouseEventType', () => {
    expect([mouseEventType('left', 'down'), mouseEventType('left', 'up'), mouseEventType('left', 'drag')]).toEqual([1, 2, 6])
    expect([mouseEventType('right', 'down'), mouseEventType('right', 'up'), mouseEventType('right', 'drag')]).toEqual([3, 4, 7])
    for (const b of ['middle', 'back', 'forward'] as const) {
      expect([mouseEventType(b, 'down'), mouseEventType(b, 'up'), mouseEventType(b, 'drag')]).toEqual([25, 26, 27])
    }
  })

  it('nextClickCount counts clicks close in time and space', () => {
    let c = nextClickCount(null, 'left', 10, 10, 1000)
    expect(c.count).toBe(1)
    c = nextClickCount(c, 'left', 11, 10, 1200)
    expect(c.count).toBe(2)
    c = nextClickCount(c, 'left', 11, 10, 1300)
    expect(c.count).toBe(3)
    c = nextClickCount(c, 'left', 11, 10, 2000)
    expect(c.count).toBe(1) // too late
    c = nextClickCount(c, 'right', 11, 10, 2100)
    expect(c.count).toBe(1) // other button
    c = nextClickCount(c, 'right', 30, 10, 2200)
    expect(c.count).toBe(1) // moved away
  })

  it('scrollPixels: one notch = 40 px, +dy down -> negative wheel1, +dx right -> negative wheel2', () => {
    expect(scrollPixels(0, 120)).toEqual({ wheel1: -40, wheel2: 0 })
    expect(scrollPixels(0, -240)).toEqual({ wheel1: 80, wheel2: 0 })
    expect(scrollPixels(120, 0)).toEqual({ wheel1: 0, wheel2: -40 })
    expect(Object.is(scrollPixels(0, 0).wheel1, 0)).toBe(true)
  })

  it('textPieces splits on grapheme boundaries and maps Return / Tab to keys', () => {
    const { pieces, skipped } = textPieces('añ👨‍👩‍👧é\r\n\tb\rc\u0007')
    expect(pieces.map((p) => (p.kind === 'key' ? p.keycode : String.fromCharCode(...p.units)))).toEqual(['a', 'ñ', '👨‍👩‍👧', 'é', 36, 48, 'b', 36, 'c'])
    expect(skipped).toBe(1)
    const long = 'e' + '\u0301'.repeat(25) // one grapheme of 26 UTF-16 units: over the 20-unit limit
    expect(textPieces(long)).toEqual({ pieces: [], skipped: 1 })
  })

  it('modifierFlagsAfter keeps a flag while the other side of the pair is held', () => {
    let flags = modifierFlagsAfter(0, 'ShiftLeft', true, ['ShiftLeft'])
    expect(flags).toBe(0x20000)
    flags = modifierFlagsAfter(flags, 'ShiftRight', true, ['ShiftLeft', 'ShiftRight'])
    flags = modifierFlagsAfter(flags, 'ShiftLeft', false, ['ShiftRight'])
    expect(flags).toBe(0x20000)
    flags = modifierFlagsAfter(flags, 'ShiftRight', false, [])
    expect(flags).toBe(0)
    expect(modifierFlagsAfter(0, 'MetaLeft', true, [])).toBe(0x100000)
    expect(modifierFlagsAfter(0x40000, 'KeyA', true, [])).toBe(0x40000)
  })
})

type Call = [name: string, ...args: unknown[]]
function fakeCoreGraphics() {
  const calls: Call[] = []
  let next = 1
  const make = (name: string) => (...args: unknown[]) => {
    const ref = { ref: next++ }
    calls.push([name, ...args.slice(1), ref.ref])
    return ref
  }
  const refOf = (e: unknown): number => (e as { ref: number }).ref
  const cg: CoreGraphics = {
    createMouseEvent: make('mouse') as CoreGraphics['createMouseEvent'],
    createKeyboardEvent: make('keyboard') as CoreGraphics['createKeyboardEvent'],
    createScrollEvent: make('scroll') as CoreGraphics['createScrollEvent'],
    setFlags: (e, flags) => { calls.push(['flags', refOf(e), flags]) },
    setIntegerField: (e, field, value) => { calls.push(['int', refOf(e), field, value]) },
    setUnicodeString: (e, length, units) => { calls.push(['unicode', refOf(e), length, units]) },
    post: (tap, e) => { calls.push(['post', tap, refOf(e)]) },
    release: (e) => { calls.push(['release', refOf(e)]) }
  }
  return { cg, calls, names: () => calls.map((c) => c[0]) }
}

describe('DarwinBackend against a fake CoreGraphics (never run on macOS)', () => {
  it('posts moves as drags while a button is held, with click counts on buttons', () => {
    const { cg, calls } = fakeCoreGraphics()
    let now = 1000
    const backend = new DarwinBackend({ coreGraphics: cg, now: () => now })
    backend.moveTo(10.5, 20)
    expect(calls).toEqual([['mouse', 5, { x: 10.5, y: 20 }, 0, 1], ['flags', 1, 0], ['post', 1, 1], ['release', 1]])
    calls.length = 0
    backend.button('left', true)
    expect(calls).toEqual([['mouse', 1, { x: 10.5, y: 20 }, 0, 2], ['int', 2, 1, 1], ['flags', 2, 0], ['post', 1, 2], ['release', 2]])
    calls.length = 0
    backend.moveTo(30, 40)
    expect(calls[0]).toEqual(['mouse', 6, { x: 30, y: 40 }, 0, 3]) // left dragged
    backend.button('left', false)
    calls.length = 0
    now += 100
    backend.button('left', true) // the pointer moved since the first press: a new click sequence
    expect(calls[1]).toEqual(['int', 5, 1, 1])
    backend.button('left', false)
    calls.length = 0
    now += 100
    backend.button('left', true) // same place within 500 ms: double click
    expect(calls[1]).toEqual(['int', 7, 1, 2])
    backend.button('left', false)
    expect(calls.at(-4)).toEqual(['int', 8, 1, 2]) // the release carries the same click count
    calls.length = 0
    backend.button('forward', true)
    expect(calls[0]).toEqual(['mouse', 25, { x: 30, y: 40 }, 4, 9])
    expect(() => backend.button('nope' as never, true)).toThrow(RangeError)
  })

  it('carries modifier flags on key events, marks repeats and toggles CapsLock', () => {
    const { cg, calls } = fakeCoreGraphics()
    const backend = new DarwinBackend({ coreGraphics: cg })
    expect(backend.key('ShiftLeft', true)).toBe(true)
    expect(backend.key('KeyA', true)).toBe(true)
    expect(backend.key('KeyA', true)).toBe(true)
    expect(backend.key('NoSuchCode', true)).toBe(false)
    expect(calls.filter((c) => c[0] === 'keyboard').map((c) => [c[1], c[2]])).toEqual([[56, true], [0, true], [0, true]])
    expect(calls.filter((c) => c[0] === 'flags').map((c) => c[2])).toEqual([0x20000, 0x20000, 0x20000])
    expect(calls.filter((c) => c[0] === 'int')).toEqual([['int', 3, 8, 1]]) // autorepeat on the second KeyA
    calls.length = 0
    backend.key('CapsLock', true)
    backend.key('CapsLock', false)
    backend.key('KeyB', true)
    expect(calls.filter((c) => c[0] === 'flags').map((c) => c[2])).toEqual([0x30000, 0x30000, 0x30000])
    calls.length = 0
    backend.releaseAll()
    expect(calls.filter((c) => c[0] === 'keyboard').map((c) => c[2])).toEqual([false, false, false])
  })

  it('scrolls in pixels and types text through Unicode strings on a Space key event', async () => {
    const { cg, calls } = fakeCoreGraphics()
    const backend = new DarwinBackend({ coreGraphics: cg })
    backend.scroll(0, 0)
    expect(calls).toEqual([])
    backend.scroll(120, 240)
    expect(calls[0]).toEqual(['scroll', 0, 2, -80, -40, 0, 1])
    calls.length = 0
    backend.key('MetaLeft', true)
    calls.length = 0
    expect(await backend.typeText('ñ\n')).toEqual({ typed: 2, skipped: 0 })
    expect(calls.filter((c) => c[0] === 'keyboard').map((c) => [c[1], c[2]])).toEqual([[55, false], [49, true], [49, false], [36, true], [36, false]])
    expect(calls.filter((c) => c[0] === 'unicode').map((c) => [c[2], c[3]])).toEqual([[1, [0xf1]], [1, [0xf1]]])
    expect(calls.filter((c) => c[0] === 'flags').map((c) => c[2])).toEqual([0, 0, 0, 0, 0])
    backend.close()
    calls.length = 0
    backend.moveTo(1, 1)
    expect(backend.key('KeyA', true)).toBe(false)
    expect(calls).toEqual([])
  })
})
