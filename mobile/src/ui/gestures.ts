/**
 * Touch gestures of the remote screen, as a pure state machine: it is fed touch points and time,
 * and calls back with what to do. No DOM here (the stage component feeds it and applies results).
 *
 * Direct mode (the finger is the pointer):
 *   tap                         left click at that point
 *   second tap nearby, soon     another click at the SAME point as the first (a double click)
 *   long press, release         right click at that point
 *   long press, then drag       left button held from the press point: drag and drop, selection
 *   one-finger drag             moves the view when zoomed in; otherwise moves the remote pointer
 *
 * Trackpad mode (the screen is a touchpad; a drawn pointer shows where clicks go):
 *   drag                        moves the pointer
 *   tap                         left click at the pointer
 *   long press, release         right click at the pointer
 *   long press, then drag       left button held while the pointer moves
 *
 * Both modes:
 *   two-finger drag             scroll (content follows the fingers)
 *   pinch                       zoom the view (the view also follows the fingers)
 *   two-finger tap              right click
 */

export interface TouchPoint {
  id: number
  x: number
  y: number
}

export type GestureMode = 'direct' | 'trackpad'

export interface Point {
  x: number
  y: number
}

/** Where an action applies: a point on the phone's screen, or the trackpad pointer. */
export type Target = Point | 'cursor'

export interface GestureSink {
  /** Press and release of one button. */
  click(button: 0 | 2, at: Target): void
  /** Pointer position without buttons (or during a drag). */
  move(at: Target): void
  button(down: boolean, at: Target): void
  /** Wheel: positive dy = the content moves up (the page scrolls down), as `WheelEvent.deltaY`. */
  wheel(at: Target, dx: number, dy: number): void
  /** Multiply the zoom by `factor`, keeping the screen point `center` fixed. */
  zoom(factor: number, center: Point): void
  /** Move the zoomed view by this many pixels. */
  pan(dx: number, dy: number): void
  /** Trackpad: move the pointer by this many screen pixels. */
  cursorBy(dx: number, dy: number): void
  /** A long press was recognised (vibrate). */
  longPress(): void
}

export interface GestureOptions {
  mode(): GestureMode
  /** The view is zoomed in (a one-finger drag pans it in direct mode). */
  zoomed(): boolean
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export const TAP_SLOP_PX = 10
export const LONG_PRESS_MS = 500
export const DOUBLE_TAP_MS = 350
export const DOUBLE_TAP_SLOP_PX = 32
/** Two fingers: how far apart the distance must drift (as a ratio) to become a pinch. */
export const PINCH_RATIO = 0.12
export const TRACKPAD_SPEED = 1.6
/** Wheel pixels per pixel of finger travel. */
export const SCROLL_SPEED = 2.5
const TWO_FINGER_TAP_MS = 300

type State =
  | { kind: 'idle' }
  /** One finger down, not yet moved. */
  | { kind: 'press'; id: number; start: Point; last: Point; at: number; held: boolean; timer: unknown }
  /** One finger moving without a button. */
  | { kind: 'move'; id: number; last: Point }
  /** One finger moving with the left button held. */
  | { kind: 'drag'; id: number; last: Point }
  | { kind: 'two'; a: number; b: number; center: Point; distance: number; startCenter: Point; startDistance: number; at: number; mode: 'undecided' | 'scroll' | 'pinch' }
  /** Fingers are still down after a gesture that is over: ignore them until all are lifted. */
  | { kind: 'spent' }

const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y)
const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

export class Gestures {
  readonly #sink: GestureSink
  readonly #options: GestureOptions
  #state: State = { kind: 'idle' }
  #lastTap: { at: number; point: Point } | null = null

  constructor(sink: GestureSink, options: GestureOptions) {
    this.#sink = sink
    this.#options = options
  }

  get active(): boolean {
    return this.#state.kind !== 'idle'
  }

