import { describe, expect, it } from 'vitest'
import { InputMessageSchema } from '@shared/protocol'
import { splitText } from '../../../src/renderer/session/keyboard/logic'
import { DOUBLE_TAP_MS, Gestures, IDENTITY_VIEW, LONG_PRESS_MS, MAX_ZOOM, SCROLL_SPEED, TRACKPAD_SPEED, clampView, panView, zoomView, type GestureMode, type GestureSink, type Target } from './gestures'
import { FILLER, NO_MODS, codeForChar, diffValue, editsToInput, keyPress, modifierTap } from './softkeys'

function rig(mode: GestureMode = 'direct', zoomed = false) {
  const log: unknown[][] = []
  const timers: { fn: () => void; at: number; id: number }[] = []
  let now = 0
  let ids = 0
  const record =
    (name: string) =>
    (...args: unknown[]): void =>
      void log.push([name, ...args])
  const sink: GestureSink = {
    click: record('click') as GestureSink['click'],
    move: record('move') as GestureSink['move'],
    button: record('button') as GestureSink['button'],
    wheel: record('wheel') as GestureSink['wheel'],
    zoom: record('zoom') as GestureSink['zoom'],
    pan: record('pan') as GestureSink['pan'],
    cursorBy: record('cursorBy') as GestureSink['cursorBy'],
    longPress: record('longPress')
  }
  const state = { mode, zoomed }
  const gestures = new Gestures(sink, {
    mode: () => state.mode,
    zoomed: () => state.zoomed,
    setTimeout: (fn, ms) => {
      const id = ++ids
      timers.push({ fn, at: now + ms, id })
      return id
    },
    clearTimeout: (handle) => {
      const index = timers.findIndex((timer) => timer.id === handle)
      if (index >= 0) timers.splice(index, 1)
    }
  })
  const advance = (ms: number): void => {
    now += ms
    for (const timer of timers.filter((candidate) => candidate.at <= now)) {
      timers.splice(timers.indexOf(timer), 1)
      timer.fn()
    }
  }
  const p = (id: number, x: number, y: number) => ({ id, x, y })
  return { gestures, log, advance, now: () => now, p, state, pendingTimers: () => timers.length }
}

