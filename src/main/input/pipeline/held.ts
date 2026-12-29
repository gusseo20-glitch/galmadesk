/**
 * Per-session table of what a remote viewer holds down on this machine, plus modifier bookkeeping.
 *
 * Nothing is ever released that the session did not press, and a release of something not held is
 * ignored. `releaseAll()` returns what has to be released on every exit path.
 */
import { INPUT_MAX_HOLD_MS, MOD } from '@shared/constants'
import { isModifierCode } from '@shared/keymap'
import type { MouseButtonName } from '../types'

export interface HeldSnapshot {
  keys: string[]
  buttons: MouseButtonName[]
}

/** Modifier groups: the codes of each group and the `mods` bits that mean "this group is down". */
const MODIFIER_GROUPS: readonly { codes: readonly string[]; bits: number }[] = [
  { codes: ['ShiftLeft', 'ShiftRight'], bits: MOD.shift },
  // AltGr is reported as AltGraph (and as Ctrl+Alt on Windows): it keeps both Control and Alt alive.
  { codes: ['ControlLeft', 'ControlRight'], bits: MOD.ctrl | MOD.altGraph },
  { codes: ['AltLeft', 'AltRight'], bits: MOD.alt | MOD.altGraph },
  { codes: ['MetaLeft', 'MetaRight'], bits: MOD.meta }
]

const LOCK_CODES: ReadonlySet<string> = new Set(['CapsLock', 'NumLock', 'ScrollLock'])
export const isLockCode = (code: string): boolean => LOCK_CODES.has(code)

export class HeldState {
  /** code -> time of the last down / repeat event */
  private readonly keys = new Map<string, number>()
  private readonly buttons = new Set<MouseButtonName>()

  get empty(): boolean {
    return this.keys.size === 0 && this.buttons.size === 0
  }

  isKeyHeld(code: string): boolean {
    return this.keys.has(code)
  }

  isButtonHeld(button: MouseButtonName): boolean {
    return this.buttons.has(button)
  }

  /** Records a key down. Returns 'press' for a new key, 'repeat' when it was already held. */
  keyDown(code: string, now: number): 'press' | 'repeat' {
    const kind = this.keys.has(code) ? 'repeat' : 'press'
    this.keys.set(code, now)
    return kind
  }

  /** Returns false when the key was not held (the release must then be ignored). */
  keyUp(code: string): boolean {
    return this.keys.delete(code)
  }

  buttonDown(button: MouseButtonName): boolean {
    if (this.buttons.has(button)) return false
    this.buttons.add(button)
    return true
  }

  buttonUp(button: MouseButtonName): boolean {
    return this.buttons.delete(button)
  }

  /**
   * Modifier bookkeeping. `mods` is the viewer's modifier state AFTER a key event; a modifier this
   * session still holds although the viewer says it is up was missed (lost key-up): the codes are
   * removed from the table and returned so the caller releases them.
   */
  staleModifiers(mods: number): string[] {
    const stale: string[] = []
    for (const group of MODIFIER_GROUPS) {
      if ((mods & group.bits) !== 0) continue
      for (const code of group.codes) if (this.keys.delete(code)) stale.push(code)
    }
    return stale
  }

  /** Non-modifier keys held for longer than `maxHoldMs` without a repeat: removed and returned. */
  expiredKeys(now: number, maxHoldMs: number = INPUT_MAX_HOLD_MS): string[] {
    const expired: string[] = []
    for (const [code, at] of this.keys) {
      if (isModifierCode(code)) continue
      if (now - at >= maxHoldMs) expired.push(code)
    }
    for (const code of expired) this.keys.delete(code)
    return expired
  }

  /** Forgets the keys (the injector released them itself, e.g. before typing text). */
  takeKeys(): string[] {
    const keys = [...this.keys.keys()]
    this.keys.clear()
    return keys
  }

  /** Empties the table and returns what was held: buttons first, then keys in reverse press order. */
  releaseAll(): HeldSnapshot {
    const snapshot: HeldSnapshot = { keys: [...this.keys.keys()].reverse(), buttons: [...this.buttons] }
    this.keys.clear()
    this.buttons.clear()
    return snapshot
  }

  snapshot(): HeldSnapshot {
    return { keys: [...this.keys.keys()], buttons: [...this.buttons] }
  }
}

/** Lock state the viewer reported in `mods`. */
export function lockBits(mods: number): { capsLock: boolean; numLock: boolean } {
  return { capsLock: (mods & MOD.capsLock) !== 0, numLock: (mods & MOD.numLock) !== 0 }
}
