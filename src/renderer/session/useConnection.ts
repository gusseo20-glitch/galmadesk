import { useEffect, useReducer } from 'react'
import type { ViewerConnection } from '../rtc/types'

const EVENTS = ['state', 'stream', 'remote', 'permissions', 'chat', 'transfers', 'stats'] as const

/**
 * Re-renders the caller whenever the connection announces a change. The connection object is
 * the source of truth: components read its properties during render.
 */
export function useConnection(connection: ViewerConnection | null): void {
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!connection) return
    const offs = EVENTS.map((event) => connection.on(event, () => bump()))
    bump()
    return () => {
      for (const off of offs) off()
    }
  }, [connection])
}

/** Ticks every `ms` while `active`, for countdowns and the elapsed-time display. */
export function useNow(active: boolean, ms: number = 1000): number {
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(bump, ms)
    return () => clearInterval(timer)
  }, [active, ms])
  return Date.now()
}
