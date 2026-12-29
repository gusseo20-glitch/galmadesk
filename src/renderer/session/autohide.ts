/**
 * Visibility rule of the floating toolbar: it stays while something holds it (pointer over it,
 * an open menu, keyboard focus inside, the pin) and hides `delayMs` after the last reason to
 * show it went away.
 */
export interface AutoHideOptions {
  delayMs?: number
  onChange: (visible: boolean) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export const TOOLBAR_HIDE_DELAY_MS = 2500

export class AutoHide {
  readonly #delayMs: number
  readonly #onChange: (visible: boolean) => void
  readonly #setTimer: (fn: () => void, ms: number) => unknown
  readonly #clearTimer: (handle: unknown) => void
  readonly #holds = new Set<string>()
  #visible = false
  #timer: unknown = null

  constructor(options: AutoHideOptions) {
    this.#delayMs = options.delayMs ?? TOOLBAR_HIDE_DELAY_MS
    this.#onChange = options.onChange
    this.#setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get visible(): boolean {
    return this.#visible
  }

  /** Show now and restart the countdown. */
  poke(): void {
    this.#set(true)
    this.#arm()
  }

  /** Keep visible until `release(reason)`. */
  hold(reason: string): void {
    this.#holds.add(reason)
    this.#set(true)
    this.#arm()
  }

  release(reason: string): void {
    if (!this.#holds.delete(reason)) return
    this.#arm()
  }

  /** Hide at once unless something holds it. */
  hide(): void {
    if (this.#holds.size > 0) return
    this.#cancel()
    this.#set(false)
  }

  dispose(): void {
    this.#cancel()
    this.#holds.clear()
  }

  #arm(): void {
    this.#cancel()
    if (this.#holds.size > 0 || !this.#visible) return
    this.#timer = this.#setTimer(() => {
      this.#timer = null
      if (this.#holds.size === 0) this.#set(false)
    }, this.#delayMs)
  }

  #cancel(): void {
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer)
      this.#timer = null
    }
  }

  #set(visible: boolean): void {
    if (this.#visible === visible) return
    this.#visible = visible
    this.#onChange(visible)
  }
}
