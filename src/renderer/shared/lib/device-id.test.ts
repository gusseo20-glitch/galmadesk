import { describe, expect, it } from 'vitest'
import { checkRemoteId, countDigits, formatIdInput, idSearchKey, spokenDigits } from './device-id'

describe('formatIdInput', () => {
  it('groups digits 3-3-3 while typing', () => {
    expect(formatIdInput('7', 1)).toEqual({ value: '7', caret: 1 })
    expect(formatIdInput('731', 3)).toEqual({ value: '731', caret: 3 })
    expect(formatIdInput('7312', 4)).toEqual({ value: '731 2', caret: 5 })
    expect(formatIdInput('731 2049', 8)).toEqual({ value: '731 204 9', caret: 9 })
    expect(formatIdInput('731204968', 9)).toEqual({ value: '731 204 968', caret: 11 })
  })

  it('accepts pasted ids with spaces, dashes, dots and surrounding text', () => {
    expect(formatIdInput('731-204-968', 11).value).toBe('731 204 968')
    expect(formatIdInput(' 731.204.968 ', 13).value).toBe('731 204 968')
    expect(formatIdInput('ID: 731 204 968', 15).value).toBe('731 204 968')
  })

  it('ignores digits beyond the ninth', () => {
    expect(formatIdInput('7312049681234', 13)).toEqual({ value: '731 204 968', caret: 11 })
  })

  it('keeps the caret after the same digit when editing in the middle', () => {
    // "731 204 968" with a 5 typed after the first digit: caret was after "75"
    expect(formatIdInput('7531 204 968', 2)).toEqual({ value: '753 120 496', caret: 2 })
    // a digit typed at the end of the first group moves over the separator
    expect(formatIdInput('7315 204', 4)).toEqual({ value: '731 520 4', caret: 5 })
    // deleting the digit before a separator: caret stays after the remaining digits before it
    expect(formatIdInput('73 204 968', 2)).toEqual({ value: '732 049 68', caret: 2 })
  })

  it('puts the caret at the start when no digit precedes it', () => {
    expect(formatIdInput('  731', 1)).toEqual({ value: '731', caret: 0 })
    expect(formatIdInput('', 0)).toEqual({ value: '', caret: 0 })
    expect(formatIdInput('abc', 3)).toEqual({ value: '', caret: 0 })
  })

  it('never returns a caret outside the value', () => {
    for (const raw of ['1', '12 34', '123456789', '9999999999999', 'x1x2x3x4']) {
      for (let caret = 0; caret <= raw.length + 2; caret++) {
        const out = formatIdInput(raw, caret)
        expect(out.caret).toBeGreaterThanOrEqual(0)
        expect(out.caret).toBeLessThanOrEqual(out.value.length)
      }
    }
  })
})

describe('checkRemoteId', () => {
  it('reports why an id cannot be used', () => {
    expect(checkRemoteId('', '482913057')).toEqual({ ok: false, error: 'empty' })
    expect(checkRemoteId('   ', null)).toEqual({ ok: false, error: 'empty' })
    expect(checkRemoteId('731 204', null)).toEqual({ ok: false, error: 'incomplete' })
    expect(checkRemoteId('482 913 057', '482913057')).toEqual({ ok: false, error: 'self' })
  })

  it('returns the canonical nine digits', () => {
    expect(checkRemoteId('731 204 968', '482913057')).toEqual({ ok: true, id: '731204968' })
    expect(checkRemoteId('731-204-968', null)).toEqual({ ok: true, id: '731204968' })
  })
})

describe('small helpers', () => {
  it('counts digits', () => {
    expect(countDigits('731 204 9')).toBe(7)
    expect(countDigits('')).toBe(0)
  })

  it('spells an id digit by digit', () => {
    expect(spokenDigits('482 913 057')).toBe('4 8 2 9 1 3 0 5 7')
  })

  it('turns numeric searches into a digit key and leaves text alone', () => {
    expect(idSearchKey('731 204')).toBe('731204')
    expect(idSearchKey('731-204.968')).toBe('731204968')
    expect(idSearchKey('mamá')).toBeNull()
    expect(idSearchKey('pc 7')).toBeNull()
    expect(idSearchKey('')).toBeNull()
  })
})
