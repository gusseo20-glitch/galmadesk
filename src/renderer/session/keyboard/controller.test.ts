import { describe, expect, it } from 'vitest'
import { MOD } from '@shared/constants'
import { InputMessageSchema, type EffectiveKeyboardMode, type InputMessage, type Platform } from '@shared/protocol'
import { KeyboardController } from './controller'
import type { KeyEventLike, LocalCommand } from './logic'

const ev = (code: string, key: string, over: Partial<KeyEventLike> = {}): KeyEventLike => ({
  code,
  key,
  repeat: false,
  isComposing: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  altGraph: false,
  capsLock: false,
  numLock: false,
  ...over
})
const up = (code: string) => ({ code, capsLock: false, numLock: false })

function fmt(m: InputMessage): string {
  if (m.t === 'k') return `${m.down ? '+' : '-'}${m.code}${m.repeat ? '*' : ''}`
  if (m.t === 'x') return `"${m.s}"`
  return m.t
}

function mk(mode: EffectiveKeyboardMode, platform: Platform = 'linux') {
  const sent: InputMessage[] = []
  const commands: LocalCommand[] = []
  const timers: { fn: () => void; live: boolean }[] = []
  const kc = new KeyboardController({
    platform,
    mode,
    send: (m) => {
      expect(InputMessageSchema.safeParse(m).success).toBe(true)
      sent.push(m)
    },
    onLocalCommand: (c) => commands.push(c),
    timers: {
      setTimer: (fn) => {
        const handle = { fn, live: true }
        timers.push(handle)
        return handle
      },
      clearTimer: (handle) => {
        ;(handle as { live: boolean }).live = false
      }
    }
  })
  return { kc, sent, commands, out: () => sent.map(fmt), fire: () => timers.splice(0).forEach((h) => h.live && h.fn()) }
}

describe('KeyboardController, physical mode', () => {
  it('forwards codes with the modifier state after each event and prevents the default', () => {
    const { kc, sent } = mk('physical')
    expect(kc.handleKeyDown(ev('ShiftLeft', 'Shift', { shiftKey: true }))).toBe(true)
    expect(kc.handleKeyDown(ev('Semicolon', 'Ñ', { shiftKey: true }))).toBe(true)
    kc.handleKeyUp(up('Semicolon'))
    kc.handleKeyUp(up('ShiftLeft'))
    expect(sent).toEqual([
      { t: 'k', code: 'ShiftLeft', down: true, mods: MOD.shift },
      { t: 'k', code: 'Semicolon', down: true, mods: MOD.shift },
      { t: 'k', code: 'Semicolon', down: false, mods: MOD.shift },
      { t: 'k', code: 'ShiftLeft', down: false, mods: 0 }
    ])
  })
  it('marks auto-repeat, never repeats modifiers, carries lock state', () => {
    const { kc, sent, out } = mk('physical')
    kc.handleKeyDown(ev('KeyA', 'A', { capsLock: true }))
    kc.handleKeyDown(ev('KeyA', 'A', { capsLock: true, repeat: true }))
    kc.handleKeyDown(ev('ShiftLeft', 'Shift', { capsLock: true }))
    kc.handleKeyDown(ev('ShiftLeft', 'Shift', { capsLock: true, repeat: true }))
    expect(out()).toEqual(['+KeyA', '+KeyA*', '+ShiftLeft'])
    expect(sent[0]).toMatchObject({ mods: MOD.capsLock })
    expect(sent[2]).toMatchObject({ mods: MOD.capsLock | MOD.shift })
  })
  it('AltGr is reported in the mask', () => {
    const { kc, sent } = mk('physical')
    kc.handleKeyDown(ev('AltRight', 'AltGraph', { altGraph: true }))
    kc.handleKeyDown(ev('Digit2', '@', { altGraph: true }))
    expect(sent.map((m) => m.t === 'k' && m.mods)).toEqual([MOD.altGraph, MOD.altGraph])
  })
  it('Windows AltGr artefact is dropped end to end', () => {
    const { kc, out } = mk('physical', 'win32')
    kc.handleKeyDown(ev('ControlLeft', 'Control', { ctrlKey: true }))
    kc.handleKeyDown(ev('AltRight', 'AltGraph', { ctrlKey: true, altKey: true, altGraph: true }))
    kc.handleKeyDown(ev('KeyE', '€', { ctrlKey: true, altKey: true, altGraph: true }))
    kc.handleKeyUp(up('KeyE'))
    kc.handleKeyUp(up('ControlLeft'))
    kc.handleKeyUp(up('AltRight'))
    expect(out()).toEqual(['+AltRight', '+KeyE', '-KeyE', '-AltRight'])
  })
  it('never takes text from beforeinput or composition', () => {
    const { kc, out } = mk('physical')
    expect(kc.handleBeforeInput({ inputType: 'insertText', data: 'a', isComposing: false })).toBe(true)
    kc.handleCompositionEnd('á')
    expect(out()).toEqual([])
  })
  it('drops keys whose code cannot travel', () => {
    const { kc, out } = mk('physical')
    expect(kc.handleKeyDown(ev('', 'Unidentified'))).toBe(true)
    expect(kc.handleKeyDown(ev('Unidentified', 'a'))).toBe(true)
    expect(out()).toEqual([])
  })
})

