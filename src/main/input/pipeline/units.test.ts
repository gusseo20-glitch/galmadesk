import { describe, expect, it, vi } from 'vitest'
import { INPUT_BATCH_MAX, INPUT_MAX_HOLD_MS, MOD, WHEEL_GESTURE_GAP_MS } from '@shared/constants'
import { pointInRect, pointInsideAnyWindow, shouldDropKeyboard, shouldDropPointer, WINDOW_GUARD_MARGIN_DIP } from './guards'
import { HeldState, isLockCode, lockBits } from './held'
import { parseInputBatch, parseInputMessage } from './validate'
import { HeartbeatWatchdog, type TimerApi } from './watchdog'
import { WheelAccumulator, WHEEL_MAX_NOTCHES_PER_EVENT } from './wheel'

describe('guards', () => {
  const win = { x: 100, y: 100, width: 300, height: 200 }
  it('pointInRect is half-open', () => {
    expect(pointInRect({ x: 100, y: 100 }, win)).toBe(true)
    expect(pointInRect({ x: 399.9, y: 299.9 }, win)).toBe(true)
    expect(pointInRect({ x: 400, y: 150 }, win)).toBe(false)
    expect(pointInRect({ x: 99.9, y: 150 }, win)).toBe(false)
    expect(pointInRect({ x: 150, y: 300 }, win)).toBe(false)
  })
  it('drops pointer targets inside any visible window, with a safety margin', () => {
    expect(shouldDropPointer({ x: 250, y: 200 }, [win])).toBe(true)
    expect(shouldDropPointer({ x: 100 - WINDOW_GUARD_MARGIN_DIP, y: 200 }, [win])).toBe(true)
    expect(shouldDropPointer({ x: 400 + WINDOW_GUARD_MARGIN_DIP - 0.01, y: 200 }, [win])).toBe(true)
    expect(shouldDropPointer({ x: 400 + WINDOW_GUARD_MARGIN_DIP, y: 200 }, [win])).toBe(false)
    expect(shouldDropPointer({ x: 50, y: 50 }, [win])).toBe(false)
    expect(shouldDropPointer({ x: 50, y: 50 }, [])).toBe(false)
    expect(shouldDropPointer({ x: 950, y: 950 }, [win, { x: 900, y: 900, width: 100, height: 100 }])).toBe(true)
  })
  it('ignores empty rectangles and refuses non-finite points', () => {
    expect(pointInsideAnyWindow({ x: 0, y: 0 }, [{ x: 0, y: 0, width: 0, height: 0 }])).toBe(false)
    expect(shouldDropPointer({ x: NaN, y: 1 }, [])).toBe(true)
    expect(shouldDropPointer({ x: 1, y: Infinity }, [])).toBe(true)
  })
  it('drops keyboard input exactly while a GalmaDesk window is focused', () => {
    expect(shouldDropKeyboard(true)).toBe(true)
    expect(shouldDropKeyboard(false)).toBe(false)
  })
})

