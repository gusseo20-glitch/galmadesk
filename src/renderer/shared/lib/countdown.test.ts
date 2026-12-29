import { describe, expect, it } from 'vitest'
import { formatElapsed, isArmed, remainingFraction, remainingSeconds, shouldAnnounceCountdown } from './countdown'

describe('remainingSeconds', () => {
  it('rounds up and never goes below zero', () => {
    expect(remainingSeconds(30_000, 0)).toBe(30)
    expect(remainingSeconds(30_000, 1)).toBe(30)
    expect(remainingSeconds(30_000, 29_001)).toBe(1)
    expect(remainingSeconds(30_000, 30_000)).toBe(0)
    expect(remainingSeconds(30_000, 99_000)).toBe(0)
  })
})

describe('remainingFraction', () => {
  it('goes from 1 to 0 over the interval and is clamped', () => {
    expect(remainingFraction(1000, 61_000, 1000)).toBe(1)
    expect(remainingFraction(1000, 61_000, 31_000)).toBe(0.5)
    expect(remainingFraction(1000, 61_000, 61_000)).toBe(0)
    expect(remainingFraction(1000, 61_000, 0)).toBe(1)
    expect(remainingFraction(1000, 61_000, 90_000)).toBe(0)
  })

  it('is 0 for an empty or inverted interval', () => {
    expect(remainingFraction(5, 5, 5)).toBe(0)
    expect(remainingFraction(10, 5, 7)).toBe(0)
  })
})

describe('formatElapsed', () => {
  it('formats minutes and hours', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(7_900)).toBe('0:07')
    expect(formatElapsed(12 * 60_000 + 4_000)).toBe('12:04')
    expect(formatElapsed(3_600_000 + 2 * 60_000 + 3_000)).toBe('1:02:03')
    expect(formatElapsed(-5)).toBe('0:00')
  })
})

describe('shouldAnnounceCountdown', () => {
  it('announces at the start and once when ten seconds remain', () => {
    expect(shouldAnnounceCountdown(null, 30)).toBe(true)
    expect(shouldAnnounceCountdown(30, 29)).toBe(false)
    expect(shouldAnnounceCountdown(11, 10)).toBe(true)
    expect(shouldAnnounceCountdown(10, 9)).toBe(false)
    expect(shouldAnnounceCountdown(1, 0)).toBe(false)
    // a late timer tick that jumps over 10
    expect(shouldAnnounceCountdown(12, 8)).toBe(true)
  })

  it('announces exactly twice over a whole countdown', () => {
    let previous: number | null = null
    let announced = 0
    for (let seconds = 60; seconds >= 0; seconds--) {
      if (shouldAnnounceCountdown(previous, seconds)) announced++
      previous = seconds
    }
    expect(announced).toBe(2)
  })
})

describe('isArmed', () => {
  it('is false before armedAt and true from it on', () => {
    expect(isArmed(1000, 999)).toBe(false)
    expect(isArmed(1000, 1000)).toBe(true)
    expect(isArmed(1000, 5000)).toBe(true)
  })
})
