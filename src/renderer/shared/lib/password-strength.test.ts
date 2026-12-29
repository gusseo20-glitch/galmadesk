import { describe, expect, it } from 'vitest'
import { UNATTENDED_PASSWORD_MIN } from '@shared/constants'
import { passwordFormError, passwordLength, passwordStrength } from './password-strength'

describe('passwordStrength', () => {
  it('is empty for an empty password', () => {
    expect(passwordStrength('')).toEqual({ score: 0, level: null, tooShort: true, bits: 0 })
  })

  it('never rates a password below the minimum length above weak', () => {
    for (const password of ['a', 'Xk9$', 'Xk9$vB2!q', '¡Ñandú#7x']) {
      expect(passwordLength(password)).toBeLessThan(UNATTENDED_PASSWORD_MIN)
      const strength = passwordStrength(password)
      expect(strength.level).toBe('weak')
      expect(strength.score).toBe(1)
      expect(strength.tooShort).toBe(true)
    }
  })

  it('rates repeats, runs and common words as weak even when long', () => {
    expect(passwordStrength('aaaaaaaaaaaa').level).toBe('weak')
    expect(passwordStrength('1234567890').level).toBe('weak')
    expect(passwordStrength('abcdefghijkl').level).toBe('weak')
    expect(passwordStrength('password123').level).toBe('weak')
    expect(passwordStrength('contraseña1').level).toBe('weak')
  })

  it('grows with length and variety', () => {
    const fair = passwordStrength('tortugaverde')
    const good = passwordStrength('tortuga-verde-7')
    const strong = passwordStrength('Tr4viesa!Luna_83-cobre?Mz')
    expect(fair.level).toBe('fair')
    expect(good.level).toBe('good')
    expect(strong.level).toBe('strong')
    expect(fair.bits).toBeLessThan(good.bits)
    expect(good.bits).toBeLessThan(strong.bits)
    expect([fair.score, good.score, strong.score]).toEqual([2, 3, 4])
    expect(fair.tooShort || good.tooShort || strong.tooShort).toBe(false)
  })

  it('is monotonic when a varied suffix is appended', () => {
    let previous = 0
    let password = ''
    for (const piece of ['k', '7', 'Q', 'x', '!', 'p', '2', 'M', 'd', '%', 'u', '9', 'R']) {
      password += piece
      const bits = passwordStrength(password).bits
      expect(bits).toBeGreaterThanOrEqual(previous)
      previous = bits
    }
  })

  it('counts characters, not UTF-16 units', () => {
    expect(passwordLength('ñandú')).toBe(5)
    expect(passwordLength('🔑🔑')).toBe(2)
  })
})

describe('passwordFormError', () => {
  it('requires the minimum length first, then matching fields', () => {
    expect(passwordFormError('', '')).toBe('too-short')
    expect(passwordFormError('123456789', '123456789')).toBe('too-short')
    expect(passwordFormError('0123456789', '012345678')).toBe('mismatch')
    expect(passwordFormError('0123456789', '0123456789')).toBeNull()
  })

  it('does not trim or normalise what the user typed', () => {
    expect(passwordFormError(' nueve mas1', ' nueve mas1')).toBeNull()
    expect(passwordFormError('nueve mas 1 ', 'nueve mas 1')).toBe('mismatch')
  })
})
