import { describe, expect, it } from 'vitest'
import type { Platform } from '@shared/protocol'
import { KeyTracker, type TrackedKey } from './key-tracker'

const fmt = (m: TrackedKey): string => `${m.down ? '+' : '-'}${m.code}${m.repeat ? '*' : ''}`

function mk(platform: Platform = 'linux') {
  const out: string[] = []
  const timers: { fn: () => void; live: boolean }[] = []
  const kt = new KeyTracker((m) => out.push(fmt(m)), {
    platform,
    setTimer: (fn) => {
      const handle = { fn, live: true }
      timers.push(handle)
      return handle
    },
    clearTimer: (handle) => {
      ;(handle as { live: boolean }).live = false
    }
  })
  const fire = (): void => {
    for (const handle of timers.splice(0)) if (handle.live) handle.fn()
  }
  return { kt, out, fire }
}

describe('KeyTracker', () => {
  it('R1 plain press / release; an orphan key-up is not forwarded', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'KeyA' })
    kt.keyUp({ code: 'KeyA' })
    kt.keyUp({ code: 'KeyB' })
    expect(out).toEqual(['+KeyA', '-KeyA'])
  })

  it('R6 auto-repeat is marked, one release at the end', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'KeyA' })
    kt.keyDown({ code: 'KeyA', repeat: true })
    kt.keyDown({ code: 'KeyA', repeat: true })
    kt.keyUp({ code: 'KeyA' })
    expect(out).toEqual(['+KeyA', '+KeyA*', '+KeyA*', '-KeyA'])
  })

  it('R2 blur with Ctrl+Shift+T held: everything released, modifiers last', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'ControlLeft' })
    kt.keyDown({ code: 'ShiftLeft' })
    kt.keyDown({ code: 'KeyT' })
    out.length = 0
    kt.releaseAll()
    expect(out).toEqual(['-KeyT', '-ShiftLeft', '-ControlLeft'])
    expect(kt.pressed).toEqual([])
    kt.keyUp({ code: 'ControlLeft' }) // the late physical key-up after refocus must not be forwarded
    expect(out).toEqual(['-KeyT', '-ShiftLeft', '-ControlLeft'])
  })

  it('unidentified keys are never forwarded (they could not be released)', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'Unidentified' })
    kt.keyDown({ code: '' })
    expect(out).toEqual([])
  })

  it('R3 Windows AltGr artefact: ControlLeft + AltRight(AltGraph) -> only AltRight reaches the host', () => {
    const { kt, out } = mk('win32')
    kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    kt.keyDown({ code: 'AltRight', key: 'AltGraph' })
    kt.keyDown({ code: 'Digit2', key: '@' })
    kt.keyUp({ code: 'Digit2' })
    kt.keyUp({ code: 'ControlLeft' }) // Windows also fakes the release
    kt.keyUp({ code: 'AltRight' })
    expect(out).toEqual(['+AltRight', '+Digit2', '-Digit2', '-AltRight'])
  })

  it('R3 a real Ctrl+C on Windows is unchanged and keeps its order', () => {
    const { kt, out } = mk('win32')
    kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    kt.keyDown({ code: 'KeyC', key: 'c' })
    kt.keyUp({ code: 'KeyC' })
    kt.keyUp({ code: 'ControlLeft' })
    expect(out).toEqual(['+ControlLeft', '+KeyC', '-KeyC', '-ControlLeft'])
  })

  it('R3 Ctrl held alone on Windows is forwarded when the window expires; a quick tap is forwarded whole', () => {
    const a = mk('win32')
    a.kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    expect(a.out).toEqual([])
    a.fire()
    expect(a.out).toEqual(['+ControlLeft'])
    const b = mk('win32')
    b.kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    b.kt.keyUp({ code: 'ControlLeft' })
    expect(b.out).toEqual(['+ControlLeft', '-ControlLeft'])
  })

  it('R3 Ctrl + right Alt that is a plain Alt (US layout on Windows) keeps both keys', () => {
    const { kt, out } = mk('win32')
    kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    kt.keyDown({ code: 'AltRight', key: 'Alt' })
    expect(out).toEqual(['+ControlLeft', '+AltRight'])
  })

  it('R3 is Windows-only: on Linux ControlLeft is forwarded immediately', () => {
    const { kt, out } = mk('linux')
    kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    expect(out).toEqual(['+ControlLeft'])
  })

  it('R3 releaseAll while a ControlLeft is withheld forwards nothing and cancels the timer', () => {
    const { kt, out, fire } = mk('win32')
    kt.keyDown({ code: 'ControlLeft', key: 'Control' })
    kt.releaseAll()
    fire()
    expect(out).toEqual([])
    expect(kt.pressed).toEqual([])
  })

  it('R4 macOS: Cmd+C never delivers key-up for C; releasing Cmd releases C', () => {
    const { kt, out } = mk('darwin')
    kt.keyDown({ code: 'MetaLeft' })
    kt.keyDown({ code: 'KeyC' })
    kt.keyUp({ code: 'MetaLeft' })
    expect(out).toEqual(['+MetaLeft', '+KeyC', '-MetaLeft', '-KeyC'])
    expect(kt.pressed).toEqual([])
  })

  it('R4 keeps other modifiers when Cmd goes up', () => {
    const { kt, out } = mk('darwin')
    kt.keyDown({ code: 'ShiftLeft' })
    kt.keyDown({ code: 'MetaLeft' })
    kt.keyDown({ code: 'KeyZ' })
    out.length = 0
    kt.keyUp({ code: 'MetaLeft' })
    expect(out).toEqual(['-MetaLeft', '-KeyZ'])
    expect(kt.pressed).toEqual(['ShiftLeft'])
  })

  it('R5 resync from a later mouse event releases a modifier whose key-up was eaten', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'AltLeft' }) // the user Alt+Tabs away; the key-up goes to another window
    out.length = 0
    kt.resync({ shift: false, ctrl: false, alt: false, meta: false })
    expect(out).toEqual(['-AltLeft'])
    kt.resync({ shift: false, ctrl: false, alt: false, meta: false })
    expect(out).toEqual(['-AltLeft'])
  })

  it('R5 resync keeps modifiers the system still reports as down, and ignores absent flags', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'ShiftLeft' })
    kt.keyDown({ code: 'ControlLeft' })
    out.length = 0
    kt.resync({ shift: true, alt: false, meta: false })
    expect(out).toEqual([])
  })

  it('reset forgets the state without sending anything', () => {
    const { kt, out } = mk()
    kt.keyDown({ code: 'KeyA' })
    out.length = 0
    kt.reset()
    kt.keyUp({ code: 'KeyA' })
    expect(out).toEqual([])
    expect(kt.isDown('KeyA')).toBe(false)
  })
})
