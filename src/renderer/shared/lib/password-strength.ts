/**
 * Strength estimate for the unattended-access password. A heuristic, not a guarantee: it only
 * feeds the four-bar meter. The hard rule (minimum length) is enforced again in the main process.
 */
import { UNATTENDED_PASSWORD_MIN } from '@shared/constants'

export type StrengthLevel = 'weak' | 'fair' | 'good' | 'strong'

export interface PasswordStrength {
  /** Bars to light, 0 (empty) to 4. */
  score: 0 | 1 | 2 | 3 | 4
  /** null for an empty password. */
  level: StrengthLevel | null
  /** Fewer than UNATTENDED_PASSWORD_MIN characters. */
  tooShort: boolean
  /** Rough entropy estimate in bits (for tests and debugging). */
  bits: number
}

const COMMON = ['password', 'contraseña', 'contrasena', 'galmadesk', 'qwerty', 'asdfgh', 'letmein', 'iloveyou', 'tequiero', 'admin', 'welcome', 'bienvenido', '123456', '111111', '000000']

function poolSize(password: string): number {
  let lower = false
  let upper = false
  let digit = false
  let symbol = false
  let other = false
  for (const ch of password) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 97 && code <= 122) lower = true
    else if (code >= 65 && code <= 90) upper = true
    else if (code >= 48 && code <= 57) digit = true
    else if (code < 128) symbol = true
    else other = true
  }
  return (lower ? 26 : 0) + (upper ? 26 : 0) + (digit ? 10 : 0) + (symbol ? 33 : 0) + (other ? 64 : 0)
}

/** Length in characters where repeats ("aaa") and runs ("abc", "321") count a quarter each. */
function effectiveLength(password: string): number {
  const chars = Array.from(password)
  let total = 0
  let previous = -1
  for (const ch of chars) {
    const code = ch.codePointAt(0) ?? 0
    const delta = previous === -1 ? Number.NaN : code - previous
    total += delta === 0 || delta === 1 || delta === -1 ? 0.25 : 1
    previous = code
  }
  return total
}

/** Characters the user would count (code points), which is also what the minimum applies to. */
export function passwordLength(password: string): number {
  return Array.from(password).length
}

export function passwordStrength(password: string): PasswordStrength {
  const length = passwordLength(password)
  if (length === 0) return { score: 0, level: null, tooShort: true, bits: 0 }
  const tooShort = length < UNATTENDED_PASSWORD_MIN
  let effective = effectiveLength(password)
  const folded = password.toLowerCase()
  for (const word of COMMON) {
    if (folded.includes(word)) effective -= Math.max(0, word.length - 2)
  }
  const bits = Math.max(0, effective) * Math.log2(Math.max(2, poolSize(password)))
  if (tooShort || bits < 45) return { score: 1, level: 'weak', tooShort, bits }
  if (bits < 65) return { score: 2, level: 'fair', tooShort, bits }
  if (bits < 100) return { score: 3, level: 'good', tooShort, bits }
  return { score: 4, level: 'strong', tooShort, bits }
}

export type PasswordFormError = 'too-short' | 'mismatch'

/** What stops the dialog from saving; null when the two fields are acceptable. */
export function passwordFormError(password: string, repeat: string): PasswordFormError | null {
  if (passwordLength(password) < UNATTENDED_PASSWORD_MIN) return 'too-short'
  if (password !== repeat) return 'mismatch'
  return null
}
