/** Small formatting helpers of the viewer window (pure; locale passed in). */
import type { Lang } from '@shared/i18n'

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** Elapsed time for the toolbar: "0:07", "12:04", "1:02:04". */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`
}

/** Duration in words: "45 s", "12 min 04 s", "1 h 02 min". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h} h ${pad2(m)} min`
  if (m > 0) return `${m} min ${pad2(s)} s`
  return `${s} s`
}

/** Remaining time, coarse: "6 s", "2 min", "1 h 05 min". */
export function formatEta(seconds: number): string {
  const total = Math.max(1, Math.ceil(seconds))
  if (total < 60) return `${total} s`
  if (total < 3600) return `${Math.ceil(total / 60)} min`
  return `${Math.floor(total / 3600)} h ${pad2(Math.floor((total % 3600) / 60))} min`
}

function number(value: number, lang: Lang, digits: number): string {
  return new Intl.NumberFormat(lang, { maximumFractionDigits: digits, useGrouping: false }).format(value)
}

/** SI units as in the mockups: "0 B", "212 kB", "112 MB", "1,5 GB". */
export function formatBytes(bytes: number, lang: Lang): string {
  const b = Math.max(0, bytes)
  if (b < 1000) return `${Math.round(b)} B`
  if (b < 999_500) return `${number(b / 1000, lang, 0)} kB`
  if (b < 999_950_000) return `${number(b / 1_000_000, lang, b < 9_950_000 ? 1 : 0)} MB`
  return `${number(b / 1_000_000_000, lang, 1)} GB`
}

/** "850 kb/s", "2,4 Mb/s". */
export function formatBitrate(kbps: number, lang: Lang): string {
  const k = Math.max(0, kbps)
  return k < 1000 ? `${number(k, lang, 0)} kb/s` : `${number(k / 1000, lang, 1)} Mb/s`
}

/** Groups of the security code: "123 456" -> ["123", "456"]. Anything unexpected is shown whole. */
export function sasGroups(sas: string): string[] {
  const groups = sas.trim().split(/\s+/).filter(Boolean)
  return groups.length > 0 ? groups : [sas]
}

/** "10:42" in the user's locale (24 h in es, locale default in en). */
export function formatTime(ts: number, lang: Lang): string {
  return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }).format(new Date(ts))
}

export function formatDate(ts: number, lang: Lang): string {
  return new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }).format(new Date(ts))
}

/** 0..100, never 100 before the transfer is really complete. */
export function percent(done: number, total: number): number {
  if (!(total > 0)) return 0
  return Math.max(0, Math.min(99, Math.floor((done / total) * 100)))
}

/** Seconds left from two progress samples; null when the rate is unknown. */
export function estimateRemaining(previous: { at: number; bytes: number } | undefined, now: { at: number; bytes: number }, total: number): number | null {
  if (!previous || now.at <= previous.at || now.bytes <= previous.bytes) return null
  const rate = ((now.bytes - previous.bytes) * 1000) / (now.at - previous.at)
  return rate > 0 ? Math.max(0, total - now.bytes) / rate : null
}

/** Child path on the remote machine: the separator is taken from the parent path. */
export function joinRemotePath(parent: string, name: string): string {
  const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/'
  return parent.endsWith(separator) ? parent + name : parent + separator + name
}