describe('KeyboardController, text mode', () => {
  it('printable keys are not forwarded on keydown; the text comes from beforeinput', () => {
    const { kc, out } = mk('text')
    expect(kc.handleKeyDown(ev('Semicolon', 'ñ'))).toBe(false) // let the editable element receive it
    expect(kc.handleBeforeInput({ inputType: 'insertText', data: 'ñ', isComposing: false })).toBe(true)
    kc.handleKeyUp(up('Semicolon'))
    expect(out()).toEqual(['"ñ"'])
  })
  it('dead-key composition: nothing physical, one text message at compositionend', () => {
    const { kc, out } = mk('text')
    expect(kc.handleKeyDown(ev('Quote', 'Dead'))).toBe(false)
    expect(kc.handleBeforeInput({ inputType: 'insertCompositionText', data: '´', isComposing: true })).toBe(false)
    expect(kc.handleKeyDown(ev('KeyA', 'Process', { isComposing: true }))).toBe(false)
    expect(kc.handleBeforeInput({ inputType: 'insertCompositionText', data: 'á', isComposing: true })).toBe(false)
    kc.handleCompositionEnd('á')
    kc.handleKeyUp(up('Quote'))
    kc.handleKeyUp(up('KeyA'))
    expect(out()).toEqual(['"á"'])
  })
  it('shortcuts and non-printables stay physical', () => {
    const { kc, out } = mk('text')
    kc.handleKeyDown(ev('ControlLeft', 'Control', { ctrlKey: true }))
    expect(kc.handleKeyDown(ev('KeyC', 'c', { ctrlKey: true }))).toBe(true)
    kc.handleKeyUp(up('KeyC'))
    kc.handleKeyUp(up('ControlLeft'))
    kc.handleKeyDown(ev('Enter', 'Enter'))
    kc.handleKeyUp(up('Enter'))
    expect(out()).toEqual(['+ControlLeft', '+KeyC', '-KeyC', '-ControlLeft', '+Enter', '-Enter'])
  })
  it('AltGr is not forwarded; the composed character is sent as text', () => {
    const { kc, out } = mk('text')
    expect(kc.handleKeyDown(ev('AltRight', 'AltGraph', { altGraph: true }))).toBe(true)
    expect(kc.handleKeyDown(ev('Digit2', '@', { altGraph: true }))).toBe(false)
    kc.handleBeforeInput({ inputType: 'insertText', data: '@', isComposing: false })
    kc.handleKeyUp(up('Digit2'))
    kc.handleKeyUp(up('AltRight'))
    expect(out()).toEqual(['"@"'])
  })
  it('a held Shift is released on the host before literal text and pressed again for the next physical key', () => {
    const { kc, out, sent } = mk('text')
    kc.handleKeyDown(ev('ShiftLeft', 'Shift', { shiftKey: true }))
    kc.handleKeyDown(ev('KeyA', 'A', { shiftKey: true }))
    kc.handleBeforeInput({ inputType: 'insertText', data: 'A', isComposing: false })
    kc.handleKeyDown(ev('KeyB', 'B', { shiftKey: true }))
    kc.handleBeforeInput({ inputType: 'insertText', data: 'B', isComposing: false })
    expect(out()).toEqual(['+ShiftLeft', '-ShiftLeft', '"A"', '"B"'])
    expect(kc.pressed).toEqual([])
    kc.handleKeyDown(ev('ArrowLeft', 'ArrowLeft', { shiftKey: true })) // Shift+Arrow must select on the host
    expect(out().slice(4)).toEqual(['+ShiftLeft', '+ArrowLeft'])
    expect(sent.at(-1)).toMatchObject({ mods: MOD.shift })
    kc.handleKeyUp(up('ArrowLeft'))
    kc.handleKeyUp(up('ShiftLeft'))
    expect(out().slice(6)).toEqual(['-ArrowLeft', '-ShiftLeft'])
  })
  it('releasing a suspended Shift sends no second key-up', () => {
    const { kc, out } = mk('text')
    kc.handleKeyDown(ev('ShiftLeft', 'Shift', { shiftKey: true }))
    kc.handleBeforeInput({ inputType: 'insertText', data: 'A', isComposing: false })
    kc.handleKeyUp(up('ShiftLeft'))
    kc.releaseAll()
    expect(out()).toEqual(['+ShiftLeft', '-ShiftLeft', '"A"'])
  })
  it('other input types are swallowed (paste, drop, line breaks)', () => {
    const { kc, out } = mk('text')
    for (const inputType of ['insertFromPaste', 'insertFromDrop', 'insertLineBreak', 'deleteContentBackward', 'historyUndo']) {
      expect(kc.handleBeforeInput({ inputType, data: 'x', isComposing: false })).toBe(true)
    }
    expect(out()).toEqual([])
  })
  it('long text is split into valid messages', () => {
    const { kc, sent } = mk('text')
    kc.handleCompositionEnd('字'.repeat(600))
    expect(sent.map((m) => (m.t === 'x' ? m.s.length : -1))).toEqual([512, 88])
  })
})