  #target(point: Point): Target {
    return this.#options.mode() === 'trackpad' ? 'cursor' : point
  }

  #clearPress(): void {
    if (this.#state.kind === 'press') this.#options.clearTimeout(this.#state.timer)
  }

  /** `touches` = every finger on the surface after the event. */
  start(touches: readonly TouchPoint[], now: number): void {
    const state = this.#state
    if (touches.length === 1 && state.kind === 'idle') {
      const touch = touches[0]!
      const start = { x: touch.x, y: touch.y }
      const timer = this.#options.setTimeout(() => {
        const current = this.#state
        if (current.kind !== 'press' || current.id !== touch.id) return
        current.held = true
        this.#sink.longPress()
      }, LONG_PRESS_MS)
      this.#state = { kind: 'press', id: touch.id, start, last: start, at: now, held: false, timer }
      return
    }
    if (touches.length === 2 && (state.kind === 'press' || state.kind === 'move' || state.kind === 'idle')) {
      // A second finger before anything was sent: a two-finger gesture, never a click.
      if (state.kind === 'press' && state.held) {
        this.#clearPress()
        this.#state = { kind: 'spent' }
        return
      }
      this.#clearPress()
      const [a, b] = [touches[0]!, touches[1]!]
      const center = middle(a, b)
      const apart = distance(a, b)
      this.#state = { kind: 'two', a: a.id, b: b.id, center, distance: apart, startCenter: center, startDistance: apart, at: now, mode: 'undecided' }
      return
    }
    // A finger added during a drag, or a third finger: finish cleanly and wait for all to lift.
    this.cancel()
    if (touches.length > 0) this.#state = { kind: 'spent' }
  }

  move(touches: readonly TouchPoint[]): void {
    const state = this.#state
    switch (state.kind) {
      case 'press': {
        const touch = touches.find((candidate) => candidate.id === state.id)
        if (!touch) return
        const point = { x: touch.x, y: touch.y }
        if (distance(point, state.start) <= TAP_SLOP_PX) return
        this.#options.clearTimeout(state.timer)
        if (state.held) {
          // long press, then drag: the left button goes down where the press was
          const from = this.#target(state.start)
          this.#sink.move(from)
          this.#sink.button(true, from)
          this.#state = { kind: 'drag', id: state.id, last: state.start }
        } else {
          this.#state = { kind: 'move', id: state.id, last: state.start }
        }
        this.move(touches)
        return
      }
      case 'move':
      case 'drag': {
        const touch = touches.find((candidate) => candidate.id === state.id)
        if (!touch) return
        const point = { x: touch.x, y: touch.y }
        const dx = point.x - state.last.x
        const dy = point.y - state.last.y
        state.last = point
        if (this.#options.mode() === 'trackpad') {
          this.#sink.cursorBy(dx * TRACKPAD_SPEED, dy * TRACKPAD_SPEED)
          this.#sink.move('cursor')
        } else if (state.kind === 'move' && this.#options.zoomed()) {
          this.#sink.pan(dx, dy)
        } else {
          this.#sink.move(point)
        }
        return
      }
      case 'two': {
        const a = touches.find((candidate) => candidate.id === state.a)
        const b = touches.find((candidate) => candidate.id === state.b)
        if (!a || !b) return
        const center = middle(a, b)
        const apart = distance(a, b)
        if (state.mode === 'undecided') {
          const ratio = state.startDistance > 0 ? apart / state.startDistance : 1
          if (Math.abs(ratio - 1) > PINCH_RATIO) state.mode = 'pinch'
          else if (distance(center, state.startCenter) > TAP_SLOP_PX) state.mode = 'scroll'
          else return
          // start from here, so that the view does not jump by the travel spent on deciding
          state.center = center
          state.distance = apart
          return
        }
        const dx = center.x - state.center.x
        const dy = center.y - state.center.y
        if (state.mode === 'pinch') {
          if (state.distance > 0 && apart > 0) this.#sink.zoom(apart / state.distance, center)
          this.#sink.pan(dx, dy)
        } else if (dx !== 0 || dy !== 0) {
          this.#sink.wheel(this.#target(state.startCenter), -dx * SCROLL_SPEED, -dy * SCROLL_SPEED)
        }
        state.center = center
        state.distance = apart
        return
      }
      default:
        return
    }
  }

  /** `touches` = the fingers still on the surface. */
  end(touches: readonly TouchPoint[], now: number): void {
    const state = this.#state
    switch (state.kind) {
      case 'press': {
        if (touches.some((touch) => touch.id === state.id)) return
        this.#options.clearTimeout(state.timer)
        this.#state = { kind: 'idle' }
        if (state.held) {
          this.#lastTap = null
          this.#sink.click(2, this.#target(state.start))
          return
        }
        // a second tap lands exactly where the first did: hosts only count a double click at one spot
        const previous = this.#lastTap
        const double = previous !== null && now - previous.at <= DOUBLE_TAP_MS && distance(previous.point, state.start) <= DOUBLE_TAP_SLOP_PX
        const point = double ? previous.point : state.start
        this.#lastTap = double ? null : { at: now, point }
        this.#sink.click(0, this.#target(point))
        return
      }
      case 'drag':
        if (touches.some((touch) => touch.id === state.id)) return
        this.#sink.button(false, this.#target(state.last))
        this.#state = touches.length > 0 ? { kind: 'spent' } : { kind: 'idle' }
        return
      case 'move':
        if (touches.some((touch) => touch.id === state.id)) return
        this.#state = touches.length > 0 ? { kind: 'spent' } : { kind: 'idle' }
        return
      case 'two': {
        const tap = state.mode === 'undecided' && now - state.at <= TWO_FINGER_TAP_MS
        this.#state = touches.length > 0 ? { kind: 'spent' } : { kind: 'idle' }
        this.#lastTap = null
        if (tap) this.#sink.click(2, this.#target(state.startCenter))
        return
      }
      case 'spent':
        if (touches.length === 0) this.#state = { kind: 'idle' }
        return
      case 'idle':
        return
    }
  }

  /** The system took the touches away (or the session can no longer be controlled): release what is held. */
  cancel(): void {
    const state = this.#state
    this.#clearPress()
    if (state.kind === 'drag') this.#sink.button(false, this.#target(state.last))
    this.#state = { kind: 'idle' }
    this.#lastTap = null
  }
}