describe('WheelAccumulator', () => {
  it('a mouse wheel click (100 px) is one notch', () => {
    const w = new WheelAccumulator()
    expect(w.feed(0, 100, 0)).toEqual({ notchesX: 0, notchesY: 1 })
    expect(w.feed(0, 100, 50)).toEqual({ notchesX: 0, notchesY: 1 })
    expect(w.feed(0, -100, 5000)).toEqual({ notchesX: 0, notchesY: -1 })
  })
  it('every gesture yields at least one notch immediately, and the borrowed pixels are paid back', () => {
    const w = new WheelAccumulator()
    const out: number[] = []
    for (let i = 0; i < 20; i++) out.push(w.feed(0, 15, i * 16).notchesY) // 300 px of trackpad scrolling
    expect(out[0]).toBe(1)
    expect(out.reduce((a, b) => a + b, 0)).toBe(3) // 300 px -> 3 notches in total, not 4
    expect(out.indexOf(1, 1)).toBe(13) // second notch when 200 px were reached (14th event)
  })
  it('a tiny gesture still scrolls one notch, and only one', () => {
    const w = new WheelAccumulator()
    expect(w.feed(0, 3, 0).notchesY).toBe(1)
    expect(w.feed(0, 3, 10).notchesY).toBe(0)
    expect(w.feed(0, 3, 20).notchesY).toBe(0)
  })
  it('silence longer than the gesture gap starts a new gesture', () => {
    const w = new WheelAccumulator()
    expect(w.feed(0, 10, 0).notchesY).toBe(1)
    expect(w.feed(0, 10, WHEEL_GESTURE_GAP_MS).notchesY).toBe(0) // exactly the gap: same gesture
    expect(w.feed(0, 10, WHEEL_GESTURE_GAP_MS * 2 + 1).notchesY).toBe(1)
  })
  it('a direction change resets the remainder and counts as a new gesture', () => {
    const w = new WheelAccumulator()
    expect(w.feed(0, 190, 0).notchesY).toBe(1) // remainder 90
    expect(w.feed(0, -5, 10).notchesY).toBe(-1) // not cancelled against the 90 px
    expect(w.feed(0, -94, 20).notchesY).toBe(0) // -99 px in total since the turn: the first notch is still being paid back
    expect(w.feed(0, -101, 30).notchesY).toBe(-1)
  })
  it('axes are independent', () => {
    const w = new WheelAccumulator()
    expect(w.feed(250, 0, 0)).toEqual({ notchesX: 2, notchesY: 0 })
    expect(w.feed(-100, 100, 10)).toEqual({ notchesX: -1, notchesY: 1 })
    expect(w.feed(0, 0, 20)).toEqual({ notchesX: 0, notchesY: 0 })
  })
  it('caps notches per event, ignores non-finite deltas and never returns negative zero', () => {
    const w = new WheelAccumulator()
    expect(w.feed(0, 10_000, 0).notchesY).toBe(WHEEL_MAX_NOTCHES_PER_EVENT)
    expect(w.feed(NaN, Infinity, 10)).toEqual({ notchesX: 0, notchesY: 0 })
    const zero = new WheelAccumulator().feed(0, 0, 0)
    expect(Object.is(zero.notchesX, 0) && Object.is(zero.notchesY, 0)).toBe(true)
  })
  it('reset forgets the gesture', () => {
    const w = new WheelAccumulator()
    w.feed(0, 10, 0)
    w.reset()
    expect(w.feed(0, 10, 1).notchesY).toBe(1)
  })
  it('a clock that goes backwards starts a new gesture instead of stalling', () => {
    const w = new WheelAccumulator()
    w.feed(0, 10, 1000)
    expect(w.feed(0, 10, 5).notchesY).toBe(1)
  })
})

