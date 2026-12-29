/** Pure time arithmetic for countdowns, retry hints and the session timer. */

/** Whole seconds left until `deadline` (rounded up, never negative). */
export function remainingSeconds(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000))
}

/** Fraction of the interval [start, end] that is still ahead of `now`, clamped to 0..1. */
export function remainingFraction(start: number, end: number, now: number): number {
  const total = end - start
  if (!(total > 0)) return 0
  return Math.min(1, Math.max(0, (end - now) / total))
}

/** "0:07", "12:04", "1:02:03". Negative durations show as zero. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const ss = String(seconds).padStart(2, '0')
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`
  return `${minutes}:${ss}`
}

/**
 * A countdown must not be read out every second: screen readers hear it when it starts
 * (`previous` is null) and once more when ten seconds remain.
 */
export function shouldAnnounceCountdown(previous: number | null, current: number): boolean {
  if (previous === null) return true
  return previous > 10 && current <= 10 && current > 0
}

/** True once `now` reached `armedAt` (the accept button ignores input before that). */
export function isArmed(armedAt: number, now: number): boolean {
  return now >= armedAt
}
