import { describe, expect, it, vi } from 'vitest'
import { INPUT_MAX_HOLD_MS, MOD } from '@shared/constants'
import type { InputMessage, Platform } from '@shared/protocol'
import type { InjectorBackend, InputInjector, LockState } from '../types'
import type { DisplayGeometry, Rect } from './coords'
import { InputPipeline, type InputPipelineDeps } from './pipeline'
import type { TimerApi } from './watchdog'

type Call = string

function recordingInjector(opts: { locks?: LockState; noBack?: boolean; failKey?: string } = {}) {
  const calls: Call[] = []
  const locks = opts.locks ? { ...opts.locks } : null
  const backend: InjectorBackend = {
    name: 'rec',
    moveTo: () => {}, button: () => true, scroll: () => {}, key: () => true,
    typeText: async () => ({ typed: 0, skipped: 0 }), releaseAll: () => {}, close: () => {},
    ...(locks
      ? {
          lockState: () => ({ ...locks }),
          setLockState: (s: Partial<LockState>) => {
            calls.push(`locks ${JSON.stringify(s)}`)
            Object.assign(locks, s)
          }
        }
      : {})
  }
  const injector: InputInjector = {
    backendName: 'rec',
    backend,
    moveTo: (x, y) => { calls.push(`move ${x},${y}`) },
    button: (b, down) => {
      if (opts.noBack && b === 'back') return false
      calls.push(`button ${b} ${down ? 'down' : 'up'}`)
      return true
    },
    scroll: (dx, dy) => { calls.push(`scroll ${dx},${dy}`) },
    key: (code, down) => {
      if (code === opts.failKey) throw new Error('X connection lost')
      if (code === 'Fn') return false
      calls.push(`key ${code} ${down ? 'down' : 'up'}`)
      return true
    },
    typeText: async (text) => {
      calls.push(`text ${text}`)
      if (text === 'fail') throw new Error('no keycodes')
      return { typed: text.length, skipped: 0 }
    },
    releaseAll: () => { calls.push('releaseAll') },
    displaysChanged: () => {},
    close: () => { calls.push('close') }
  }
  return { injector, calls, take: () => calls.splice(0) }
}

const D1: DisplayGeometry = {
  id: '60', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, nativeOrigin: { x: 0, y: 0 },
  physicalBounds: null, pixelSize: { width: 1920, height: 1080 }
}
const D2: DisplayGeometry = {
  id: '61', bounds: { x: 1920, y: 0, width: 1280, height: 1024 }, scaleFactor: 1, nativeOrigin: { x: 1920, y: 0 },
  physicalBounds: null, pixelSize: { width: 1280, height: 1024 }
}

function setup(over: Partial<InputPipelineDeps> & { injectorOpts?: Parameters<typeof recordingInjector>[0] } = {}) {
  const rec = recordingInjector(over.injectorOpts)
  const world = {
    allowed: true, current: '60', windows: [] as Rect[], focused: false, now: 1000,
    peer: 'linux' as Platform | null, hasInjector: true, errors: [] as string[]
  }
  const deps: InputPipelineDeps = {
    platform: 'linux',
    injector: () => (world.hasInjector ? rec.injector : null),
    sessionAllowed: () => world.allowed,
    peerPlatform: () => world.peer,
    currentDisplay: () => world.current,
    displayGeometry: (id) => (id === '60' ? D1 : id === '61' ? D2 : null),
    visibleWindowBounds: () => world.windows,
    anyWindowFocused: () => world.focused,
    now: () => world.now,
    onError: (_e, where) => { world.errors.push(where) },
    ...over
  }
  return { pipeline: new InputPipeline(deps), world, ...rec }
}

const S = 's1'
const move = (x: number, y: number, d = '60'): InputMessage => ({ t: 'm', d, x, y })
const btn = (b: 0 | 1 | 2 | 3 | 4, down: boolean, x = 0.5, y = 0.5, d = '60'): InputMessage => ({ t: 'b', d, x, y, b, down })
const wheel = (dx: number, dy: number, x = 0.5, y = 0.5): InputMessage => ({ t: 'w', d: '60', x, y, dx, dy })
const key = (code: string, down: boolean, mods = 0): InputMessage => ({ t: 'k', code, down, mods })

