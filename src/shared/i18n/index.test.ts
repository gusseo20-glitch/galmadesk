import { describe, expect, it } from 'vitest'
import { createT, hasMessage, isLang, LANGUAGES, messageKeys, messages, t, type MessageKey } from './index'

const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort()

describe('copy tables', () => {
  const es = messages('es')
  const en = messages('en')

  it('es and en have exactly the same keys', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(es).sort())
    expect(Object.keys(es).length).toBeGreaterThanOrEqual(433)
  })

  it('every value is a non-empty string', () => {
    for (const lang of LANGUAGES) {
      for (const [key, value] of Object.entries(messages(lang))) {
        expect(typeof value, `${lang}:${key}`).toBe('string')
        expect(value.length, `${lang}:${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('placeholders are identical in both languages', () => {
    for (const key of messageKeys()) {
      expect(placeholders(en[key]!), key).toEqual(placeholders(es[key]!))
    }
  })

  it('plural keys come in .one/.other pairs, never shadowed by a plain key', () => {
    const keys = new Set(Object.keys(es))
    for (const key of keys) {
      const m = /^(.*)\.(one|other)$/.exec(key)
      if (!m) continue
      const base = m[1]!
      expect(keys.has(`${base}.one`), `${base}.one`).toBe(true)
      expect(keys.has(`${base}.other`), `${base}.other`).toBe(true)
      expect(keys.has(base), `${base} must not also exist as a plain key`).toBe(false)
    }
  })

  it('the product name is never translated', () => {
    expect(t('es', 'app.name')).toBe('GalmaDesk')
    expect(t('en', 'app.name')).toBe('GalmaDesk')
  })
})

describe('t()', () => {
  it('interpolates {placeholders}', () => {
    expect(t('es', 'time.today', { time: '10:42' })).toBe('Hoy, 10:42')
    expect(t('en', 'time.today', { time: '10:42' })).toBe(messages('en')['time.today']!.replace('{time}', '10:42'))
  })

  it('leaves unknown placeholders untouched and ignores prototype properties', () => {
    expect(t('es', 'time.today')).toBe('Hoy, {time}')
    expect(t('es', 'time.today', { other: 1 })).toBe('Hoy, {time}')
    expect(t('es', 'time.today', {})).not.toContain('function')
  })

  it('selects plural forms with Intl.PluralRules from params.count', () => {
    expect(t('es', 'time.seconds', { count: 1 })).toBe('1 segundo')
    expect(t('es', 'time.seconds', { count: 30 })).toBe('30 segundos')
    expect(t('es', 'time.seconds', { count: 0 })).toBe('0 segundos')
    expect(t('en', 'time.seconds', { count: 1 })).toBe(messages('en')['time.seconds.one']!.replace('{count}', '1'))
    expect(t('en', 'time.seconds', { count: 2 })).toBe(messages('en')['time.seconds.other']!.replace('{count}', '2'))
  })

  it('every plural base key resolves for 0, 1 and many in both languages', () => {
    const bases = new Set<string>()
    for (const key of messageKeys()) {
      const m = /^(.*)\.(one|other)$/.exec(key)
      if (m) bases.add(m[1]!)
    }
    expect(bases.size).toBeGreaterThan(0)
    for (const lang of LANGUAGES) {
      for (const base of bases) {
        for (const count of [0, 1, 2, 17]) {
          const out = t(lang, base as MessageKey, { count })
          expect(out, `${lang}:${base}:${count}`).not.toBe(base)
          expect(out, `${lang}:${base}:${count}`).not.toContain('{count}')
        }
      }
    }
  })

  it('returns the key itself when nothing matches', () => {
    expect(t('es', 'does.not.exist' as MessageKey)).toBe('does.not.exist')
    expect(t('en', 'time.seconds')).toBe('time.seconds') // plural without count
  })

  it('createT binds a language', () => {
    const tr = createT('es')
    expect(tr('common.accept')).toBe('Aceptar')
    expect(tr('time.minutes', { count: 1 })).toBe('1 minuto')
  })

  it('isLang / hasMessage', () => {
    expect(isLang('es')).toBe(true)
    expect(isLang('fr')).toBe(false)
    expect(isLang(undefined)).toBe(false)
    expect(hasMessage('common.accept')).toBe(true)
    expect(hasMessage('time.seconds')).toBe(true)
    expect(hasMessage('nope')).toBe(false)
  })
})
