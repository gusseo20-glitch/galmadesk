/**
 * Pointer pipeline of the viewer, DOM-free: the stage feeds it pointer and wheel events plus the
 * current geometry, and it emits `InputMessage`s.
 *
 *  - moves are coalesced to one message per animation frame; a button or wheel message is always
 *    preceded by the pending move, and every button message carries its own position;
 *  - a press on the letterbox bars is not forwarded (nor is its release);
 *  - while a forwarded button is held (the stage captures the pointer) moves outside the picture
 *    are forwarded clamped to the edge, so drags can end outside;
 *  - extra buttons pressed during a drag arrive as `pointermove` with a changed `buttons` mask.
 */
import type { VideoSize, ViewBox } from '@shared/geometry'
import type { FitMode, InputMessage } from '@shared/protocol'
import { BUTTONS_MASK, addWheel, diffButtons, mapPointer, wheelPixels, type MappedPoint } from './mapping'

export interface StageGeometry {
  fit: FitMode
  /** `getBoundingClientRect()` of the `<video>` element. */
  box: ViewBox
  /** `videoWidth` / `videoHeight`. */
  video: VideoSize
  /** Id of the display being shown (`RemoteHost.currentDisplay`). */
  displayId: string
}

export interface PointerLike {
  clientX: number
  clientY: number
  buttons: number
}

export interface WheelLike extends PointerLike {
  deltaX: number
  deltaY: number
  deltaMode: number
}

export interface PointerControllerOptions {
  send: (message: InputMessage) => void
  /** null while there is nothing to point at (no video yet). */
  geometry: () => StageGeometry | null
  requestFrame?: (callback: () => void) => unknown
  cancelFrame?: (handle: unknown) => void
}

export class PointerController {
  readonly #options: PointerControllerOptions
  readonly #requestFrame: (callback: () => void) => unknown
  readonly #cancelFrame: (handle: unknown) => void
  /** Buttons held on the host (bit mask in `MouseEvent.buttons` numbering). */
  #held = 0
  /** Buttons pressed locally on the bars: neither their press nor their release is forwarded. */
  #ignored = 0
  #pendingMove: { d: string; x: number; y: number } | null = null
  #pendingWheel: { d: string; x: number; y: number; dx: number; dy: number } | null = null
  #frame: unknown = null

  constructor(options: PointerControllerOptions) {
    this.#options = options
    this.#requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback))
    this.#cancelFrame = options.cancelFrame ?? ((handle) => cancelAnimationFrame(handle as number))
  }

  /** True while a forwarded button is down: the stage keeps the pointer captured. */
  get dragging(): boolean {
    return this.#held !== 0
  }

  /** `pointermove`, `pointerdown` and `pointerup` all go through here. Returns `dragging`. */
  pointer(ev: PointerLike): boolean {
    const geometry = this.#options.geometry()
    if (!geometry) return this.dragging
    const point = mapPointer(geometry.fit, ev.clientX, ev.clientY, geometry.box, geometry.video)
    const buttons = ev.buttons & BUTTONS_MASK

    this.#ignored &= buttons // released
    if (!point.inside && this.#held === 0) {
      // on the bars with nothing held: new presses are ignored, moves are not forwarded
      this.#ignored |= buttons
      this.#pendingMove = null
      return false
    }
    const next = buttons & ~this.#ignored
    if (next === this.#held) {
      this.#pendingMove = { d: geometry.displayId, x: point.x, y: point.y }
      this.#schedule()
      return this.dragging
    }
    this.#pendingMove = null
    this.flush()
    for (const change of diffButtons(this.#held, next)) {
      this.#options.send({ t: 'b', d: geometry.displayId, x: point.x, y: point.y, b: change.b, down: change.down })
    }
    this.#held = next
    return this.dragging
  }

  wheel(ev: WheelLike, pagePx: number): void {
    const geometry = this.#options.geometry()
    if (!geometry) return
    const point: MappedPoint = mapPointer(geometry.fit, ev.clientX, ev.clientY, geometry.box, geometry.video)
    if (!point.inside && this.#held === 0) return
    const dx = wheelPixels(ev.deltaX, ev.deltaMode, pagePx)
    const dy = wheelPixels(ev.deltaY, ev.deltaMode, pagePx)
    if (dx === 0 && dy === 0) return
    const pending = this.#pendingWheel
    this.#pendingWheel = { d: geometry.displayId, x: point.x, y: point.y, dx: addWheel(pending?.dx ?? 0, dx), dy: addWheel(pending?.dy ?? 0, dy) }
    this.#schedule()
  }

  /** Sends what is pending now (pending move first). */
  flush(): void {
    if (this.#frame !== null) {
      this.#cancelFrame(this.#frame)
      this.#frame = null
    }
    const move = this.#pendingMove
    const wheel = this.#pendingWheel
    this.#pendingMove = null
    this.#pendingWheel = null
    if (move) this.#options.send({ t: 'm', ...move })
    if (wheel) this.#options.send({ t: 'w', ...wheel })
  }

  /**
   * Forgets held buttons and pending events without sending (pointer capture lost, blur, display
   * switch, channel closed). The caller sends release-all when the channel is still there.
   */
  cancel(): void {
    if (this.#frame !== null) {
      this.#cancelFrame(this.#frame)
      this.#frame = null
    }
    this.#held = 0
    this.#ignored = 0
    this.#pendingMove = null
    this.#pendingWheel = null
  }

  #schedule(): void {
    if (this.#frame !== null) return
    this.#frame = this.#requestFrame(() => {
      this.#frame = null
      this.flush()
    })
  }
}