describe('HeldState', () => {
  it('tracks presses, repeats and releases; unknown releases are refused', () => {
    const h = new HeldState()
    expect(h.empty).toBe(true)
    expect(h.keyDown('KeyA', 1)).toBe('press')
    expect(h.keyDown('KeyA', 2)).toBe('repeat')
    expect(h.isKeyHeld('KeyA')).toBe(true)
    expect(h.keyUp('KeyA')).toBe(true)
    expect(h.keyUp('KeyA')).toBe(false)
    expect(h.buttonDown('left')).toBe(true)
    expect(h.buttonDown('left')).toBe(false)
    expect(h.isButtonHeld('left')).toBe(true)
    expect(h.buttonUp('left')).toBe(true)
    expect(h.buttonUp('left')).toBe(false)
    expect(h.empty).toBe(true)
  })
  it('releaseAll returns buttons and keys (most recent key first) and empties the table', () => {
    const h = new HeldState()
    h.keyDown('ControlLeft', 1)
    h.keyDown('KeyC', 2)
    h.buttonDown('left')
    h.buttonDown('right')
    expect(h.snapshot()).toEqual({ keys: ['ControlLeft', 'KeyC'], buttons: ['left', 'right'] })
    expect(h.releaseAll()).toEqual({ keys: ['KeyC', 'ControlLeft'], buttons: ['left', 'right'] })
    expect(h.releaseAll()).toEqual({ keys: [], buttons: [] })
  })
  it('staleModifiers: modifiers the viewer no longer reports are dropped', () => {
    const h = new HeldState()
    for (const c of ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'AltRight', 'MetaLeft', 'KeyA']) h.keyDown(c, 0)
    expect(h.staleModifiers(MOD.shift | MOD.ctrl | MOD.alt | MOD.meta)).toEqual([])
    expect(h.staleModifiers(MOD.ctrl | MOD.alt | MOD.meta).sort()).toEqual(['ShiftLeft', 'ShiftRight'])
    expect(h.staleModifiers(MOD.altGraph)).toEqual(['MetaLeft']) // AltGraph keeps Control and Alt alive
    expect(h.staleModifiers(0).sort()).toEqual(['AltRight', 'ControlLeft'])
    expect(h.snapshot().keys).toEqual(['KeyA']) // never touches non-modifiers
    expect(h.staleModifiers(MOD.capsLock | MOD.numLock)).toEqual([])
  })
  it('expiredKeys releases non-modifier keys held too long without a repeat', () => {
    const h = new HeldState()
    h.keyDown('KeyA', 0)
    h.keyDown('ShiftLeft', 0)
    h.keyDown('KeyB', 0)
    h.keyDown('KeyB', INPUT_MAX_HOLD_MS - 10) // repeat keeps it alive
    expect(h.expiredKeys(INPUT_MAX_HOLD_MS - 1)).toEqual([])
    expect(h.expiredKeys(INPUT_MAX_HOLD_MS)).toEqual(['KeyA'])
    expect(h.snapshot().keys).toEqual(['ShiftLeft', 'KeyB'])
    expect(h.expiredKeys(10 * INPUT_MAX_HOLD_MS)).toEqual(['KeyB']) // modifiers may be held for as long as the user wants
  })
  it('takeKeys forgets keys but keeps buttons', () => {
    const h = new HeldState()
    h.keyDown('KeyA', 0)
    h.buttonDown('middle')
    expect(h.takeKeys()).toEqual(['KeyA'])
    expect(h.snapshot()).toEqual({ keys: [], buttons: ['middle'] })
  })
  it('lock helpers', () => {
    expect(lockBits(MOD.capsLock)).toEqual({ capsLock: true, numLock: false })
    expect(lockBits(MOD.numLock | MOD.shift)).toEqual({ capsLock: false, numLock: true })
    expect([isLockCode('CapsLock'), isLockCode('NumLock'), isLockCode('ScrollLock'), isLockCode('KeyA')]).toEqual([true, true, true, false])
  })
})

function fakeTimers(): TimerApi & { advance(ms: number): void; pending(): number } {
  let now = 0
  let id = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimeout: (fn, ms) => { timers.set(++id, { at: now + ms, fn }); return id },
    clearTimeout: (handle) => { timers.delete(handle as number) },
    advance(ms) {
      now += ms
      for (const [key, t] of [...timers]) if (t.at <= now) { timers.delete(key); t.fn() }
    },
    pending: () => timers.size
  }
}

