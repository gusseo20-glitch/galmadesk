/**
 * Pure keyboard decisions of the viewer (no DOM, no timers): which keyboard mode is in effect,
 * where one key-down goes (physical key / text / nowhere), the local command chord, the modifier
 * mask of `{t:'k'}` messages and the key sequences of the "send combination" menu.
 */
import { MOD, TEXT_INPUT_MAX_CHARS } from '@shared/constants'
import {
  CAPABILITY,
  sameKeyboardLayout,
  type ActionName,
  type EffectiveKeyboardMode,
  type KeyInputMessage,
  type KeyboardLayout,
  type KeyboardMode,
  type Platform
} from '@shared/protocol'

// ───────────────────────────── mode ─────────────────────────────

/**
 *  forced            the user chose `physical` or `text`
 *  same-layout       auto: both layout maps are known and identical -> physical
 *  different-layout  auto: both are known and differ -> text
 *  unknown-layout    auto: at least one side could not report its layout -> text
 */
export type KeyboardModeReason = 'forced' | 'same-layout' | 'different-layout' | 'unknown-layout'

export interface ResolvedKeyboardMode {
  mode: EffectiveKeyboardMode
  reason: KeyboardModeReason
}

function layoutKnown(layout: KeyboardLayout | null): layout is KeyboardLayout {
  return layout !== null && Object.keys(layout).length > 0
}

export function resolveKeyboardMode(setting: KeyboardMode, local: KeyboardLayout | null, remote: KeyboardLayout | null): ResolvedKeyboardMode {
  if (setting !== 'auto') return { mode: setting, reason: 'forced' }
  if (!layoutKnown(local) || !layoutKnown(remote)) return { mode: 'text', reason: 'unknown-layout' }
  return sameKeyboardLayout(local, remote) ? { mode: 'physical', reason: 'same-layout' } : { mode: 'text', reason: 'different-layout' }
}

// ───────────────────────────── key events ─────────────────────────────

/** The part of a `KeyboardEvent` the viewer looks at. */
export interface KeyEventLike {
  code: string
  key: string
  repeat: boolean
  isComposing: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  /** `getModifierState('AltGraph')` */
  altGraph: boolean
  capsLock: boolean
  numLock: boolean
}

/** A key-down in text mode goes to: the host as a physical key, the hidden editable (text), or nowhere. */
export type KeyRoute = 'physical' | 'text' | 'drop'

/** Exactly one Unicode code point: named keys ("Enter", "F5", "Dead", "Process") are longer. */
export function isPrintableKey(key: string): boolean {
  if (key.length === 0 || key.length > 2) return false
  return [...key].length === 1
}

/**
 * Ctrl / Alt / Meta held in a way that makes the key a shortcut rather than text.
 * AltGr is not a command modifier (Windows reports it as Ctrl+Alt); on macOS Option composes
 * characters, so only Control and Command count there.
 */
export function hasCommandModifier(ev: Pick<KeyEventLike, 'ctrlKey' | 'altKey' | 'metaKey' | 'altGraph'>, platform: Platform): boolean {
  if (platform === 'darwin') return ev.ctrlKey || ev.metaKey
  if (ev.altGraph) return ev.metaKey
  return ev.ctrlKey || ev.altKey || ev.metaKey
}

/**
 * Where a key-down goes.
 *  physical mode: always the physical key (`code`); the host's own layout decides the character.
 *  text mode: printable input without a command modifier is left to the hidden editable element
 *  (it arrives through `beforeinput` / `compositionend`, never from `key`), dead keys and IME
 *  keystrokes too; AltGr itself is not forwarded (it only exists to compose text); everything else
 *  (shortcuts, Enter, arrows, function keys, Shift, Ctrl…) stays physical.
 */
export function routeKeyDown(ev: KeyEventLike, mode: EffectiveKeyboardMode, platform: Platform): KeyRoute {
  if (mode === 'physical') return 'physical'
  if (ev.isComposing || ev.key === 'Process' || ev.key === 'Dead') return 'text'
  if (ev.key === 'AltGraph') return 'drop'
  if (hasCommandModifier(ev, platform)) return 'physical'
  return isPrintableKey(ev.key) ? 'text' : 'physical'
}

// ───────────────────────────── local command chord ─────────────────────────────

export type LocalCommand = 'fullscreen' | 'toolbar' | 'next-monitor' | 'chat' | 'files' | 'info' | 'stats' | 'disconnect'

export const LOCAL_CHORD_LETTERS: Readonly<Record<string, LocalCommand>> = {
  f: 'fullscreen',
  t: 'toolbar',
  m: 'next-monitor',
  c: 'chat',
  a: 'files',
  i: 'info',
  s: 'stats',
  d: 'disconnect'
}

export function chordLetter(command: LocalCommand): string {
  for (const [letter, value] of Object.entries(LOCAL_CHORD_LETTERS)) if (value === command) return letter.toUpperCase()
  return ''
}

