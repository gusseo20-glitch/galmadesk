/** i18n for components: `<I18nProvider lang>` + `const t = useT()`. Strings live in src/shared/i18n. */
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { DEFAULT_LANG, createT, type Lang, type MessageKey, type MessageParams } from '@shared/i18n'

export type Translate = (key: MessageKey, params?: MessageParams) => string

interface I18nValue {
  lang: Lang
  t: Translate
}

const fallback: I18nValue = { lang: DEFAULT_LANG, t: createT(DEFAULT_LANG) }
const I18nContext = createContext<I18nValue>(fallback)

export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const value = useMemo<I18nValue>(() => ({ lang, t: createT(lang) }), [lang])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useT(): Translate {
  return useContext(I18nContext).t
}

export function useLang(): Lang {
  return useContext(I18nContext).lang
}

export type { Lang, MessageKey, MessageParams }