describe('direct touch', () => {
  it('a tap is one left click at that point', () => {
    const r = rig()
    r.gestures.start([r.p(1, 100, 200)], r.now())
    r.advance(80)
    r.gestures.end([], r.now())
    expect(r.log).toEqual([['click', 0, { x: 100, y: 200 }]])
    expect(r.pendingTimers()).toBe(0)
  })

  it('a finger that wobbles a few pixels still taps where it landed', () => {
    const r = rig()
    r.gestures.start([r.p(1, 100, 200)], 0)
    r.gestures.move([r.p(1, 104, 197)])
    r.gestures.end([], 60)
    expect(r.log).toEqual([['click', 0, { x: 100, y: 200 }]])
  })

  it('a second tap nearby and soon clicks at the SAME point (double click); a later or distant one does not snap', () => {
    const r = rig()
    r.gestures.start([r.p(1, 100, 200)], r.now())
    r.gestures.end([], r.now())
    r.advance(150)
    r.gestures.start([r.p(2, 112, 190)], r.now())
    r.gestures.end([], r.now())
    expect(r.log).toEqual([
      ['click', 0, { x: 100, y: 200 }],
      ['click', 0, { x: 100, y: 200 }]
    ])
    // a third tap starts over (no triple snapping)
    r.advance(100)
    r.gestures.start([r.p(3, 108, 195)], r.now())
    r.gestures.end([], r.now())
    expect(r.log[2]).toEqual(['click', 0, { x: 108, y: 195 }])
    r.advance(DOUBLE_TAP_MS + 1)
    r.gestures.start([r.p(4, 109, 195)], r.now())
    r.gestures.end([], r.now())
    expect(r.log[3]).toEqual(['click', 0, { x: 109, y: 195 }])
    r.advance(50)
    r.gestures.start([r.p(5, 300, 195)], r.now())
    r.gestures.end([], r.now())
    expect(r.log[4]).toEqual(['click', 0, { x: 300, y: 195 }])
  })

  it('a long press released in place is a right click', () => {
    const r = rig()
    r.gestures.start([r.p(1, 50, 60)], r.now())
    r.advance(LONG_PRESS_MS)
    expect(r.log).toEqual([['longPress']])
    r.advance(300)
    r.gestures.end([], r.now())
    expect(r.log).toEqual([['longPress'], ['click', 2, { x: 50, y: 60 }]])
  })

  it('a long press followed by a drag holds the left button from the press point to the release point', () => {
    const r = rig()
    r.gestures.start([r.p(1, 50, 60)], r.now())
    r.advance(LONG_PRESS_MS)
    r.gestures.move([r.p(1, 90, 60)])
    r.gestures.move([r.p(1, 150, 80)])
    r.gestures.end([], r.now())
    expect(r.log).toEqual([
      ['longPress'],
      ['move', { x: 50, y: 60 }],
      ['button', true, { x: 50, y: 60 }],
      ['move', { x: 90, y: 60 }],
      ['move', { x: 150, y: 80 }],
      ['button', false, { x: 150, y: 80 }]
    ])
  })

  it('a one-finger drag moves the pointer, or pans the view when zoomed in; never clicks', () => {
    const r = rig()
    r.gestures.start([r.p(1, 10, 10)], 0)
    r.gestures.move([r.p(1, 40, 10)])
    r.gestures.end([], 100)
    expect(r.log).toEqual([['move', { x: 40, y: 10 }]])
    const z = rig('direct', true)
    z.gestures.start([z.p(1, 10, 10)], 0)
    z.gestures.move([z.p(1, 40, 25)])
    z.gestures.end([], 100)
    expect(z.log).toEqual([['pan', 30, 15]])
    // no long press fires after the finger moved away
    z.advance(LONG_PRESS_MS * 2)
    expect(z.log).toHaveLength(1)
  })

  it('two fingers moving together scroll: the content follows the fingers', () => {
    const r = rig()
    r.gestures.start([r.p(1, 100, 300)], 0)
    r.gestures.start([r.p(1, 100, 300), r.p(2, 160, 300)], 10)
    r.gestures.move([r.p(1, 100, 280), r.p(2, 160, 280)]) // decides
    r.gestures.move([r.p(1, 100, 260), r.p(2, 160, 260)])
    r.gestures.end([r.p(2, 160, 260)], 400)
    r.gestures.end([], 420)
    // fingers go up 20 px -> the page scrolls down -> positive deltaY
    expect(r.log).toEqual([['wheel', { x: 130, y: 300 }, -0, 20 * SCROLL_SPEED]])
    // the leftover finger did nothing
    r.gestures.start([r.p(3, 5, 5)], 1000)
    r.gestures.end([], 1010)
    expect(r.log.at(-1)).toEqual(['click', 0, { x: 5, y: 5 }])
  })

  it('a pinch zooms around the fingers and never scrolls or clicks', () => {
    const r = rig()
    r.gestures.start([r.p(1, 100, 300), r.p(2, 200, 300)], 0)
    r.gestures.move([r.p(1, 80, 300), r.p(2, 220, 300)]) // 100 -> 140: pinch
    r.gestures.move([r.p(1, 60, 300), r.p(2, 240, 300)]) // 140 -> 180
    r.gestures.end([], 500)
    expect(r.log).toEqual([
      ['zoom', 180 / 140, { x: 150, y: 300 }],
      ['pan', 0, 0]
    ])
  })

  it('a quick two-finger tap is a right click between the fingers; a slow one is nothing', () => {
    const r = rig()
    r.gestures.start([r.p(1, 100, 300), r.p(2, 200, 300)], 0)
    r.gestures.end([], 120)
    expect(r.log).toEqual([['click', 2, { x: 150, y: 300 }]])
    const s = rig()
    s.gestures.start([s.p(1, 100, 300), s.p(2, 200, 300)], 0)
    s.gestures.end([], 900)
    expect(s.log).toEqual([])
  })

  it('a cancelled touch releases a held button and forgets everything', () => {
    const r = rig()
    r.gestures.start([r.p(1, 50, 60)], 0)
    r.advance(LONG_PRESS_MS)
    r.gestures.move([r.p(1, 90, 60)])
    r.gestures.cancel()
    expect(r.log.at(-1)).toEqual(['button', false, { x: 90, y: 60 }])
    expect(r.gestures.active).toBe(false)
    // a third finger during a drag also releases
    const t = rig()
    t.gestures.start([t.p(1, 50, 60)], 0)
    t.advance(LONG_PRESS_MS)
    t.gestures.move([t.p(1, 90, 60)])
    t.gestures.start([t.p(1, 90, 60), t.p(2, 10, 10)], 700)
    expect(t.log.at(-1)).toEqual(['button', false, { x: 90, y: 60 }])
    t.gestures.end([], 800)
    expect(t.log.filter((entry) => entry[0] === 'click')).toEqual([])
  })
})