describe('InputPipeline: permission', () => {
  it('drops everything when the session is not allowed and releases what it held', () => {
    const t = setup()
    t.pipeline.handle(S, [key('ShiftLeft', true, MOD.shift), btn(0, true)])
    t.take()
    t.world.allowed = false
    t.pipeline.handle(S, [move(0.1, 0.1), key('KeyA', true), { t: 'x', s: 'rm -rf' }])
    expect(t.take()).toEqual(['button left up', 'key ShiftLeft up'])
    expect(t.pipeline.dropped['not-allowed']).toBe(3)
    t.pipeline.handle(S, [move(0.1, 0.1)])
    expect(t.take()).toEqual([])
  })
  it('drops everything without an injector', () => {
    const t = setup()
    t.world.hasInjector = false
    t.pipeline.handle(S, [move(0.5, 0.5), key('KeyA', true)])
    expect(t.calls).toEqual([])
    expect(t.pipeline.dropped['no-injector']).toBe(2)
  })
})

describe('InputPipeline: pointer', () => {
  it('maps moves to OS coordinates of the current display', () => {
    const t = setup()
    t.pipeline.handle(S, [move(0, 0), move(1, 1), move((960 + 0.5) / 1920, (540 + 0.5) / 1080)])
    expect(t.take()).toEqual(['move 0,0', 'move 1919,1079', 'move 960,540'])
    t.world.current = '61'
    t.pipeline.handle(S, [move(0, 0, '61'), move(1, 1, '61')])
    expect(t.take()).toEqual(['move 1920,0', 'move 3199,1023'])
  })
  it('uses the mapping of the platform', () => {
    const mac = setup({ platform: 'darwin' })
    mac.pipeline.handle(S, [move(0.5, 0.5)])
    expect(mac.take()).toEqual(['move 960,540'])
    const win = setup({
      platform: 'win32',
      displayGeometry: () => ({ ...D1, bounds: { x: -1536, y: 0, width: 1536, height: 864 }, scaleFactor: 1.25, physicalBounds: { x: -1920, y: 0, width: 1920, height: 1080 } })
    })
    win.pipeline.handle(S, [move(0, 0), move(1, 1)])
    expect(win.take()).toEqual(['move -1920,0', 'move -1,1079'])
  })
  it('drops pointer events for a display that is not the captured one, or unknown', () => {
    const t = setup()
    t.pipeline.handle(S, [move(0.5, 0.5, '61'), btn(0, true, 0.5, 0.5, '61'), move(0.5, 0.5, '99')])
    expect(t.calls).toEqual([])
    expect(t.pipeline.dropped['wrong-display']).toBe(3)
    t.world.current = '99'
    t.pipeline.handle(S, [move(0.5, 0.5, '99')])
    expect(t.calls).toEqual([])
  })
  it('drops moves, presses and wheel inside a visible GalmaDesk window', () => {
    const t = setup()
    t.world.windows = [{ x: 800, y: 400, width: 340, height: 150 }]
    const inside = [900 / 1920, 450 / 1080] as const
    t.pipeline.handle(S, [move(...inside), btn(0, true, ...inside), wheel(0, 100, ...inside)])
    expect(t.calls).toEqual([])
    expect(t.pipeline.dropped['own-window']).toBe(3)
    expect(t.pipeline.held(S).buttons).toEqual([])
    t.pipeline.handle(S, [move(0.1, 0.1), btn(0, true, 0.1, 0.1)])
    expect(t.take()).toEqual(['move 192,108', 'move 192,108', 'button left down'])
  })
  it('the window guard works in DIP on scaled displays', () => {
    const hidpi: DisplayGeometry = { ...D1, bounds: { x: 0, y: 0, width: 960, height: 540 }, scaleFactor: 2 }
    const t = setup({ displayGeometry: () => hidpi })
    t.world.windows = [{ x: 400, y: 200, width: 100, height: 100 }] // DIP
    t.pipeline.handle(S, [move(450 / 960, 250 / 540)]) // pixel 900,500 = DIP 450,250: inside
    expect(t.take()).toEqual([])
    t.pipeline.handle(S, [move(600 / 960, 250 / 540)]) // DIP 600,250 -> pixel 1200,500
    expect(t.take()).toEqual(['move 1200,500'])
  })
  it('a button held by the session is released even when the pointer is now over a GalmaDesk window', () => {
    const t = setup()
    t.pipeline.handle(S, [btn(0, true, 0.1, 0.1)])
    t.take()
    t.world.windows = [{ x: 0, y: 0, width: 1920, height: 1080 }]
    t.pipeline.handle(S, [move(0.5, 0.5), btn(0, false, 0.5, 0.5)])
    expect(t.take()).toEqual(['button left up']) // released in place, no move into the window
    expect(t.pipeline.held(S).buttons).toEqual([])
  })
  it('ignores a release of a button the session does not hold, and a second press', () => {
    const t = setup()
    t.pipeline.handle(S, [btn(2, false)])
    expect(t.calls).toEqual([])
    expect(t.pipeline.dropped['not-held']).toBe(1)
    t.pipeline.handle(S, [btn(2, true), btn(2, true), btn(2, false), btn(2, false)])
    expect(t.take()).toEqual(['move 960,540', 'button right down', 'move 960,540', 'button right up'])
  })
  it('maps the five buttons and does not track one the backend lacks', () => {
    const t = setup({ injectorOpts: { noBack: true } })
    t.pipeline.handle(S, [btn(0, true), btn(1, true), btn(2, true), btn(3, true), btn(4, true)])
    expect(t.take().filter((c) => c.startsWith('button'))).toEqual(['button left down', 'button middle down', 'button right down', 'button forward down'])
    expect(t.pipeline.held(S).buttons).toEqual(['left', 'middle', 'right', 'forward'])
  })
  it('wheel: moves to the position and scrolls whole notches in WHEEL_DELTA units', () => {
    const t = setup()
    t.pipeline.handle(S, [wheel(0, 100)])
    expect(t.take()).toEqual(['move 960,540', 'scroll 0,120'])
    t.world.now += 10
    t.pipeline.handle(S, [wheel(0, 30)])
    expect(t.take()).toEqual(['move 960,540'])
    t.world.now += 10
    t.pipeline.handle(S, [wheel(-250, 70)])
    expect(t.take()).toEqual(['move 960,540', 'scroll -240,120'])
  })
})

