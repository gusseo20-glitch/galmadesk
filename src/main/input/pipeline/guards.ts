/**
 * Guards of remote input, as pure predicates.
 *
 * Remote input can never operate GalmaDesk itself: a pointer event whose target lies inside a visible
 * GalmaDesk window is dropped, and key / text events are dropped while a GalmaDesk window has the
 * keyboard focus. There are no exceptions; accepting a request, changing permissions or security
 * settings therefore always needs local input.
 */
import type { Point, Rect } from './coords'

/** Rectangles are inflated by this many DIP on every side: rounding and window borders must not open a gap. */
export const WINDOW_GUARD_MARGIN_DIP = 2

export function pointInRect(point: Point, rect: Rect, margin = 0): boolean {
  return (
    point.x >= rect.x - margin &&
    point.x < rect.x + rect.width + margin &&
    point.y >= rect.y - margin &&
    point.y < rect.y + rect.height + margin
  )
}

/** True when `dipPoint` (DIP screen coordinates) is inside any of the given window rectangles. */
export function pointInsideAnyWindow(dipPoint: Point, windows: readonly Rect[], margin = WINDOW_GUARD_MARGIN_DIP): boolean {
  for (const rect of windows) {
    if (rect.width <= 0 || rect.height <= 0) continue
    if (pointInRect(dipPoint, rect, margin)) return true
  }
  return false
}

/** Pointer events (move, button down, wheel) are dropped when this returns true. */
export function shouldDropPointer(dipPoint: Point, visibleWindows: readonly Rect[]): boolean {
  if (!Number.isFinite(dipPoint.x) || !Number.isFinite(dipPoint.y)) return true
  return pointInsideAnyWindow(dipPoint, visibleWindows)
}

/** Key presses and text are dropped when this returns true. */
export function shouldDropKeyboard(anyOwnWindowFocused: boolean): boolean {
  return anyOwnWindowFocused
}
