/**
 * JSON-lines logger (ARCHITECTURE.md 6.2). One file per start in `<userData>/logs/`, the newest
 * LOG_FILES_KEPT are kept. Also written to stderr when not packaged or under GALMADESK_E2E.
 * Callers never pass secrets, message contents, clipboard or chat text, file names or key material.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import type { Logger } from '../types'

const LOG_FILES_KEPT = 5

export interface LoggerOptions {
  /** null: no file (unit tests). */
  dir: string | null
  stderr: boolean
  now?: () => Date
}

type Level = 'debug' | 'info' | 'warn' | 'error'

export function createLogger(options: LoggerOptions): Logger {
  const now = options.now ?? ((): Date => new Date())
  let file: string | null = null
  if (options.dir !== null) {
    try {
      mkdirSync(options.dir, { recursive: true })
      const old = readdirSync(options.dir)
        .filter((name) => /^galmadesk-.*\.log$/.test(name))
        .sort()
      for (const name of old.slice(0, Math.max(0, old.length - (LOG_FILES_KEPT - 1)))) rmSync(path.join(options.dir, name), { force: true })
      file = path.join(options.dir, `galmadesk-${now().toISOString().replace(/[:.]/g, '-')}.log`)
    } catch {
      file = null
    }
  }

  const write = (level: Level, scope: string, message: string, meta?: Record<string, unknown>): void => {
    let line: string
    try {
      line = JSON.stringify({ ts: now().toISOString(), level, scope, msg: message, ...meta })
    } catch {
      line = JSON.stringify({ ts: now().toISOString(), level, scope, msg: message })
    }
    if (file !== null) {
      try {
        appendFileSync(file, `${line}\n`)
      } catch {
        file = null
      }
    }
    if (options.stderr) process.stderr.write(`[galmadesk] ${line}\n`)
  }

  const make = (scope: string): Logger => ({
    debug: (message, meta) => write('debug', scope, message, meta),
    info: (message, meta) => write('info', scope, message, meta),
    warn: (message, meta) => write('warn', scope, message, meta),
    error: (message, meta) => write('error', scope, message, meta),
    child: (child) => make(scope === '' ? child : `${scope}.${child}`)
  })
  return make('')
}
