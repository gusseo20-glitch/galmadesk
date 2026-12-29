/**
 * Heartbeat watchdog: fires once when no heartbeat arrived for `timeoutMs` (default
 * HEARTBEAT_TIMEOUT_MS, 5 s). The input service uses it to release every held key and button when the
 * viewer stopped talking. Armed by the first `beat()`; `stop()` disarms. Timers are injected.
 */
import { HEARTBEAT_TIMEOUT_MS } from '@shared/constants'

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: TimerApi = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

export class HeartbeatWatchdog {
  private handle: unknown = null
  private expired = false
  private readonly onTimeout: () => void
  private readonly timeoutMs: number
  private readonly timers: TimerApi

  constructor(onTimeout: () => void, timeoutMs: number = HEARTBEAT_TIMEOUT_MS, timers: TimerApi = realTimers) {
    this.onTimeout = onTimeout
    this.timeoutMs = timeoutMs
    this.timers = timers
  }

  /** True between a timeout and the next beat. */
  get timedOut(): boolean {
    return this.expired
  }

  get armed(): boolean {
    return this.handle !== null
  }

  /** A heartbeat arrived: (re)start the countdown. */
  beat(): void {
    this.expired = false
    if (this.handle !== null) this.timers.clearTimeout(this.handle)
    this.handle = this.timers.setTimeout(() => {
      this.handle = null
      this.expired = true
      this.onTimeout()
    }, this.timeoutMs)
  }

  stop(): void {
    if (this.handle !== null) this.timers.clearTimeout(this.handle)
    this.handle = null
    this.expired = false
  }
}
