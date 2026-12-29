import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { createT, type Lang, type MessageKey, type MessageParams } from '@shared/i18n'

export type Translate = (key: MessageKey, params?: MessageParams) => string

interface I18n {
  lang: Lang
  t: Translate
}

const I18nContext = createContext<I18n>({ lang: 'es', t: createT('es') })

/** Language scope of the viewer window (the language comes from `app:getInfo` / `app:appearance`). */
export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const value = useMemo<I18n>(() => ({ lang, t: createT(lang) }), [lang])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18n {
  return useContext(I18nContext)
}
