import { describe, expect, it } from 'vitest'
import { MOD } from '@shared/constants'
import { InputMessageSchema } from '@shared/protocol'
import {
  COMBO_CODES,
  COMBO_IDS,
  chordLetter,
  comboMessages,
  hasCommandModifier,
  isPrintableKey,
  isWireKeyCode,
  matchLocalChord,
  modsMask,
  planCombo,
  resolveKeyboardMode,
  routeKeyDown,
  splitText,
  type KeyEventLike
} from './logic'

const ev = (over: Partial<KeyEventLike>): KeyEventLike => ({
  code: 'KeyA',
  key: 'a',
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

const ES = { Semicolon: 'ñ', BracketLeft: '`', KeyA: 'a' }
const US = { Semicolon: ';', BracketLeft: '[', KeyA: 'a' }

describe('resolveKeyboardMode', () => {
  it('a forced setting wins whatever the layouts are', () => {
    expect(resolveKeyboardMode('physical', ES, US)).toEqual({ mode: 'physical', reason: 'forced' })
    expect(resolveKeyboardMode('text', ES, ES)).toEqual({ mode: 'text', reason: 'forced' })
    expect(resolveKeyboardMode('physical', null, null)).toEqual({ mode: 'physical', reason: 'forced' })
  })
  it('auto is physical only when both maps are known and equal', () => {
    expect(resolveKeyboardMode('auto', ES, { ...ES })).toEqual({ mode: 'physical', reason: 'same-layout' })
    expect(resolveKeyboardMode('auto', ES, US)).toEqual({ mode: 'text', reason: 'different-layout' })
    expect(resolveKeyboardMode('auto', ES, { ...ES, KeyB: 'b' })).toEqual({ mode: 'text', reason: 'different-layout' })
  })
  it('auto falls back to text when a layout is unknown or empty', () => {
    expect(resolveKeyboardMode('auto', null, ES)).toEqual({ mode: 'text', reason: 'unknown-layout' })
    expect(resolveKeyboardMode('auto', ES, null)).toEqual({ mode: 'text', reason: 'unknown-layout' })
    expect(resolveKeyboardMode('auto', {}, {})).toEqual({ mode: 'text', reason: 'unknown-layout' })
  })
})

describe('routeKeyDown', () => {
  it('physical mode forwards every key physically, dead keys included', () => {
    expect(routeKeyDown(ev({}), 'physical', 'linux')).toBe('physical')
    expect(routeKeyDown(ev({ code: 'Quote', key: 'Dead' }), 'physical', 'linux')).toBe('physical')
    expect(routeKeyDown(ev({ code: 'AltRight', key: 'AltGraph', altGraph: true }), 'physical', 'linux')).toBe('physical')
  })
  it('text mode: printable keys without a command modifier are text', () => {
    expect(routeKeyDown(ev({ code: 'Semicolon', key: 'ñ' }), 'text', 'linux')).toBe('text')
    expect(routeKeyDown(ev({ code: 'Digit2', key: '"', shiftKey: true }), 'text', 'linux')).toBe('text')
    expect(routeKeyDown(ev({ code: 'Space', key: ' ' }), 'text', 'linux')).toBe('text')
    expect(routeKeyDown(ev({ code: 'KeyE', key: '€', altGraph: true }), 'text', 'linux')).toBe('text')
    expect(routeKeyDown(ev({ code: 'KeyA', key: '😀' }), 'text', 'linux')).toBe('text')
  })
  it('text mode: AltGr reported as Ctrl+Alt on Windows still yields text', () => {
    expect(routeKeyDown(ev({ code: 'Digit2', key: '@', ctrlKey: true, altKey: true, altGraph: true }), 'text', 'win32')).toBe('text')
  })
  it('text mode: shortcuts and non-printables stay physical', () => {
    expect(routeKeyDown(ev({ code: 'KeyC', key: 'c', ctrlKey: true }), 'text', 'linux')).toBe('physical')
    expect(routeKeyDown(ev({ code: 'KeyF', key: 'f', altKey: true }), 'text', 'linux')).toBe('physical')
    expect(routeKeyDown(ev({ code: 'KeyR', key: 'r', metaKey: true }), 'text', 'win32')).toBe('physical')
    for (const [code, key] of [['Enter', 'Enter'], ['Backspace', 'Backspace'], ['ArrowLeft', 'ArrowLeft'], ['F5', 'F5'], ['Tab', 'Tab'], ['Escape', 'Escape'], ['ShiftLeft', 'Shift'], ['ControlLeft', 'Control']] as const) {
      expect(routeKeyDown(ev({ code, key }), 'text', 'linux')).toBe('physical')
    }
  })
  it('text mode: dead keys and IME keystrokes are left to the editable element', () => {
    expect(routeKeyDown(ev({ code: 'Quote', key: 'Dead' }), 'text', 'linux')).toBe('text')
    expect(routeKeyDown(ev({ code: 'KeyA', key: 'Process' }), 'text', 'linux')).toBe('text')
    expect(routeKeyDown(ev({ code: 'KeyA', key: 'a', isComposing: true }), 'text', 'linux')).toBe('text')
    // even with a modifier: a composition in progress must not leak physical keys
    expect(routeKeyDown(ev({ code: 'KeyA', key: 'Process', ctrlKey: true }), 'text', 'linux')).toBe('text')
  })
  it('text mode: AltGr itself is not forwarded, a right Alt that is a plain Alt is', () => {
    expect(routeKeyDown(ev({ code: 'AltRight', key: 'AltGraph', altGraph: true }), 'text', 'linux')).toBe('drop')
    expect(routeKeyDown(ev({ code: 'AltRight', key: 'Alt', altKey: true }), 'text', 'linux')).toBe('physical')
  })
  it('text mode on macOS: Option composes characters, Control and Command are shortcuts', () => {
    expect(routeKeyDown(ev({ code: 'KeyG', key: '©', altKey: true }), 'text', 'darwin')).toBe('text')
    expect(routeKeyDown(ev({ code: 'KeyC', key: 'c', metaKey: true }), 'text', 'darwin')).toBe('physical')
    expect(routeKeyDown(ev({ code: 'KeyA', key: 'a', ctrlKey: true }), 'text', 'darwin')).toBe('physical')
  })
})

describe('helpers', () => {
  it('isPrintableKey', () => {
    expect(isPrintableKey('a')).toBe(true)
    expect(isPrintableKey('€')).toBe(true)
    expect(isPrintableKey('😀')).toBe(true)
    expect(isPrintableKey('')).toBe(false)
    expect(isPrintableKey('F1')).toBe(false)
    expect(isPrintableKey('Enter')).toBe(false)
  })
  it('hasCommandModifier', () => {
    expect(hasCommandModifier({ ctrlKey: true, altKey: true, metaKey: false, altGraph: true }, 'win32')).toBe(false)
    expect(hasCommandModifier({ ctrlKey: true, altKey: false, metaKey: false, altGraph: false }, 'win32')).toBe(true)
    expect(hasCommandModifier({ ctrlKey: false, altKey: true, metaKey: false, altGraph: false }, 'darwin')).toBe(false)
  })
  it('isWireKeyCode matches the wire schema', () => {
    expect(isWireKeyCode('KeyA')).toBe(true)
    expect(isWireKeyCode('')).toBe(false)
    expect(isWireKeyCode('Unidentified')).toBe(false)
    expect(isWireKeyCode('Key-A')).toBe(false)
    expect(isWireKeyCode('A'.repeat(33))).toBe(false)
  })
})

describe('matchLocalChord', () => {
  const chord = (over: Partial<KeyEventLike>) => matchLocalChord(ev({ ctrlKey: true, altKey: true, shiftKey: true, ...over }))
  it('maps the eight letters', () => {
    expect(chord({ code: 'KeyF', key: 'F' })).toBe('fullscreen')
    expect(chord({ code: 'KeyT', key: 'T' })).toBe('toolbar')
    expect(chord({ code: 'KeyM', key: 'M' })).toBe('next-monitor')
    expect(chord({ code: 'KeyC', key: 'C' })).toBe('chat')
    expect(chord({ code: 'KeyA', key: 'A' })).toBe('files')
    expect(chord({ code: 'KeyI', key: 'I' })).toBe('info')
    expect(chord({ code: 'KeyS', key: 'S' })).toBe('stats')
    expect(chord({ code: 'KeyD', key: 'D' })).toBe('disconnect')
  })
  it('needs exactly Ctrl+Alt+Shift, without Meta and without AltGr', () => {
    expect(matchLocalChord(ev({ code: 'KeyF', key: 'F', ctrlKey: true, altKey: true }))).toBeNull()
    expect(matchLocalChord(ev({ code: 'KeyF', key: 'f', ctrlKey: true, shiftKey: true }))).toBeNull()
    expect(chord({ code: 'KeyF', key: 'F', metaKey: true })).toBeNull()
    expect(chord({ code: 'KeyF', key: 'F', altGraph: true })).toBeNull()
    expect(chord({ code: 'KeyX', key: 'X' })).toBeNull()
    expect(chord({ code: 'ShiftLeft', key: 'Shift' })).toBeNull()
  })
  it('prefers the printed letter (AZERTY) and falls back to the position (macOS Option symbols)', () => {
    expect(chord({ code: 'KeyQ', key: 'A' })).toBe('files') // AZERTY: the key labelled A sits on KeyQ
    expect(chord({ code: 'KeyF', key: 'Ï' })).toBe('fullscreen')
  })
  it('chordLetter', () => {
    expect(chordLetter('fullscreen')).toBe('F')
    expect(chordLetter('disconnect')).toBe('D')
  })
})

describe('modsMask', () => {
  const none = { capsLock: false, numLock: false }
  it('combines modifiers and locks', () => {
    expect(modsMask([], false, none)).toBe(0)
    expect(modsMask(['ShiftRight', 'ControlLeft', 'KeyA'], false, none)).toBe(MOD.shift | MOD.ctrl)
    expect(modsMask(['AltLeft', 'MetaLeft'], false, { capsLock: true, numLock: true })).toBe(MOD.alt | MOD.meta | MOD.capsLock | MOD.numLock)
  })
  it('AltRight is AltGraph or Alt depending on the layout', () => {
    expect(modsMask(['AltRight'], true, none)).toBe(MOD.altGraph)
    expect(modsMask(['AltRight'], false, none)).toBe(MOD.alt)
  })
})

describe('combinations', () => {
  it('presses in order and releases in reverse with the modifier state after each event', () => {
    expect(comboMessages(['ControlLeft', 'ShiftLeft', 'Escape'])).toEqual([
      { t: 'k', code: 'ControlLeft', down: true, mods: MOD.ctrl },
      { t: 'k', code: 'ShiftLeft', down: true, mods: MOD.ctrl | MOD.shift },
      { t: 'k', code: 'Escape', down: true, mods: MOD.ctrl | MOD.shift },
      { t: 'k', code: 'Escape', down: false, mods: MOD.ctrl | MOD.shift },
      { t: 'k', code: 'ShiftLeft', down: false, mods: MOD.ctrl },
      { t: 'k', code: 'ControlLeft', down: false, mods: 0 }
    ])
  })
  it('every combination is balanced and valid on the wire', () => {
    for (const id of COMBO_IDS) {
      const messages = comboMessages(COMBO_CODES[id])
      expect(messages).toHaveLength(COMBO_CODES[id].length * 2)
      expect(messages.at(-1)?.mods).toBe(0)
      for (const message of messages) expect(InputMessageSchema.safeParse(message).success).toBe(true)
    }
  })
  it('Ctrl+Alt+Del is an action when the host supports it, keys otherwise', () => {
    expect(planCombo('ctrl-alt-del', ['input', 'action:ctrl-alt-del'])).toEqual({ kind: 'action', name: 'ctrl-alt-del' })
    const plan = planCombo('ctrl-alt-del', ['input'])
    expect(plan.kind).toBe('keys')
    expect(plan.kind === 'keys' && plan.messages.map((m) => m.code)).toEqual(['ControlLeft', 'AltLeft', 'Delete', 'Delete', 'AltLeft', 'ControlLeft'])
    expect(planCombo('alt-tab', ['action:ctrl-alt-del']).kind).toBe('keys')
  })
})

describe('splitText', () => {
  it('keeps short text whole and drops control characters', () => {
    expect(splitText('añá€')).toEqual(['añá€'])
    expect(splitText('a\u0000b\u0007c\u007f')).toEqual(['abc'])
    expect(splitText('')).toEqual([])
  })
  it('splits long text without cutting a surrogate pair', () => {
    const chunks = splitText('😀😀😀', 5)
    expect(chunks).toEqual(['😀😀', '😀'])
    expect(splitText('abcdef', 4)).toEqual(['abcd', 'ef'])
    for (const chunk of splitText('x'.repeat(1300))) expect(InputMessageSchema.safeParse({ t: 'x', s: chunk }).success).toBe(true)
  })
})
