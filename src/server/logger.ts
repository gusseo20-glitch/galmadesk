// Structured logging for the standalone server: one JSON object per line.
//
// Rules (docs/PROTOCOL.md 1.7): never message contents, keys, signatures, nonces or credentials --
// only event names, device ids, addresses, message types, sizes and counters. The server passes
// nothing else to its `log` callback; this module adds the timestamp and bounds the volume, so a
// client that provokes the same event in a loop cannot fill the disk.
import { performance } from 'node:perf_hooks';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogThreshold = LogLevel | 'silent';
export const LOG_THRESHOLDS: readonly LogThreshold[] = ['debug', 'info', 'warn', 'error', 'silent'];

const RANK: Record<LogThreshold, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

export interface JsonLoggerOptions {
  level: LogThreshold;
  /** Receives one line without the trailing newline. */
  write: (line: string) => void;
  /** Wall clock for the `time` field (ISO 8601). */
  wallClock?: () => number;
  /** Monotonic clock in milliseconds for the per-event budget. */
  monotonic?: () => number;
  /** Lines of one event name allowed in a burst, and per second afterwards (0 = unlimited). */
  burst?: number;
  perSec?: number;
}

export type LogFn = (level: LogLevel, msg: string, extra?: Record<string, unknown>) => void;

interface Budget { tokens: number; last: number; suppressed: number }

/** Fields a caller could set by accident and that must never reach a log line. */
const FORBIDDEN_FIELDS = new Set(['msg', 'payload', 'sig', 'pub', 'fromPub', 'credential', 'secret', 'serverNonce', 'sdp', 'data']);

export function createJsonLogger(options: JsonLoggerOptions): LogFn {
  const threshold = RANK[options.level];
  const wallClock = options.wallClock ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  const burst = options.burst ?? 20;
  const perSec = options.perSec ?? 2;
  const budgets = new Map<string, Budget>();

  return (level, msg, extra) => {
    if (RANK[level] < threshold) return;
    let suppressed = 0;
    if (burst > 0 && level !== 'error') {
      const now = monotonic();
      let budget = budgets.get(msg);
      if (!budget) {
        if (budgets.size >= 256) budgets.clear(); // event names are a small fixed set; this is only a guard
        budgets.set(msg, (budget = { tokens: burst, last: now, suppressed: 0 }));
      }
      budget.tokens = Math.min(burst, budget.tokens + ((now - budget.last) / 1000) * perSec);
      budget.last = now;
      if (budget.tokens < 1) {
        budget.suppressed++;
        return;
      }
      budget.tokens -= 1;
      suppressed = budget.suppressed;
      budget.suppressed = 0;
    }
    const entry: Record<string, unknown> = { time: new Date(wallClock()).toISOString(), level, msg };
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        if (value === undefined || FORBIDDEN_FIELDS.has(key) || key === 'time' || key === 'level') continue;
        entry[key] = value;
      }
    }
    if (suppressed > 0) entry.suppressed = suppressed;
    options.write(JSON.stringify(entry));
  };
}
