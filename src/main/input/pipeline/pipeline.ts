/**
 * The input pipeline of the host: what happens between a validated `InputMessage` and the injector.
 *
 *   permission check -> display check -> coordinate mapping -> own-window guards -> held-key table -> injector
 *
 * Everything it needs from the rest of the app comes in through `InputPipelineDeps`, so the whole
 * behaviour is unit-tested with a recording injector. One pipeline serves every host session; state
 * (held keys and buttons, wheel remainders, heartbeat watchdog) is kept per session.
 */
import { MOUSE_BUTTON, type InputMessage, type Platform } from '@shared/protocol'
import { HEARTBEAT_TIMEOUT_MS, INPUT_MAX_HOLD_MS } from '@shared/constants'
import { isModifierCode } from '@shared/keymap'
import { WHEEL_DELTA, type InputInjector, type MouseButtonName } from '../types'
import { mapToDip, mapToOsPoint, type DisplayGeometry, type Point, type Rect } from './coords'
import { shouldDropKeyboard, shouldDropPointer } from './guards'
import { HeldState, isLockCode, lockBits, type HeldSnapshot } from './held'
import { HeartbeatWatchdog, type TimerApi } from './watchdog'
import { WheelAccumulator } from './wheel'

const BUTTON_NAME: Readonly<Record<number, MouseButtonName>> = {
  [MOUSE_BUTTON.left]: 'left',
  [MOUSE_BUTTON.middle]: 'middle',
  [MOUSE_BUTTON.right]: 'right',
  [MOUSE_BUTTON.back]: 'back',
  [MOUSE_BUTTON.forward]: 'forward'
}

export interface InputPipelineDeps {
  platform: Platform
  /** The shared injector, or null when no backend is available (everything is dropped then). */
  injector(): InputInjector | null
  /** True for a connected host session that has the `control` permission while input can be injected. */
  sessionAllowed(sessionId: string): boolean
  /** Platform of the viewer (decides whether its NumLock state means anything); null when unknown. */
  peerPlatform?(sessionId: string): Platform | null
  /** Id of the display the session captures; null when unknown. */
  currentDisplay(sessionId: string): string | null
  displayGeometry(displayId: string): DisplayGeometry | null
  /** DIP rectangles of every visible GalmaDesk window. */
  visibleWindowBounds(): readonly Rect[]
  /** Some GalmaDesk window has the keyboard focus. */
  anyWindowFocused(): boolean
  now?(): number
  timers?: TimerApi
  /** Injector failures (never message contents). */
  onError?(error: unknown, where: string): void
}

export type DropReason = 'not-allowed' | 'no-injector' | 'wrong-display' | 'own-window' | 'own-focus' | 'not-held' | 'unknown-key'

interface SessionState {
  held: HeldState
  wheel: WheelAccumulator
  watchdog: HeartbeatWatchdog | null
}

export class InputPipeline {
  private readonly deps: InputPipelineDeps
  private readonly sessions = new Map<string, SessionState>()
  private readonly now: () => number
  /** Counters by reason, for diagnostics and tests. */
  readonly dropped: Record<DropReason, number> = {
    'not-allowed': 0, 'no-injector': 0, 'wrong-display': 0, 'own-window': 0, 'own-focus': 0, 'not-held': 0, 'unknown-key': 0
  }

