/**
 * Viewer-side key state tracker.
 *
 * Purpose: the host must never keep a key down that the viewer no longer holds.
 *
 *   R1  every forwarded key-down is remembered by `KeyboardEvent.code`; a key-up is forwarded only
 *       for a remembered key (no orphan key-ups).
 *   R2  `releaseAll()` sends key-up for everything still down, non-modifiers first and modifiers
 *       last. Call it on window blur, visibility change, fullscreen exit, channel close and before
 *       the session ends.
 *   R3  Windows AltGr: Windows reports AltGr as a fake ControlLeft immediately followed by
 *       AltRight. The fake ControlLeft is withheld for a few milliseconds and dropped when AltRight
 *       follows, so the host receives a clean AltRight.
 *   R4  macOS: while Cmd is held the system does not deliver key-up for other keys, so when Meta
 *       goes up every non-modifier key still tracked is released.
 *   R5  `resync()`: given the modifier flags of any later event (pointer, key), release tracked
 *       modifiers the system says are no longer down (their key-up went to another window).
 *   R6  auto-repeat is forwarded as `repeat: true` so that the host can decide per platform.
 *
 * No DOM dependency: the caller feeds it plain objects.
 */
import type { Platform } from '@shared/protocol'

export interface TrackedKey {
  code: string
  down: boolean
  repeat?: true
}

export interface KeyDownLike {
  code: string
  /** `KeyboardEvent.key`; only used to recognise AltGraph on Windows. */
  key?: string | undefined
  repeat?: boolean | undefined
}

export interface ModifierFlags {
  shift?: boolean
  ctrl?: boolean
  /** Pass `altKey || getModifierState('AltGraph')`: on X11 AltGr does not set `altKey`. */
  alt?: boolean
  meta?: boolean
}

export interface KeyTrackerOptions {
  /** Platform of THIS (viewing) device. */
  platform?: Platform
  /** How long a lone ControlLeft is withheld on Windows. */
  altGrWindowMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export const MODIFIER_CODES: ReadonlySet<string> = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'])

const FLAG_OF: Readonly<Record<string, keyof ModifierFlags>> = {
  ShiftLeft: 'shift',
  ShiftRight: 'shift',
  ControlLeft: 'ctrl',
  ControlRight: 'ctrl',
  AltLeft: 'alt',
  AltRight: 'alt',
  MetaLeft: 'meta',
  MetaRight: 'meta'
}

export function isModifierCode(code: string): boolean {
  return MODIFIER_CODES.has(code)
}

export class KeyTracker {
  readonly #send: (key: TrackedKey) => void
  readonly #platform: Platform
  readonly #altGrWindowMs: number
  readonly #setTimer: (fn: () => void, ms: number) => unknown
  readonly #clearTimer: (handle: unknown) => void
  /** Insertion ordered. */
  readonly #down = new Set<string>()
  /** Set while a possibly fake ControlLeft is withheld (Windows). */
  #pendingCtrl: { timer: unknown } | null = null

  constructor(send: (key: TrackedKey) => void, options: KeyTrackerOptions = {}) {
    this.#send = send
    this.#platform = options.platform ?? 'linux'
    this.#altGrWindowMs = options.altGrWindowMs ?? 40
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  keyDown(ev: KeyDownLike): void {
    const { code } = ev
    // cannot be tracked -> could not be released -> never forwarded
    if (!code || code === 'Unidentified') return
    if (this.#platform === 'win32') {
      if (code === 'ControlLeft' && !ev.repeat && !this.#down.has(code) && !this.#pendingCtrl) {
        const timer = this.#setTimer(() => this.#flushPendingCtrl(), this.#altGrWindowMs)
        this.#pendingCtrl = { timer }
        return
      }
      if (this.#pendingCtrl) {
        if (code === 'AltRight' && (ev.key === undefined || ev.key === 'AltGraph')) {
          // the ControlLeft was the AltGr artefact: drop it
          this.#clearTimer(this.#pendingCtrl.timer)
          this.#pendingCtrl = null
        } else if (code !== 'ControlLeft') {
          // a real Ctrl+<key>: keep the order
          this.#flushPendingCtrl()
        }
      }
    }
    if (this.#down.has(code)) {
      this.#send({ code, down: true, repeat: true })
      return
    }
    this.#down.add(code)
    this.#send(ev.repeat ? { code, down: true, repeat: true } : { code, down: true })
  }

  keyUp(ev: { code: string }): void {
    const { code } = ev
    if (this.#platform === 'win32' && code === 'ControlLeft' && this.#pendingCtrl) {
      // a very short real Ctrl tap: send it whole
      this.#flushPendingCtrl()
    }
    if (!this.#down.delete(code)) return // R1
    this.#send({ code, down: false })
    if (this.#platform === 'darwin' && (code === 'MetaLeft' || code === 'MetaRight')) {
      for (const other of [...this.#down]) if (!MODIFIER_CODES.has(other)) this.#release(other) // R4
    }
  }

  /** R5. `flags`: what the system reports right now; an absent flag is not checked. */
  resync(flags: ModifierFlags): void {
    for (const code of [...this.#down]) {
      const flag = FLAG_OF[code]
      if (flag && flags[flag] === false) this.#release(code)
    }
  }

  /** R2. Non-modifiers first, so the host never sees e.g. a bare "c" turn into Ctrl+C. */
  releaseAll(): void {
    if (this.#pendingCtrl) {
      this.#clearTimer(this.#pendingCtrl.timer)
      this.#pendingCtrl = null
    }
    const codes = [...this.#down]
    for (const code of codes.filter((c) => !MODIFIER_CODES.has(c)).reverse()) this.#release(code)
    for (const code of codes.filter((c) => MODIFIER_CODES.has(c)).reverse()) this.#release(code)
  }

  /** Forgets everything without sending (the channel is gone: there is nobody to tell). */
  reset(): void {
    if (this.#pendingCtrl) {
      this.#clearTimer(this.#pendingCtrl.timer)
      this.#pendingCtrl = null
    }
    this.#down.clear()
  }

  /** Drops one key from the table without sending its key-up. */
  forget(code: string): boolean {
    return this.#down.delete(code)
  }

  get pressed(): string[] {
    return [...this.#down]
  }

  isDown(code: string): boolean {
    return this.#down.has(code)
  }

  #release(code: string): void {
    if (this.#down.delete(code)) this.#send({ code, down: false })
  }

  #flushPendingCtrl(): void {
    if (!this.#pendingCtrl) return
    this.#clearTimer(this.#pendingCtrl.timer)
    this.#pendingCtrl = null
    if (!this.#down.has('ControlLeft')) {
      this.#down.add('ControlLeft')
      this.#send({ code: 'ControlLeft', down: true })
    }
  }
}
