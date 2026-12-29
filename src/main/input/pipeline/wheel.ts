/**
 * Wheel accumulation: CSS pixels from the viewer -> whole notches for the injector.
 *
 * The viewer forwards `WheelEvent.deltaX/deltaY` in pixels (a mouse wheel click is about 100 px, a
 * trackpad sends many small deltas). The host scrolls in whole notches because that is the only unit
 * every application understands. Rules:
 *   - WHEEL_NOTCH_PX pixels make one notch;
 *   - every gesture yields at least one notch, immediately (otherwise small trackpad gestures would
 *     do nothing); the pixels of that first notch are "borrowed" and paid back by the following events;
 *   - a new gesture starts after WHEEL_GESTURE_GAP_MS without wheel messages, or when the direction changes;
 *   - a direction change drops the remainder.
 * Axes are independent.
 */
import { WHEEL_GESTURE_GAP_MS, WHEEL_NOTCH_PX } from '@shared/constants'

/** Notches emitted per message and axis are capped (the injector clamps too). */
export const WHEEL_MAX_NOTCHES_PER_EVENT = 20

interface Axis {
  /** Pixels not yet converted; negative while a borrowed first notch is being paid back. */
  remainder: number
  direction: number
  lastAt: number
}

function feedAxis(axis: Axis, delta: number, now: number): number {
  if (!Number.isFinite(delta) || delta === 0) return 0
  const direction = Math.sign(delta)
  const newGesture = axis.direction !== direction || now - axis.lastAt > WHEEL_GESTURE_GAP_MS || now < axis.lastAt
  axis.lastAt = now
  if (newGesture) {
    axis.direction = direction
    const magnitude = Math.abs(delta)
    const notches = Math.max(1, Math.trunc(magnitude / WHEEL_NOTCH_PX))
    axis.remainder = magnitude - notches * WHEEL_NOTCH_PX // negative when the first notch was borrowed
    return direction * Math.min(notches, WHEEL_MAX_NOTCHES_PER_EVENT)
  }
  axis.remainder += Math.abs(delta)
  const notches = Math.trunc(axis.remainder / WHEEL_NOTCH_PX)
  if (notches <= 0) return 0
  axis.remainder -= notches * WHEEL_NOTCH_PX
  return direction * Math.min(notches, WHEEL_MAX_NOTCHES_PER_EVENT)
}

export class WheelAccumulator {
  private readonly x: Axis = { remainder: 0, direction: 0, lastAt: -Infinity }
  private readonly y: Axis = { remainder: 0, direction: 0, lastAt: -Infinity }

  /** Returns whole notches per axis (+x = right, +y = down) for a wheel message received at `now` (ms). */
  feed(dxPx: number, dyPx: number, now: number): { notchesX: number; notchesY: number } {
    const notchesX = feedAxis(this.x, dxPx, now)
    const notchesY = feedAxis(this.y, dyPx, now)
    return { notchesX: notchesX === 0 ? 0 : notchesX, notchesY: notchesY === 0 ? 0 : notchesY }
  }

  reset(): void {
    for (const axis of [this.x, this.y]) {
      axis.remainder = 0
      axis.direction = 0
      axis.lastAt = -Infinity
    }
  }
}