describe('InputPipeline: keyboard', () => {
  it('injects presses, repeats and releases and tracks them', () => {
    const t = setup()
    t.pipeline.handle(S, [key('KeyA', true), { t: 'k', code: 'KeyA', down: true, repeat: true, mods: 0 }, key('KeyA', false)])
    expect(t.take()).toEqual(['key KeyA down', 'key KeyA down', 'key KeyA up'])
    expect(t.pipeline.held(S).keys).toEqual([])
  })
  it('ignores a release of a key the session does not hold', () => {
    const t = setup()
    t.pipeline.handle(S, [key('KeyA', false)])
    expect(t.calls).toEqual([])
    expect(t.pipeline.dropped['not-held']).toBe(1)
  })
  it('does not track keys the injector refuses', () => {
    const t = setup()
    t.pipeline.handle(S, [key('Fn', true), key('Fn', false)])
    expect(t.calls).toEqual([])
    expect(t.pipeline.held(S).keys).toEqual([])
    expect(t.pipeline.dropped['unknown-key']).toBe(1)
  })
  it('drops presses and text while a GalmaDesk window is focused, but lets releases of held keys through', () => {
    const t = setup()
    t.pipeline.handle(S, [key('ControlLeft', true, MOD.ctrl)])
    t.take()
    t.world.focused = true
    t.pipeline.handle(S, [key('KeyV', true, MOD.ctrl), { t: 'x', s: 'secret' }, key('ControlLeft', false, 0), key('KeyV', false, 0)])
    expect(t.take()).toEqual(['key ControlLeft up'])
    expect(t.pipeline.dropped['own-focus']).toBe(2)
    expect(t.pipeline.held(S).keys).toEqual([])
  })
  it('releases modifiers whose key-up was lost, as reported by the viewer', () => {
    const t = setup()
    t.pipeline.handle(S, [key('ShiftLeft', true, MOD.shift), key('ControlLeft', true, MOD.shift | MOD.ctrl)])
    t.take()
    t.pipeline.handle(S, [key('KeyA', true, MOD.ctrl)]) // Shift went up without us seeing it
    expect(t.take()).toEqual(['key ShiftLeft up', 'key KeyA down'])
    t.pipeline.handle(S, [key('KeyA', false, 0)])
    expect(t.take()).toEqual(['key KeyA up', 'key ControlLeft up'])
    expect(t.pipeline.held(S).keys).toEqual([])
  })
  it('keeps both sides of a modifier pair straight', () => {
    const t = setup()
    t.pipeline.handle(S, [key('ShiftLeft', true, MOD.shift), key('ShiftRight', true, MOD.shift), key('ShiftLeft', false, MOD.shift)])
    expect(t.take()).toEqual(['key ShiftLeft down', 'key ShiftRight down', 'key ShiftLeft up'])
    expect(t.pipeline.held(S).keys).toEqual(['ShiftRight'])
    t.pipeline.handle(S, [key('ShiftRight', false, 0)])
    expect(t.take()).toEqual(['key ShiftRight up'])
  })
  it('AltGr reported as AltGraph does not release AltRight or ControlLeft', () => {
    const t = setup()
    t.pipeline.handle(S, [key('ControlLeft', true, MOD.ctrl), key('AltRight', true, MOD.altGraph), key('KeyE', true, MOD.altGraph)])
    expect(t.take()).toEqual(['key ControlLeft down', 'key AltRight down', 'key KeyE down'])
  })
  it('mirrors the viewer lock state before a character key (not for modifiers or the lock keys themselves)', () => {
    const t = setup({ injectorOpts: { locks: { capsLock: false, numLock: true } } })
    t.pipeline.handle(S, [key('ShiftLeft', true, MOD.shift | MOD.capsLock), key('CapsLock', true, MOD.shift | MOD.capsLock)])
    expect(t.take()).toEqual(['key ShiftLeft down', 'key CapsLock down'])
    t.pipeline.handle(S, [key('KeyA', true, MOD.shift | MOD.capsLock | MOD.numLock)])
    expect(t.take()).toEqual(['locks {"capsLock":true}', 'key KeyA down'])
    t.pipeline.handle(S, [{ t: 'k', code: 'KeyA', down: true, repeat: true, mods: MOD.shift }])
    expect(t.take()).toEqual(['key KeyA down']) // no sync on repeats
    t.pipeline.handle(S, [key('KeyB', true, MOD.shift)])
    expect(t.take()).toEqual(['locks {"capsLock":false,"numLock":false}', 'key KeyB down'])
  })
  it('a Mac viewer has no NumLock: only CapsLock is mirrored', () => {
    const t = setup({ injectorOpts: { locks: { capsLock: false, numLock: true } } })
    t.world.peer = 'darwin'
    t.pipeline.handle(S, [key('Numpad1', true, 0)])
    expect(t.take()).toEqual(['key Numpad1 down'])
  })
  it('text: forgets held keys (the backend releases them) and reports failures without throwing', async () => {
    const t = setup()
    t.pipeline.handle(S, [key('ShiftLeft', true, MOD.shift), { t: 'x', s: 'ñandú' }, { t: 'x', s: 'fail' }])
    expect(t.take()).toEqual(['key ShiftLeft down', 'text ñandú', 'text fail'])
    expect(t.pipeline.held(S).keys).toEqual([])
    await new Promise((r) => setTimeout(r, 0))
    expect(t.world.errors).toEqual(['text'])
  })
  it('an injector failure is reported and does not stop the batch', () => {
    const t = setup({ injectorOpts: { failKey: 'KeyQ' } })
    t.pipeline.handle(S, [key('KeyQ', true), key('KeyA', true)])
    expect(t.take()).toEqual(['key KeyA down'])
    expect(t.world.errors).toEqual(['key'])
    expect(t.pipeline.held(S).keys).toEqual(['KeyA'])
  })
})

