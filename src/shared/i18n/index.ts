/**
 * UI copy tables and the `t()` lookup.
 *
 * Conventions (see docs/research/F-brand-ux.md):
 *  - flat dotted keys, values are plain strings; es is the source language, en the second one;
 *  - `{placeholders}` are replaced from the params object (unknown placeholders are left as-is);
 *  - plurals: a base key that only exists as `<key>.one` / `<key>.other` is selected with
 *    `Intl.PluralRules` from `params.count`;
 *  - fallback chain: requested language -> es -> the key itself.
 *
 * Isomorphic: no node:, no electron, no DOM. Strings needed beyond the base tables go into the
 * `additions/` folder, in BOTH languages (a unit test enforces key and placeholder parity).
 */
import enBase from './en.json' with { type: 'json' }
import esBase from './es.json' with { type: 'json' }
import enSpine from './additions/spine.en.json' with { type: 'json' }
import esSpine from './additions/spine.es.json' with { type: 'json' }
import enM1 from './additions/m1.en.json' with { type: 'json' }
import esM1 from './additions/m1.es.json' with { type: 'json' }
import enM2 from './additions/m2.en.json' with { type: 'json' }
import esM2 from './additions/m2.es.json' with { type: 'json' }
import enM3 from './additions/m3.en.json' with { type: 'json' }
import esM3 from './additions/m3.es.json' with { type: 'json' }
import enM4 from './additions/m4.en.json' with { type: 'json' }
import esM4 from './additions/m4.es.json' with { type: 'json' }
import enM5 from './additions/m5.en.json' with { type: 'json' }
import esM5 from './additions/m5.es.json' with { type: 'json' }
import enM6 from './additions/m6.en.json' with { type: 'json' }
import esM6 from './additions/m6.es.json' with { type: 'json' }
import enM7 from './additions/m7.en.json' with { type: 'json' }
import esM7 from './additions/m7.es.json' with { type: 'json' }
import enM8 from './additions/m8.en.json' with { type: 'json' }
import esM8 from './additions/m8.es.json' with { type: 'json' }
import enMobile from './additions/mobile.en.json' with { type: 'json' }
import esMobile from './additions/mobile.es.json' with { type: 'json' }

/**
 * Additions: strings added by a module after the base tables were frozen live in
 * `additions/<module>.es.json` / `<module>.en.json` (flat dotted keys, both languages, same rules).
 * They are merged here so `t()` and the `MessageKey` type see one table per language.
 */
const es = { ...esBase, ...esSpine, ...esM1, ...esM2, ...esM3, ...esM4, ...esM5, ...esM6, ...esM7, ...esM8, ...esMobile }
const en = { ...enBase, ...enSpine, ...enM1, ...enM2, ...enM3, ...enM4, ...enM5, ...enM6, ...enM7, ...enM8, ...enMobile }

export const LANGUAGES = ['es', 'en'] as const
export type Lang = (typeof LANGUAGES)[number]
export const DEFAULT_LANG: Lang = 'es'

/** Every key present in the copy tables (plural variants appear as `x.one` / `x.other`). */
export type RawMessageKey = keyof typeof es

type StripPlural<K extends string> = K extends `${infer Base}.one` ? Base : K extends `${infer Base}.other` ? Base : never
/** Base keys of plural messages, e.g. `time.seconds` for `time.seconds.one` / `time.seconds.other`. */
export type PluralMessageKey = StripPlural<RawMessageKey>
/** What `t()` accepts: any table key, or the base key of a plural pair. */
export type MessageKey = RawMessageKey | PluralMessageKey

export type MessageParams = Readonly<Record<string, string | number>>

const TABLES: Readonly<Record<Lang, Readonly<Record<string, string>>>> = { es, en }

const pluralRules = new Map<Lang, Intl.PluralRules>()
function rulesFor(lang: Lang): Intl.PluralRules {
  let rules = pluralRules.get(lang)
  if (!rules) {
    rules = new Intl.PluralRules(lang)
    pluralRules.set(lang, rules)
  }
  return rules
}

export function isLang(value: unknown): value is Lang {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value)
}

function lookup(lang: Lang, key: string): string | undefined {
  return TABLES[lang][key] ?? TABLES[DEFAULT_LANG][key]
}

/** True when `key` (or its plural pair) exists in the source table. */
export function hasMessage(key: string): key is MessageKey {
  return TABLES[DEFAULT_LANG][key] !== undefined || TABLES[DEFAULT_LANG][`${key}.other`] !== undefined
}

/**
 * Translate `key` into `lang`.
 * `t('en', 'time.seconds', { count: 1 })` -> "1 second"; `t('es', 'time.today', { time: '10:42' })` -> "Hoy, 10:42".
 */
export function t(lang: Lang, key: MessageKey, params: MessageParams = {}): string {
  let msg = lookup(lang, key)
  if (msg === undefined) {
    const count = params['count']
    if (typeof count === 'number') {
      msg = lookup(lang, `${key}.${rulesFor(lang).select(count)}`) ?? lookup(lang, `${key}.other`)
    }
  }
  if (msg === undefined) return key
  return msg.replace(/\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(params, name) ? String(params[name]) : match))
}

/** A `t` bound to one language, convenient for components and services. */
export function createT(lang: Lang): (key: MessageKey, params?: MessageParams) => string {
  return (key, params) => t(lang, key, params)
}

/** All keys of the copy tables (source language order). */
export function messageKeys(): RawMessageKey[] {
  return Object.keys(es) as RawMessageKey[]
}

/** The raw table of one language (read-only; for tests and tooling). */
export function messages(lang: Lang): Readonly<Record<string, string>> {
  return TABLES[lang]
}