/**
 * Ctrl+Alt+Shift+letter (Control+Option+Shift on macOS) never reaches the remote device.
 * The letter is taken from `key` when it is a Latin letter (so AZERTY users press the key labelled
 * "A"), otherwise from the physical position (`code`), e.g. when Option turns it into a symbol.
 */
export function matchLocalChord(ev: Pick<KeyEventLike, 'code' | 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'altGraph'>): LocalCommand | null {
  if (!(ev.ctrlKey && ev.altKey && ev.shiftKey) || ev.metaKey || ev.altGraph) return null
  let letter: string | null = null
  if (/^[a-z]$/i.test(ev.key)) letter = ev.key.toLowerCase()
  else if (/^Key[A-Z]$/.test(ev.code)) letter = ev.code.slice(3).toLowerCase()
  if (letter === null) return null
  return LOCAL_CHORD_LETTERS[letter] ?? null
}

// ───────────────────────────── modifier mask ─────────────────────────────

export interface LockState {
  capsLock: boolean
  numLock: boolean
}

/** MOD bit mask from the set of keys held on the host on behalf of this viewer. */
export function modsMask(pressed: Iterable<string>, altRightIsAltGraph: boolean, locks: LockState): number {
  let mask = 0
  for (const code of pressed) {
    if (code === 'ShiftLeft' || code === 'ShiftRight') mask |= MOD.shift
    else if (code === 'ControlLeft' || code === 'ControlRight') mask |= MOD.ctrl
    else if (code === 'AltLeft') mask |= MOD.alt
    else if (code === 'AltRight') mask |= altRightIsAltGraph ? MOD.altGraph : MOD.alt
    else if (code === 'MetaLeft' || code === 'MetaRight') mask |= MOD.meta
  }
  if (locks.capsLock) mask |= MOD.capsLock
  if (locks.numLock) mask |= MOD.numLock
  return mask
}

const CODE_RE = /^[A-Za-z0-9]{1,32}$/
/** What the wire schema accepts as `code`. */
export function isWireKeyCode(code: string): boolean {
  return CODE_RE.test(code) && code !== 'Unidentified'
}

// ───────────────────────────── send combination ─────────────────────────────

export type ComboId = 'ctrl-alt-del' | 'alt-tab' | 'alt-f4' | 'ctrl-shift-esc' | 'meta' | 'print-screen'

export const COMBO_IDS: readonly ComboId[] = ['ctrl-alt-del', 'alt-tab', 'alt-f4', 'ctrl-shift-esc', 'meta', 'print-screen']

export const COMBO_CODES: Readonly<Record<ComboId, readonly string[]>> = {
  'ctrl-alt-del': ['ControlLeft', 'AltLeft', 'Delete'],
  'alt-tab': ['AltLeft', 'Tab'],
  'alt-f4': ['AltLeft', 'F4'],
  'ctrl-shift-esc': ['ControlLeft', 'ShiftLeft', 'Escape'],
  meta: ['MetaLeft'],
  'print-screen': ['PrintScreen']
}

/** Presses the keys in order and releases them in reverse; `mods` is the state after each event. */
export function comboMessages(codes: readonly string[], locks: LockState = { capsLock: false, numLock: false }): KeyInputMessage[] {
  const out: KeyInputMessage[] = []
  const held: string[] = []
  for (const code of codes) {
    held.push(code)
    out.push({ t: 'k', code, down: true, mods: modsMask(held, false, locks) })
  }
  for (const code of [...codes].reverse()) {
    held.splice(held.lastIndexOf(code), 1)
    out.push({ t: 'k', code, down: false, mods: modsMask(held, false, locks) })
  }
  return out
}

export type ComboPlan = { kind: 'action'; name: ActionName } | { kind: 'keys'; messages: KeyInputMessage[] }

/**
 * Ctrl+Alt+Del cannot be injected as keys on Windows: when the host announces the action it is
 * sent as `action{ctrl-alt-del}`, otherwise as the plain key sequence (enough for X11 hosts).
 */
export function planCombo(id: ComboId, capabilities: readonly string[], locks?: LockState): ComboPlan {
  if (id === 'ctrl-alt-del' && capabilities.includes(CAPABILITY.actionCtrlAltDel)) return { kind: 'action', name: 'ctrl-alt-del' }
  return { kind: 'keys', messages: comboMessages(COMBO_CODES[id], locks) }
}

// ───────────────────────────── text ─────────────────────────────

/** Splits text for `{t:'x'}` messages without cutting a surrogate pair; drops control characters. */
export function splitText(text: string, max: number = TEXT_INPUT_MAX_CHARS): string[] {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  const out: string[] = []
  let chunk = ''
  for (const point of clean) {
    if (chunk.length + point.length > max) {
      out.push(chunk)
      chunk = ''
    }
    chunk += point
  }
  if (chunk.length > 0) out.push(chunk)
  return out
}