describe('InputPipeline: release paths', () => {
  const hold: InputMessage[] = [key('ControlLeft', true, MOD.ctrl), key('KeyC', true, MOD.ctrl), btn(0, true), btn(2, true)]

  it('{t:"r"} releases buttons first, then keys in reverse order; idempotent', () => {
    const t = setup()
    t.pipeline.handle(S, hold)
    t.take()
    t.pipeline.handle(S, [{ t: 'r' }, { t: 'r' }])
    expect(t.take()).toEqual(['button left up', 'button right up', 'key KeyC up', 'key ControlLeft up'])
    t.pipeline.releaseAll(S)
    t.pipeline.releaseAll('unknown-session')
    expect(t.calls).toEqual([])
  })
  it('sessions are independent', () => {
    const t = setup()
    t.pipeline.handle('a', [key('KeyA', true)])
    t.pipeline.handle('b', [key('KeyB', true)])
    t.take()
    t.pipeline.releaseAll('a')
    expect(t.take()).toEqual(['key KeyA up'])
    expect(t.pipeline.held('b').keys).toEqual(['KeyB'])
    expect(t.pipeline.anythingHeld()).toBe(true)
    t.pipeline.endSession('b')
    expect(t.take()).toEqual(['key KeyB up'])
    expect(t.pipeline.anythingHeld()).toBe(false)
  })
  it('releaseEverything covers every session', () => {
    const t = setup()
    t.pipeline.handle('a', [key('KeyA', true)])
    t.pipeline.handle('b', [btn(1, true)])
    t.take()
    t.pipeline.releaseEverything()
    expect(t.take().sort()).toEqual(['button middle up', 'key KeyA up'])
  })
  it('sweep releases non-modifier keys held longer than INPUT_MAX_HOLD_MS without a repeat', () => {
    const t = setup()
    t.pipeline.handle(S, [key('ShiftLeft', true, MOD.shift), key('KeyA', true, MOD.shift)])
    t.take()
    t.world.now += INPUT_MAX_HOLD_MS - 1
    t.pipeline.sweep()
    expect(t.calls).toEqual([])
    t.world.now += 1
    t.pipeline.sweep()
    expect(t.take()).toEqual(['key KeyA up'])
    expect(t.pipeline.held(S).keys).toEqual(['ShiftLeft'])
  })
  it('heartbeat watchdog: releases everything after 5 s without a heartbeat', () => {
    let fire: (() => void) | null = null
    let delay = 0
    const timers: TimerApi = { setTimeout: (fn, ms) => { fire = fn; delay = ms; return 1 }, clearTimeout: () => { fire = null } }
    const t = setup({ timers })
    t.pipeline.handle(S, hold)
    t.take()
    t.pipeline.heartbeat(S)
    expect(delay).toBe(5000)
    t.pipeline.heartbeat(S)
    expect(t.calls).toEqual([])
    ;(fire as unknown as () => void)()
    expect(t.take()).toEqual(['button left up', 'button right up', 'key KeyC up', 'key ControlLeft up'])
    t.pipeline.heartbeat(S)
    t.pipeline.endSession(S)
    expect(fire).toBeNull() // stopped with the session
  })
  it('nothing is released that the session did not press', () => {
    const t = setup()
    t.pipeline.handle(S, [move(0.5, 0.5)])
    t.take()
    t.pipeline.releaseAll(S)
    t.pipeline.endSession(S)
    t.pipeline.releaseEverything()
    expect(t.calls).toEqual([])
  })
  it('uses Date.now by default', () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(5)
    const rec = recordingInjector()
    const p = new InputPipeline({
      platform: 'linux', injector: () => rec.injector, sessionAllowed: () => true, currentDisplay: () => '60',
      displayGeometry: () => D1, visibleWindowBounds: () => [], anyWindowFocused: () => false
    })
    p.handle(S, [key('KeyA', true)])
    expect(spy).toHaveBeenCalled()
  })
})
