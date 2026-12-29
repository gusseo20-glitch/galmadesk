import { describe, expect, it } from 'vitest'
import { createT } from '@shared/i18n'
import { formatDate, formatTime, formatWhen } from './time'

const at = (year: number, month: number, day: number, hour = 12, minute = 0): number => new Date(year, month - 1, day, hour, minute).getTime()

describe('formatWhen', () => {
  const now = at(2026, 12, 29, 16, 30)
  const es = createT('es')
  const en = createT('en')

  it('says today and yesterday with the time', () => {
    expect(formatWhen(at(2026, 12, 29, 10, 42), now, 'es', es)).toBe('Hoy, 10:42')
    expect(formatWhen(at(2026, 12, 28, 18, 5), now, 'es', es)).toBe('Ayer, 18:05')
    expect(formatWhen(at(2026, 12, 29, 0, 0), now, 'en', en)).toBe('Today, 00:00')
    expect(formatWhen(at(2026, 12, 28, 23, 59), now, 'en', en)).toBe('Yesterday, 23:59')
  })

  it('uses day and month within the year and adds the year otherwise', () => {
    expect(formatWhen(at(2026, 12, 12), now, 'es', es)).toBe('12 dic')
    expect(formatWhen(at(2026, 12, 27), now, 'es', es)).toBe('27 dic')
    expect(formatWhen(at(2025, 11, 3), now, 'es', es)).toBe('3 nov 2025')
    expect(formatWhen(at(2026, 12, 12), now, 'en', en)).toBe('Dec 12')
    expect(formatWhen(at(2025, 11, 3), now, 'en', en)).toBe('Nov 3, 2025')
  })

  it('does not call a time later today "yesterday"', () => {
    expect(formatWhen(at(2026, 12, 29, 23, 0), now, 'es', es)).toBe('Hoy, 23:00')
  })
})

describe('formatTime / formatDate', () => {
  it('uses the 24-hour clock in both languages', () => {
    expect(formatTime(at(2026, 1, 5, 9, 7), 'es')).toBe('09:07')
    expect(formatTime(at(2026, 1, 5, 21, 7), 'en')).toBe('21:07')
  })

  it('formats a full date', () => {
    expect(formatDate(at(2026, 12, 14), 'es')).toBe('14 dic 2026')
    expect(formatDate(at(2026, 12, 14), 'en')).toBe('Dec 14, 2026')
  })
})
