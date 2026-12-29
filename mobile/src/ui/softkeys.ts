/**
 * The phone's on-screen keyboard as a source of remote input. Pure logic; the component owns the
 * hidden text field.
 *
 * Android keyboards do not send usable key events: they edit a text field (often through
 * composition, rewriting the current word as you type, and replacing it on autocorrect). So the
 * field's value is compared before and after every change, and the difference is replayed on the
 * remote side: Backspace for what disappeared from the end, then the new text.
 */
import { MOD } from '@shared/constants'
import type { InputMessage } from '@shared/protocol'

type KeyMessage = Extract<InputMessage, { t: 'k' }>

/**
 * The field is never empty: with nothing in it the keyboard's delete key produces no event at all.
 * This filler stands for "whatever is in the remote field". Plain spaces would be trimmed or
 * auto-punctuated by some keyboards, hence a non-breaking space pattern.
 */
export const FILLER = '\u00a0'.repeat(8)
/** Above this length the field is reset to the filler (when no composition is in progress). */
export const RESET_LENGTH = 256

export type Edit = { kind: 'backspace'; count: number } | { kind: 'text'; text: string } | { kind: 'enter' }

/** What changed between two values of the field, as edits at the end of the text. */
export function diffValue(previous: string, next: string): Edit[] {
  const before = Array.from(previous)
  const after = Array.from(next)
  let same = 0
  while (same < before.length && same < after.length && before[same] === after[same]) same++
  const edits: Edit[] = []
  if (before.length > same) edits.push({ kind: 'backspace', count: before.length - same })
  let text = ''
  const flush = (): void => {
    if (text.length > 0) edits.push({ kind: 'text', text })
    text = ''
  }
  for (const char of after.slice(same)) {
    if (char === '\n' || char === '\r') {
      flush()
      edits.push({ kind: 'enter' })
    } else {
      // the filler character never travels: a keyboard that re-inserts it means "a space"
      text += char === '\u00a0' ? ' ' : char
    }
  }
  flush()
  return edits
}

export interface StickyMods {
  ctrl: boolean
  alt: boolean
  meta: boolean
}
export const NO_MODS: StickyMods = { ctrl: false, alt: false, meta: false }
export const anyMod = (mods: StickyMods): boolean => mods.ctrl || mods.alt || mods.meta

const MOD_KEYS: readonly { name: keyof StickyMods; code: string; bit: number }[] = [
  { name: 'ctrl', code: 'ControlLeft', bit: MOD.ctrl },
  { name: 'alt', code: 'AltLeft', bit: MOD.alt },
  { name: 'meta', code: 'MetaLeft', bit: MOD.meta }
]

/** One key press with the given modifiers held around it: modifiers down, key down, key up, modifiers up. */
export function keyPress(code: string, mods: StickyMods = NO_MODS): KeyMessage[] {
  const out: KeyMessage[] = []
  const held = MOD_KEYS.filter((mod) => mods[mod.name])
  let mask = 0
  for (const mod of held) {
    mask |= mod.bit
    out.push({ t: 'k', code: mod.code, down: true, mods: mask })
  }
  out.push({ t: 'k', code, down: true, mods: mask }, { t: 'k', code, down: false, mods: mask })
  for (const mod of [...held].reverse()) {
    mask &= ~mod.bit
    out.push({ t: 'k', code: mod.code, down: false, mods: mask })
  }
  return out
}

/** A modifier alone (the Win key opens the start menu). */
export function modifierTap(name: keyof StickyMods): KeyMessage[] {
  const mod = MOD_KEYS.find((candidate) => candidate.name === name)!
  return [
    { t: 'k', code: mod.code, down: true, mods: mod.bit },
    { t: 'k', code: mod.code, down: false, mods: 0 }
  ]
}

const PUNCTUATION: Readonly<Record<string, string>> = {
  ' ': 'Space',
  '-': 'Minus',
  '=': 'Equal',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  ';': 'Semicolon',
  "'": 'Quote',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  '\\': 'Backslash',
  '`': 'Backquote'
}

/**
 * The physical key for a typed character, for shortcuts (Ctrl+C, Alt+F, Win+R): letters and digits
 * are where every layout GalmaDesk maps has them for shortcut purposes; null = no such key.
 */
export function codeForChar(char: string): string | null {
  if (/^[a-zA-Z]$/.test(char)) return `Key${char.toUpperCase()}`
  if (/^[0-9]$/.test(char)) return `Digit${char}`
  return PUNCTUATION[char] ?? null
}

/** The input messages for a list of edits, with one-shot modifiers applied to typed characters. */
export function editsToInput(edits: readonly Edit[], mods: StickyMods, splitText: (text: string) => string[]): { messages: InputMessage[]; usedMods: boolean } {
  const messages: InputMessage[] = []
  let usedMods = false
  for (const edit of edits) {
    if (edit.kind === 'backspace') {
      for (let i = 0; i < edit.count; i++) messages.push(...keyPress('Backspace'))
    } else if (edit.kind === 'enter') {
      messages.push(...keyPress('Enter', mods))
      usedMods ||= anyMod(mods)
    } else if (anyMod(mods)) {
      // Ctrl / Alt / Win + characters: shortcuts, sent as keys. Characters without a key are dropped.
      for (const char of edit.text) {
        const code = codeForChar(char)
        if (code) messages.push(...keyPress(code, mods))
      }
      usedMods = true
    } else {
      for (const chunk of splitText(edit.text)) messages.push({ t: 'x', s: chunk })
    }
  }
  return { messages, usedMods }
}