describe('HeartbeatWatchdog', () => {
  it('is not armed until the first beat', () => {
    const timers = fakeTimers()
    const onTimeout = vi.fn()
    const w = new HeartbeatWatchdog(onTimeout, 5000, timers)
    expect(w.armed).toBe(false)
    timers.advance(60_000)
    expect(onTimeout).not.toHaveBeenCalled()
  })
  it('fires once after 5 s without a beat and re-arms on the next beat', () => {
    const timers = fakeTimers()
    const onTimeout = vi.fn()
    const w = new HeartbeatWatchdog(onTimeout, 5000, timers)
    w.beat()
    timers.advance(4999)
    w.beat()
    timers.advance(4999)
    expect(onTimeout).not.toHaveBeenCalled()
    timers.advance(1)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    expect(w.timedOut).toBe(true)
    timers.advance(60_000)
    expect(onTimeout).toHaveBeenCalledTimes(1)
    w.beat()
    expect(w.timedOut).toBe(false)
    timers.advance(5000)
    expect(onTimeout).toHaveBeenCalledTimes(2)
  })
  it('stop disarms', () => {
    const timers = fakeTimers()
    const onTimeout = vi.fn()
    const w = new HeartbeatWatchdog(onTimeout, 5000, timers)
    w.beat()
    w.stop()
    expect(timers.pending()).toBe(0)
    timers.advance(10_000)
    expect(onTimeout).not.toHaveBeenCalled()
  })
  it('defaults to HEARTBEAT_TIMEOUT_MS with real timers', () => {
    vi.useFakeTimers()
    try {
      const onTimeout = vi.fn()
      const w = new HeartbeatWatchdog(onTimeout)
      w.beat()
      vi.advanceTimersByTime(4999)
      expect(onTimeout).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(onTimeout).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('validation with the shared schema', () => {
  it('accepts every message kind', () => {
    const good = [
      { t: 'm', d: '60', x: 0.5, y: 0.25 },
      { t: 'b', d: '60', x: 0, y: 1, b: 0, down: true },
      { t: 'w', d: '60', x: 0.5, y: 0.5, dx: 0, dy: -120 },
      { t: 'k', code: 'KeyA', down: true, mods: 0 },
      { t: 'k', code: 'KeyA', down: true, repeat: true, mods: 3 },
      { t: 'x', s: 'hola' },
      { t: 'r' }
    ]
    for (const m of good) expect(parseInputMessage(m)).toEqual(m)
    expect(parseInputBatch(good)).toEqual({ messages: good, invalid: 0 })
  })
  it('rejects malformed, out-of-range and extended messages', () => {
    const bad: unknown[] = [
      null, 7, 'm', [], {},
      { t: 'm', d: '60', x: 1.01, y: 0 },
      { t: 'm', d: '60', x: -0.01, y: 0 },
      { t: 'm', d: '60', x: NaN, y: 0 },
      { t: 'm', d: '', x: 0, y: 0 },
      { t: 'm', d: 'a b', x: 0, y: 0 },
      { t: 'm', d: '60', x: 0, y: 0, extra: 1 },
      { t: 'b', d: '60', x: 0, y: 0, b: 5, down: true },
      { t: 'b', d: '60', x: 0, y: 0, b: 0, down: 1 },
      { t: 'w', d: '60', x: 0, y: 0, dx: 1e9, dy: 0 },
      { t: 'k', code: 'Key A', down: true, mods: 0 },
      { t: 'k', code: 'KeyA', down: true, mods: 128 },
      { t: 'k', code: 'KeyA', down: true },
      { t: 'k', code: 'K'.repeat(33), down: true, mods: 0 },
      { t: 'x', s: '' },
      { t: 'x', s: 'x'.repeat(513) },
      { t: 'r', now: true },
      { t: 'zz' }
    ]
    for (const m of bad) expect(parseInputMessage(m)).toBeNull()
    expect(parseInputBatch(bad)).toEqual({ messages: [], invalid: bad.length })
  })
  it('a batch keeps the valid entries, counts the rest and is bounded', () => {
    expect(parseInputBatch([{ t: 'r' }, { t: 'nope' }, { t: 'x', s: 'a' }])).toEqual({ messages: [{ t: 'r' }, { t: 'x', s: 'a' }], invalid: 1 })
    expect(parseInputBatch('not an array')).toEqual({ messages: [], invalid: 1 })
    expect(parseInputBatch(undefined)).toEqual({ messages: [], invalid: 0 })
    const big = Array.from({ length: INPUT_BATCH_MAX + 5 }, () => ({ t: 'r' }))
    const parsed = parseInputBatch(big)
    expect(parsed.messages).toHaveLength(INPUT_BATCH_MAX)
    expect(parsed.invalid).toBe(5)
  })
})
