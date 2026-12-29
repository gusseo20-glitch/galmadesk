/**
 * Device-id helpers for the id field: grouping while typing with a stable caret, validation before
 * a connection attempt, and the spoken form for screen readers.
 */
import { DEVICE_ID_DIGITS } from '@shared/constants'
import { formatDeviceId, groupDeviceIdInput, isDeviceId, parseDeviceId, type DeviceId } from '@shared/protocol'

export { formatDeviceId, parseDeviceId, type DeviceId }

export interface IdInputState {
  /** Text to show: at most nine digits grouped 3-3-3. */
  value: string
  /** Caret index inside `value`. */
  caret: number
}

function digitsBefore(text: string, index: number): number {
  let count = 0
  const end = Math.min(index, text.length)
  for (let i = 0; i < end; i++) {
    const code = text.charCodeAt(i)
    if (code >= 48 && code <= 57) count++
  }
  return count
}

/**
 * Re-groups what the user typed or pasted and keeps the caret next to the same digit.
 * `raw` is the field value after the edit, `caret` the selection end the browser reports.
 * Spaces, dashes, dots and any other non-digit are dropped; digits beyond the ninth are ignored.
 */
export function formatIdInput(raw: string, caret: number): IdInputState {
  const value = groupDeviceIdInput(raw)
  const wanted = Math.min(digitsBefore(raw, caret), DEVICE_ID_DIGITS)
  if (wanted === 0) return { value, caret: 0 }
  let seen = 0
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 48 && code <= 57) {
      seen++
      if (seen === wanted) return { value, caret: i + 1 }
    }
  }
  return { value, caret: value.length }
}

/** Number of digits in a (possibly grouped) id text. */
export function countDigits(text: string): number {
  return digitsBefore(text, text.length)
}

export type IdCheck = { ok: true; id: DeviceId } | { ok: false; error: 'empty' | 'incomplete' | 'self' }

/** Local check before `connect:start`: complete, well-formed and not this device. */
export function checkRemoteId(text: string, selfId: string | null): IdCheck {
  if (countDigits(text) === 0) return { ok: false, error: 'empty' }
  const id = parseDeviceId(text)
  if (id === null) return { ok: false, error: 'incomplete' }
  if (selfId !== null && id === selfId) return { ok: false, error: 'self' }
  return { ok: true, id }
}

/** "482913057" -> "4 8 2 9 1 3 0 5 7": screen readers then read an id digit by digit. */
export function spokenDigits(text: string): string {
  return text.replace(/\D/g, '').split('').join(' ')
}

/** Normalises a search query so that "731 204" matches the id 731204968. */
export function idSearchKey(query: string): string | null {
  const compact = query.replace(/[\s.\-\u00a0]/g, '')
  return /^[0-9]+$/.test(compact) ? compact : null
}

export { isDeviceId }
