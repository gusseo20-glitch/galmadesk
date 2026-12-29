/**
 * Keyboard pipeline of the viewer, DOM-free: the stage feeds it key / input / composition events
 * and it emits `InputMessage`s. Combines the key tracker (stuck-key rules), the mode routing
 * (physical / text) and the local command chord.
 */
import type { EffectiveKeyboardMode, InputMessage, Platform } from '@shared/protocol'
import { KeyTracker, isModifierCode, type KeyTrackerOptions, type ModifierFlags, type TrackedKey } from './key-tracker'
import { comboMessages, isWireKeyCode, matchLocalChord, modsMask, routeKeyDown, splitText, type KeyEventLike, type LocalCommand, type LockState } from './logic'

export interface KeyboardControllerOptions {
  /** Platform of this (viewing) device. */
  platform: Platform
  mode: EffectiveKeyboardMode
  send: (message: InputMessage) => void
  onLocalCommand: (command: LocalCommand) => void
  timers?: Pick<KeyTrackerOptions, 'setTimer' | 'clearTimer' | 'altGrWindowMs'>
}

export interface BeforeInputLike {
  inputType: string
  data: string | null
  isComposing: boolean
}

const SHIFT_CODES = ['ShiftLeft', 'ShiftRight'] as const

/** Adapter for real DOM events. */
export function keyEventLike(ev: KeyboardEvent): KeyEventLike {
  return {
    code: ev.code,
    key: ev.key,
    repeat: ev.repeat,
    isComposing: ev.isComposing,
    ctrlKey: ev.ctrlKey,
    altKey: ev.altKey,
    shiftKey: ev.shiftKey,
    metaKey: ev.metaKey,
    altGraph: ev.getModifierState('AltGraph'),
    capsLock: ev.getModifierState('CapsLock'),
    numLock: ev.getModifierState('NumLock')
  }
}

/** Modifier flags of a pointer or key event for `resync` (AltGr counts as Alt: see ModifierFlags). */
export function modifierFlags(ev: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean; getModifierState(key: string): boolean }): ModifierFlags {
  const altGraph = ev.getModifierState('AltGraph')
  // Windows reports AltGr as Ctrl+Alt: a set AltGraph says nothing about the real Control key.
  return altGraph ? { shift: ev.shiftKey, alt: true, meta: ev.metaKey } : { shift: ev.shiftKey, ctrl: ev.ctrlKey, alt: ev.altKey, meta: ev.metaKey }
}

export class KeyboardController {
  readonly #options: KeyboardControllerOptions
  readonly #tracker: KeyTracker
  #mode: EffectiveKeyboardMode
  #locks: LockState = { capsLock: false, numLock: false }
  #altRightIsAltGraph = false
  /**
   * Shift keys the user still holds but that were released on the host so that literal text is
   * not shifted a second time there. They are pressed again before the next physical key.
   */
  readonly #suspended = new Set<string>()

  constructor(options: KeyboardControllerOptions) {
    this.#options = options
    this.#mode = options.mode
    this.#tracker = new KeyTracker((key) => this.#forward(key), { platform: options.platform, ...options.timers })
  }

  get mode(): EffectiveKeyboardMode {
    return this.#mode
  }

  /** Keys currently held on the host on behalf of this viewer. */
  get pressed(): string[] {
    return this.#tracker.pressed.filter((code) => !this.#suspended.has(code))
  }

  setMode(mode: EffectiveKeyboardMode): void {
    if (mode === this.#mode) return
    this.releaseAll()
    this.#mode = mode
  }

  /** Returns true when the default action of the event must be prevented. */
  handleKeyDown(ev: KeyEventLike): boolean {
    this.#locks = { capsLock: ev.capsLock, numLock: ev.numLock }
    const command = matchLocalChord(ev)
    if (command !== null) {
      if (!ev.repeat) this.#options.onLocalCommand(command)
      return true
    }
    const route = routeKeyDown(ev, this.#mode, this.#options.platform)
    if (route === 'text') return false
    if (route === 'drop' || !isWireKeyCode(ev.code)) return true
    // modifiers do not auto-repeat on every platform; the host never needs their repeats
    if (ev.repeat && isModifierCode(ev.code)) return true
    if (ev.code === 'AltRight') this.#altRightIsAltGraph = ev.key === 'AltGraph'
    this.#resume()
    this.#tracker.keyDown({ code: ev.code, key: ev.key, repeat: ev.repeat })
    return true
  }

  /** Returns true when the default action of the event must be prevented. */
  handleKeyUp(ev: Pick<KeyEventLike, 'code' | 'capsLock' | 'numLock'>): boolean {
    this.#locks = { capsLock: ev.capsLock, numLock: ev.numLock }
    this.#tracker.keyUp({ code: ev.code })
    return true
  }

  /**
   * `beforeinput` of the hidden editable element. Text is only taken from plain insertions;
   * composition text arrives through `handleCompositionEnd`. Returns true = prevent the default.
   */
  handleBeforeInput(ev: BeforeInputLike): boolean {
    if (ev.isComposing || ev.inputType === 'insertCompositionText' || ev.inputType === 'insertFromComposition') return false
    if (this.#mode === 'text' && ev.inputType === 'insertText' && ev.data) this.#sendText(ev.data)
    return true
  }

  handleCompositionEnd(data: string): void {
    if (this.#mode === 'text' && data) this.#sendText(data)
  }

  /** R5: call with the flags of pointer events. */
  resync(flags: ModifierFlags): void {
    this.#tracker.resync(flags)
  }

  /** Key-ups for everything held (blur, visibility change, fullscreen exit, before a combination). */
  releaseAll(): void {
    this.#tracker.releaseAll()
    this.#suspended.clear()
  }

  /** The channel is gone: forget the state without sending. */
  reset(): void {
    this.#tracker.reset()
    this.#suspended.clear()
  }

  /** "Send combination": explicit sequence, independent of what the local keyboard holds. */
  sendKeys(codes: readonly string[]): void {
    this.releaseAll()
    for (const message of comboMessages(codes, this.#locks)) this.#options.send(message)
  }

  #mods(): number {
    return modsMask(this.pressed, this.#altRightIsAltGraph, this.#locks)
  }

  #forward(key: TrackedKey): void {
    if (!key.down && this.#suspended.delete(key.code)) return // already released on the host
    const mods = this.#mods()
    this.#options.send(key.repeat ? { t: 'k', code: key.code, down: key.down, repeat: true, mods } : { t: 'k', code: key.code, down: key.down, mods })
  }

  #sendText(text: string): void {
    for (const code of SHIFT_CODES) {
      if (this.#tracker.isDown(code) && !this.#suspended.has(code)) {
        this.#suspended.add(code)
        this.#options.send({ t: 'k', code, down: false, mods: this.#mods() })
      }
    }
    for (const chunk of splitText(text)) this.#options.send({ t: 'x', s: chunk })
  }

  /** Presses the suspended Shift keys again (the user still holds them) before a physical key. */
  #resume(): void {
    if (this.#suspended.size === 0) return
    for (const code of [...this.#suspended]) {
      this.#suspended.delete(code)
      if (this.#tracker.isDown(code)) this.#options.send({ t: 'k', code, down: true, mods: this.#mods() })
    }
  }
}