  constructor(deps: InputPipelineDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  private state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = { held: new HeldState(), wheel: new WheelAccumulator(), watchdog: null }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  private guarded(where: string, fn: () => void): void {
    try {
      fn()
    } catch (error) {
      this.deps.onError?.(error, where)
    }
  }

  /** What a session holds right now (tests, diagnostics). */
  held(sessionId: string): HeldSnapshot {
    return this.sessions.get(sessionId)?.held.snapshot() ?? { keys: [], buttons: [] }
  }

  /** True when any session holds a key or a button. */
  anythingHeld(): boolean {
    for (const state of this.sessions.values()) if (!state.held.empty) return true
    return false
  }

  /** Validated messages of the `input` channel of `sessionId`, in order. */
  handle(sessionId: string, messages: readonly InputMessage[]): void {
    if (!this.deps.sessionAllowed(sessionId)) {
      this.dropped['not-allowed'] += messages.length
      this.releaseAll(sessionId) // nothing may stay down once control is gone
      return
    }
    const injector = this.deps.injector()
    if (!injector) {
      this.dropped['no-injector'] += messages.length
      return
    }
    const state = this.state(sessionId)
    for (const message of messages) {
      switch (message.t) {
        case 'r':
          this.releaseAll(sessionId)
          break
        case 'm': {
          const target = this.pointerTarget(sessionId, message.d, message.x, message.y)
          if (target) this.guarded('move', () => injector.moveTo(target.x, target.y))
          break
        }
        case 'b':
          this.button(injector, state, sessionId, message)
          break
        case 'w': {
          const target = this.pointerTarget(sessionId, message.d, message.x, message.y)
          if (!target) break
          const { notchesX, notchesY } = state.wheel.feed(message.dx, message.dy, this.now())
          this.guarded('wheel', () => {
            injector.moveTo(target.x, target.y)
            if (notchesX || notchesY) injector.scroll(notchesX * WHEEL_DELTA, notchesY * WHEEL_DELTA)
          })
          break
        }
        case 'k':
          this.key(injector, state, sessionId, message)
          break
        case 'x':
          this.text(injector, state, message.s)
          break
      }
    }
  }

  /** OS coordinates of a pointer message, or null when it must be dropped. */
  private pointerTarget(sessionId: string, displayId: string, nx: number, ny: number): Point | null {
    if (this.deps.currentDisplay(sessionId) !== displayId) {
      this.dropped['wrong-display']++
      return null
    }
    const display = this.deps.displayGeometry(displayId)
    if (!display) {
      this.dropped['wrong-display']++
      return null
    }
    if (shouldDropPointer(mapToDip(display, nx, ny), this.deps.visibleWindowBounds())) {
      this.dropped['own-window']++
      return null
    }
    try {
      return mapToOsPoint(this.deps.platform, display, nx, ny)
    } catch (error) {
      this.deps.onError?.(error, 'map')
      return null
    }
  }

  private button(injector: InputInjector, state: SessionState, sessionId: string, message: Extract<InputMessage, { t: 'b' }>): void {
    const name = BUTTON_NAME[message.b]
    if (!name) return
    if (!message.down && !state.held.isButtonHeld(name)) {
      this.dropped['not-held']++
      return
    }
    const target = this.pointerTarget(sessionId, message.d, message.x, message.y)
    if (message.down) {
      if (!target) return
      if (!state.held.buttonDown(name)) return // already down: the viewer repeats nothing for buttons
      this.guarded('button', () => {
        injector.moveTo(target.x, target.y)
        if (!injector.button(name, true)) state.held.buttonUp(name) // this backend has no such button
      })
      return
    }
    // A release of a button this session holds always goes through. When the position is not
    // acceptable (own window, other display) the button is released where the pointer is.
    state.held.buttonUp(name)
    this.guarded('button', () => {
      if (target) injector.moveTo(target.x, target.y)
      injector.button(name, false)
    })
  }

  private key(injector: InputInjector, state: SessionState, sessionId: string, message: Extract<InputMessage, { t: 'k' }>): void {
    const { code, down, mods } = message
    if (!down) {
      if (state.held.keyUp(code)) this.guarded('key', () => void injector.key(code, false))
      else this.dropped['not-held']++
      this.releaseStaleModifiers(injector, state, mods)
      return
    }
    if (shouldDropKeyboard(this.deps.anyWindowFocused())) {
      this.dropped['own-focus']++
      return
    }
    this.releaseStaleModifiers(injector, state, mods, code)
    const first = !state.held.isKeyHeld(code)
    if (first && !isModifierCode(code) && !isLockCode(code)) this.syncLocks(injector, sessionId, mods)
    let injected = false
    this.guarded('key', () => {
      injected = injector.key(code, true)
    })
    if (injected) state.held.keyDown(code, this.now())
    else this.dropped['unknown-key']++
  }

  /** Releases modifiers this session holds although the viewer reports them up. `except` = the key going down now. */
  private releaseStaleModifiers(injector: InputInjector, state: SessionState, mods: number, except?: string): void {
    const kept = except !== undefined && state.held.isKeyHeld(except)
    for (const code of state.held.staleModifiers(mods)) {
      if (code === except) {
        if (kept) state.held.keyDown(code, this.now()) // it is being pressed again: keep it
        continue
      }
      this.guarded('key', () => void injector.key(code, false))
    }
  }

  /** Brings CapsLock (and NumLock, unless the viewer is a Mac, which has none) in line with the viewer. */
  private syncLocks(injector: InputInjector, sessionId: string, mods: number): void {
    const backend = injector.backend
    if (!backend.lockState || !backend.setLockState) return
    this.guarded('locks', () => {
      const host = backend.lockState?.()
      if (!host) return
      const viewer = lockBits(mods)
      const wanted: { capsLock?: boolean; numLock?: boolean } = {}
      if (host.capsLock !== viewer.capsLock) wanted.capsLock = viewer.capsLock
      if (this.deps.peerPlatform?.(sessionId) !== 'darwin' && host.numLock !== viewer.numLock) wanted.numLock = viewer.numLock
      if (wanted.capsLock !== undefined || wanted.numLock !== undefined) backend.setLockState?.(wanted)
    })
  }

  private text(injector: InputInjector, state: SessionState, text: string): void {
    if (shouldDropKeyboard(this.deps.anyWindowFocused())) {
      this.dropped['own-focus']++
      return
    }
    // The backend releases every key it holds before typing (held modifiers would turn text into shortcuts).
    state.held.takeKeys()
    injector.typeText(text).catch((error: unknown) => this.deps.onError?.(error, 'text'))
  }

  /**
   * Heartbeat of the viewer (optional second line of defence in main; the host engine also sends
   * `{t:'r'}` when its own heartbeat check fails). The first call arms a watchdog that releases
   * everything the session holds after HEARTBEAT_TIMEOUT_MS of silence.
   */
  heartbeat(sessionId: string): void {
    const state = this.state(sessionId)
    state.watchdog ??= new HeartbeatWatchdog(() => this.releaseAll(sessionId), HEARTBEAT_TIMEOUT_MS, this.deps.timers)
    state.watchdog.beat()
  }

  /** Releases non-modifier keys held longer than INPUT_MAX_HOLD_MS without a repeat. Call periodically. */
  sweep(maxHoldMs: number = INPUT_MAX_HOLD_MS): void {
    const injector = this.deps.injector()
    const now = this.now()
    for (const state of this.sessions.values()) {
      for (const code of state.held.expiredKeys(now, maxHoldMs)) {
        if (injector) this.guarded('sweep', () => void injector.key(code, false))
      }
    }
  }

  /** Releases every key and button the session holds. Idempotent; safe for unknown sessions. */
  releaseAll(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    const { keys, buttons } = state.held.releaseAll()
    state.wheel.reset()
    if (keys.length === 0 && buttons.length === 0) return
    const injector = this.deps.injector()
    if (!injector) return
    for (const button of buttons) this.guarded('release', () => void injector.button(button, false))
    for (const code of keys) this.guarded('release', () => void injector.key(code, false))
  }

  /** The session is over: release and forget its state. */
  endSession(sessionId: string): void {
    this.releaseAll(sessionId)
    this.sessions.get(sessionId)?.watchdog?.stop()
    this.sessions.delete(sessionId)
  }

  /** Releases everything of every session (app exit). */
  releaseEverything(): void {
    for (const sessionId of [...this.sessions.keys()]) this.endSession(sessionId)
  }
}
