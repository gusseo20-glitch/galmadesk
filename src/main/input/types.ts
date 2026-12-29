/**
 * Input injection contracts of the host side (main process).
 *
 * One `InputInjector` is shared by the whole app; every argument that reaches it comes from the network,
 * so the facade validates before a backend is called. Backends are small, synchronous classes behind
 * `InjectorBackend`; only `typeText` is asynchronous (X11 needs settle times between keymap changes).
 *
 * Coordinates are OS screen coordinates of the backend's platform:
 *   - Linux/X11: root-window pixels,
 *   - Windows:   physical pixels of the virtual desktop (what `screen.dipToScreenPoint` returns),
 *   - macOS:     global display points (= Electron DIP).
 * Wheel deltas are WHEEL_DELTA units (120 = one notch); +dy scrolls down, +dx scrolls right.
 */
import type { NativeKey } from '@shared/keymap'

export type MouseButtonName = 'left' | 'middle' | 'right' | 'back' | 'forward'
export const MOUSE_BUTTON_NAMES: readonly MouseButtonName[] = ['left', 'middle', 'right', 'back', 'forward']

/** One wheel notch, Windows convention. */
export const WHEEL_DELTA = 120

export interface TypeTextResult {
  /** Characters (code points, or UTF-16 units / graphemes depending on the backend) that were injected. */
  typed: number
  /** Characters that cannot be typed at all (control characters, lone surrogates). */
  skipped: number
}

export interface LockState {
  capsLock: boolean
  numLock: boolean
}

export type Keymap = Readonly<Record<string, NativeKey>>

export interface InjectorBackend {
  readonly name: string
  moveTo(x: number, y: number): void
  /** Returns false when this backend has no such button (robotjs: back/forward). */
  button(button: MouseButtonName, down: boolean): boolean | void
  scroll(dx: number, dy: number): void
  /** Returns false (and injects nothing) when the code has no native key on this OS. */
  key(code: string, down: boolean): boolean
  typeText(text: string): Promise<TypeTextResult>
  /** Release every key and button this backend pressed; never touches what the local user holds. */
  releaseAll(): void
  close(): void
  lockState?(): LockState
  setLockState?(state: Partial<LockState>): void
  /** Call after the display layout changed (backends that cache screen metrics). */
  displaysChanged?(): void
}

export type InputBackendChoice = 'auto' | 'koffi' | 'robotjs'

export interface InputInjector {
  /** 'koffi-x11' | 'koffi-win32' | 'koffi-darwin' | 'robotjs' */
  readonly backendName: string
  readonly backend: InjectorBackend
  /** Throws TypeError on non-finite numbers. */
  moveTo(x: number, y: number): void
  /** Throws RangeError on an unknown button name; false when the backend cannot press that button. */
  button(button: MouseButtonName, down: boolean): boolean
  /** Clamped to 40 notches per call. Throws TypeError on non-finite numbers. */
  scroll(dx: number, dy: number): void
  /** `code` = DOM KeyboardEvent.code. False when the code is unknown or has no native key here. */
  key(code: string, down: boolean): boolean
  /** Unicode text independent of the host layout; concurrent calls are typed in call order. */
  typeText(text: string): Promise<TypeTextResult>
  releaseAll(): void
  displaysChanged(): void
  close(): void
}