describe('trackpad mode', () => {
  it('dragging moves the pointer, tapping clicks at the pointer, wherever the finger is', () => {
    const r = rig('trackpad')
    r.gestures.start([r.p(1, 300, 500)], 0)
    r.gestures.move([r.p(1, 320, 500)])
    r.gestures.move([r.p(1, 330, 510)])
    r.gestures.end([], 200)
    expect(r.log).toEqual([
      ['cursorBy', 20 * TRACKPAD_SPEED, 0],
      ['move', 'cursor'],
      ['cursorBy', 10 * TRACKPAD_SPEED, 10 * TRACKPAD_SPEED],
      ['move', 'cursor']
    ])
    r.gestures.start([r.p(2, 20, 700)], 1000)
    r.gestures.end([], 1050)
    expect(r.log.at(-1)).toEqual(['click', 0, 'cursor'])
  })

  it('long press = right click at the pointer; long press and drag = drag with the pointer', () => {
    const r = rig('trackpad')
    r.gestures.start([r.p(1, 300, 500)], r.now())
    r.advance(LONG_PRESS_MS)
    r.gestures.end([], r.now())
    expect(r.log).toEqual([['longPress'], ['click', 2, 'cursor']])
    r.log.length = 0
    r.advance(1000)
    r.gestures.start([r.p(2, 300, 500)], r.now())
    r.advance(LONG_PRESS_MS)
    r.gestures.move([r.p(2, 340, 500)])
    r.gestures.end([], r.now())
    const names = r.log.map((entry) => `${String(entry[0])}:${String(entry[1])}`)
    expect(names).toEqual(['longPress:undefined', 'move:cursor', 'button:true', `cursorBy:${40 * TRACKPAD_SPEED}`, 'move:cursor', 'button:false'])
    const targets: Target[] = r.log.filter((entry) => entry[0] === 'button').map((entry) => entry[2] as Target)
    expect(targets).toEqual(['cursor', 'cursor'])
  })
})

describe('view transform', () => {
  const stage = { width: 400, height: 800 }
  it('zooming keeps the point under the fingers in place and never leaves the stage uncovered', () => {
    const zoomed = zoomView(IDENTITY_VIEW, 2, { x: 100, y: 200 }, stage)
    expect(zoomed).toEqual({ scale: 2, x: -100, y: -200 })
    // the picture point that was under the fingers is still there: (100 - x) / scale
    expect((100 - zoomed.x) / zoomed.scale).toBe(100)
    expect(zoomView(zoomed, 0.1, { x: 0, y: 0 }, stage)).toEqual(IDENTITY_VIEW)
    expect(zoomView(IDENTITY_VIEW, 100, { x: 0, y: 0 }, stage).scale).toBe(MAX_ZOOM)
    expect(panView(zoomed, 1000, 1000, stage)).toEqual({ scale: 2, x: 0, y: 0 })
    expect(panView(zoomed, -1000, -1000, stage)).toEqual({ scale: 2, x: -400, y: -800 })
    expect(clampView({ scale: 0.3, x: 50, y: 50 }, stage)).toEqual(IDENTITY_VIEW)
  })
})

