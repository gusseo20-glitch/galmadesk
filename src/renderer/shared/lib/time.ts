/** Date and time wording for lists ("Hoy, 10:42", "Ayer, 18:05", "12 dic", "3 nov 2025"). */
import type { Lang, MessageKey, MessageParams } from '@shared/i18n'

type Translate = (key: MessageKey, params?: MessageParams) => string

const DAY_MS = 86_400_000

function startOfDay(ts: number): number {
  const date = new Date(ts)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

export function formatTime(ts: number, lang: Lang): string {
  return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hour12: false }).format(ts)
}

/** "14 dic 2026" / "Dec 14, 2026". */
export function formatDate(ts: number, lang: Lang): string {
  return new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', year: 'numeric' }).format(ts)
}

/** When something happened, relative to `now`, as short as the list column allows. */
export function formatWhen(ts: number, now: number, lang: Lang, t: Translate): string {
  const today = startOfDay(now)
  const day = startOfDay(ts)
  if (day === today) return t('time.today', { time: formatTime(ts, lang) })
  if (day < today && today - day <= DAY_MS + 3_600_000) return t('time.yesterday', { time: formatTime(ts, lang) })
  const sameYear = new Date(ts).getFullYear() === new Date(now).getFullYear()
  return new Intl.DateTimeFormat(lang, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }).format(ts)
}
