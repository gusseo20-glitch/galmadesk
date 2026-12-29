import { useEffect, useState } from 'react'

/**
 * Current time, re-rendering every `intervalMs` while `active`. Countdown and timer components
 * derive their text from it with the pure helpers of lib/countdown.ts.
 */
export function useNow(intervalMs = 1000, active = true): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs, active])
  return now
}
