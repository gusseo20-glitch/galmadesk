import { describe, expect, it, vi } from 'vitest'
import type { RobotjsModule } from './native'
import { RobotjsBackend } from './robotjs-backend'

function fakeRobot(): { robot: RobotjsModule; calls: unknown[][] } {
  const calls: unknown[][] = []
  const rec = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]) }
  const robot: RobotjsModule = {
    setMouseDelay: rec('setMouseDelay'), setKeyboardDelay: rec('setKeyboardDelay'), setXDisplayName: rec('setXDisplayName'),
    moveMouse: rec('moveMouse'), dragMouse: rec('dragMouse'), mouseToggle: rec('mouseToggle'), mouseClick: rec('mouseClick'),
    scrollMouse: rec('scrollMouse'),
    keyToggle: (key, down, mods) => {
      if (key === 'bad') throw new Error('Invalid key code specified.')
      calls.push(mods === undefined ? ['keyToggle', key, down] : ['keyToggle', key, down, mods])
    },
    keyTap: rec('keyTap'), unicodeTap: rec('unicodeTap'), typeString: rec('typeString'),
    getMousePos: () => ({ x: 5, y: 6 }), updateScreenMetrics: rec('updateScreenMetrics')
  }
  return { robot, calls }
}

describe('RobotjsBackend (fallback)', () => {
  it('linux: pins the display, accumulates wheel notches, has no X buttons, types through the tool', async () => {
    const { robot, calls } = fakeRobot()
    const typed: string[] = []
    const backend = new RobotjsBackend({ robot, platform: 'linux', display: ':77', typeViaTool: async (t) => { typed.push(t) } })
    expect(calls).toEqual([['setMouseDelay', 0], ['setKeyboardDelay', 0], ['setXDisplayName', ':77']])
    calls.length = 0
    backend.moveTo(10.4, 20.6)
    expect(backend.button('left', true)).toBe(true)
    expect(backend.button('back', true)).toBe(false)
    backend.scroll(0, 60)
    backend.scroll(0, 60)
    backend.scroll(120, 0)
    backend.scroll(0, -40) // direction change: remainder dropped
    expect(backend.key('KeyA', true)).toBe(true)
    expect(backend.key('KeyA', true)).toBe(true) // X auto-repeats: not re-injected
    expect(backend.key('Fn', true)).toBe(false)
    expect(calls).toEqual([
      ['moveMouse', 10, 21], ['mouseToggle', 'down', 'left'], ['scrollMouse', 0, -1], ['scrollMouse', -1, 0], ['keyToggle', 'a', 'down']
    ])
    calls.length = 0
    expect(await backend.typeText('ñ\u0007a')).toEqual({ typed: 2, skipped: 1 })
    expect(typed).toEqual(['ña'])
    expect(calls).toEqual([['keyToggle', 'a', 'up']]) // held keys are released before text
    calls.length = 0
    backend.releaseAll()
    expect(calls).toEqual([['mouseToggle', 'up', 'left']])
    backend.close()
    backend.moveTo(1, 1)
    expect(calls).toHaveLength(1)
  })

  it('reports a key robotjs refuses as not injectable', () => {
    const { robot } = fakeRobot()
    const backend = new RobotjsBackend({ robot, platform: 'linux', keymap: { Odd: { usb: 0, x11: null, win: null, winExt: false, mac: null, robotjs: 'bad', libnut: null } } })
    expect(backend.key('Odd', true)).toBe(false)
  })

  it('win32 (unexecuted there): WHEEL_DELTA units, unicodeTap per UTF-16 unit, screen metrics refresh', async () => {
    const { robot, calls } = fakeRobot()
    const backend = new RobotjsBackend({ robot, platform: 'win32' })
    calls.length = 0
    backend.scroll(120, -240)
    expect(await backend.typeText('a😀\r\n\t')).toEqual({ typed: 5, skipped: 0 })
    backend.displaysChanged()
    expect(calls).toEqual([
      ['scrollMouse', -120, 240], ['unicodeTap', 0x61], ['unicodeTap', 0xd83d], ['unicodeTap', 0xde00], ['keyTap', 'enter'], ['keyTap', 'tab'], ['updateScreenMetrics']
    ])
  })

  it('darwin (unexecuted there): drags, synthesised double click, modifiers on every key event, pixel scroll', async () => {
    const { robot, calls } = fakeRobot()
    let now = 0
    const backend = new RobotjsBackend({ robot, platform: 'darwin', now: () => now })
    calls.length = 0
    backend.moveTo(100, 100)
    backend.button('left', true)
    backend.moveTo(110, 100)
    backend.button('left', false)
    now = 200
    backend.moveTo(100, 100)
    backend.button('left', true) // too far from the first click? no: same spot as the first press -> double click
    backend.button('left', false)
    backend.key('MetaLeft', true)
    backend.key('KeyC', true)
    backend.scroll(0, 120)
    expect(await backend.typeText('hé')).toEqual({ typed: 2, skipped: 0 })
    expect(calls).toEqual([
      ['moveMouse', 100, 100], ['mouseToggle', 'down', 'left'], ['dragMouse', 110, 100, 'left'], ['mouseToggle', 'up', 'left'],
      ['moveMouse', 100, 100], ['mouseClick', 'left', true],
      ['keyToggle', 'command', 'down', ['command']], ['keyToggle', 'c', 'down', ['command']],
      ['scrollMouse', 0, -40],
      ['keyToggle', 'command', 'up', []], ['keyToggle', 'c', 'up', []],
      ['typeString', 'hé']
    ])
  })

  it('uses xdotool only as the default Linux text typer', () => {
    const { robot } = fakeRobot()
    const typer = vi.fn(async () => {})
    const backend = new RobotjsBackend({ robot, platform: 'linux', typeViaTool: typer })
    return backend.typeText('\u0001').then((r) => {
      expect(r).toEqual({ typed: 0, skipped: 1 })
      expect(typer).not.toHaveBeenCalled()
    })
  })
})