// ───────────────────────────── zoom and pan of the view ─────────────────────────────

export interface ViewTransform {
  scale: number
  /** Translation of the (scaled) picture inside the stage, in px; always <= 0. */
  x: number
  y: number
}

export const IDENTITY_VIEW: ViewTransform = { scale: 1, x: 0, y: 0 }
export const MAX_ZOOM = 6

/** Keeps the scaled picture covering the stage: no empty band can be dragged in. */
export function clampView(view: ViewTransform, stage: { width: number; height: number }): ViewTransform {
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale))
  const minX = stage.width - stage.width * scale
  const minY = stage.height - stage.height * scale
  return { scale, x: Math.min(0, Math.max(minX, view.x)), y: Math.min(0, Math.max(minY, view.y)) }
}

/** Zooms by `factor` keeping the stage point `center` (relative to the stage's corner) under the fingers. */
export function zoomView(view: ViewTransform, factor: number, center: Point, stage: { width: number; height: number }): ViewTransform {
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale * factor))
  const applied = scale / view.scale
  return clampView({ scale, x: center.x - (center.x - view.x) * applied, y: center.y - (center.y - view.y) * applied }, stage)
}

export function panView(view: ViewTransform, dx: number, dy: number, stage: { width: number; height: number }): ViewTransform {
  return clampView({ scale: view.scale, x: view.x + dx, y: view.y + dy }, stage)
}