describe('KeyboardController, shared behaviour', () => {
  it('the local chord never reaches the host and fires once', () => {
    for (const mode of ['physical', 'text'] as const) {
      const { kc, out, commands } = mk(mode)
      const held = { ctrlKey: true, altKey: true, shiftKey: true }
      kc.handleKeyDown(ev('ControlLeft', 'Control', { ctrlKey: true }))
      kc.handleKeyDown(ev('AltLeft', 'Alt', { ctrlKey: true, altKey: true }))
      kc.handleKeyDown(ev('ShiftLeft', 'Shift', held))
      expect(kc.handleKeyDown(ev('KeyF', 'F', held))).toBe(true)
      expect(kc.handleKeyDown(ev('KeyF', 'F', { ...held, repeat: true }))).toBe(true)
      kc.handleKeyUp(up('KeyF'))
      expect(commands).toEqual(['fullscreen'])
      expect(out()).toEqual(['+ControlLeft', '+AltLeft', '+ShiftLeft'])
      kc.releaseAll()
      expect(out().slice(3)).toEqual(['-ShiftLeft', '-AltLeft', '-ControlLeft'])
    }
  })
  it('releaseAll (blur, visibility, fullscreen exit): non-modifiers first, late key-ups ignored', () => {
    const { kc, out, sent } = mk('physical')
    kc.handleKeyDown(ev('ControlLeft', 'Control', { ctrlKey: true }))
    kc.handleKeyDown(ev('KeyT', 't', { ctrlKey: true }))
    kc.releaseAll()
    kc.handleKeyUp(up('KeyT'))
    kc.handleKeyUp(up('ControlLeft'))
    expect(out()).toEqual(['+ControlLeft', '+KeyT', '-KeyT', '-ControlLeft'])
    expect(sent.at(-1)).toMatchObject({ mods: 0 })
  })
  it('reset (channel closed) sends nothing', () => {
    const { kc, out } = mk('physical')
    kc.handleKeyDown(ev('KeyA', 'a'))
    kc.reset()
    kc.handleKeyUp(up('KeyA'))
    expect(out()).toEqual(['+KeyA'])
    expect(kc.pressed).toEqual([])
  })
  it('resync releases a modifier whose key-up was eaten by another window', () => {
    const { kc, out } = mk('physical')
    kc.handleKeyDown(ev('AltLeft', 'Alt', { altKey: true }))
    kc.resync({ shift: false, ctrl: false, alt: false, meta: false })
    expect(out()).toEqual(['+AltLeft', '-AltLeft'])
  })
  it('switching the mode releases what is held', () => {
    const { kc, out } = mk('physical')
    kc.handleKeyDown(ev('KeyA', 'a'))
    kc.setMode('text')
    expect(out()).toEqual(['+KeyA', '-KeyA'])
    expect(kc.mode).toBe('text')
    kc.setMode('text')
    expect(out()).toHaveLength(2)
  })
  it('sendKeys releases held keys first, then sends a balanced sequence', () => {
    const { kc, out } = mk('physical')
    kc.handleKeyDown(ev('ShiftLeft', 'Shift', { shiftKey: true }))
    kc.sendKeys(['AltLeft', 'Tab'])
    expect(out()).toEqual(['+ShiftLeft', '-ShiftLeft', '+AltLeft', '+Tab', '-Tab', '-AltLeft'])
  })
})