describe('on-screen keyboard', () => {
  it('typed characters become text; removed ones become Backspace; a line break becomes Enter', () => {
    expect(diffValue(FILLER, FILLER + 'h')).toEqual([{ kind: 'text', text: 'h' }])
    expect(diffValue(FILLER + 'hol', FILLER + 'hola')).toEqual([{ kind: 'text', text: 'a' }])
    expect(diffValue(FILLER + 'hola', FILLER + 'hol')).toEqual([{ kind: 'backspace', count: 1 }])
    expect(diffValue(FILLER, FILLER.slice(1))).toEqual([{ kind: 'backspace', count: 1 }])
    expect(diffValue(FILLER + 'a', FILLER + 'a\nb')).toEqual([{ kind: 'enter' }, { kind: 'text', text: 'b' }])
    expect(diffValue(FILLER, FILLER)).toEqual([])
  })

  it('an autocorrection rewrites the end of the word; emoji count as one character', () => {
    expect(diffValue(FILLER + 'qeu', FILLER + 'que ')).toEqual([
      { kind: 'backspace', count: 2 },
      { kind: 'text', text: 'ue ' }
    ])
    expect(diffValue(FILLER + 'a😀', FILLER + 'a')).toEqual([{ kind: 'backspace', count: 1 }])
    expect(diffValue(FILLER, FILLER + 'ñ€😀')).toEqual([{ kind: 'text', text: 'ñ€😀' }])
  })

  it('every message produced is valid on the input channel', () => {
    const edits = diffValue(FILLER + 'qeu', FILLER + 'que\n¡Hola, señor!')
    const { messages, usedMods } = editsToInput(edits, NO_MODS, splitText)
    expect(usedMods).toBe(false)
    for (const message of messages) expect(InputMessageSchema.safeParse(message).success).toBe(true)
    expect(messages.filter((message) => message.t === 'x')).toEqual([
      { t: 'x', s: 'ue' },
      { t: 'x', s: '¡Hola, señor!' }
    ])
    expect(messages.filter((message) => message.t === 'k' && message.down).map((message) => (message as { code: string }).code)).toEqual(['Backspace', 'Backspace', 'Enter'])
    for (const message of [...keyPress('Delete', { ctrl: true, alt: true, meta: false }), ...modifierTap('meta')]) expect(InputMessageSchema.safeParse(message).success).toBe(true)
  })

  it('with Ctrl / Alt / Win armed, a typed letter is a shortcut: modifiers down, key, modifiers up', () => {
    const { messages, usedMods } = editsToInput([{ kind: 'text', text: 'c' }], { ctrl: true, alt: false, meta: false }, splitText)
    expect(usedMods).toBe(true)
    expect(messages).toEqual([
      { t: 'k', code: 'ControlLeft', down: true, mods: 2 },
      { t: 'k', code: 'KeyC', down: true, mods: 2 },
      { t: 'k', code: 'KeyC', down: false, mods: 2 },
      { t: 'k', code: 'ControlLeft', down: false, mods: 0 }
    ])
    expect(keyPress('Delete', { ctrl: true, alt: true, meta: false }).map((message) => [message.code, message.down, message.mods])).toEqual([
      ['ControlLeft', true, 2],
      ['AltLeft', true, 6],
      ['Delete', true, 6],
      ['Delete', false, 6],
      ['AltLeft', false, 2],
      ['ControlLeft', false, 0]
    ])
    expect(codeForChar('R')).toBe('KeyR')
    expect(codeForChar('7')).toBe('Digit7')
    expect(codeForChar('ñ')).toBeNull()
    // a character without a key is not sent as text while a modifier is armed
    expect(editsToInput([{ kind: 'text', text: 'ñ' }], { ctrl: true, alt: false, meta: false }, splitText).messages).toEqual([])
  })
})
