/**
 * Names and paths that come from the peer (changelog A4). Pure functions, the same on every OS.
 *
 *   sanitizeFileName()  the one sanitiser for names of received files
 *   isListableName()    whether a directory entry may be announced (the wire name schema)
 *   normalizePeerPath() absolute-path rule for `fs-list` / `fs-get` paths
 */
import nodePath from 'node:path'
import { FILE_NAME_MAX, FS_PATH_MAX } from '@shared/constants'
import type { Platform } from '@shared/protocol'

/** Control (C0, DEL, C1) and format characters (covers bidi controls, zero-width, BOM), line / paragraph separators. */
const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu
const INVISIBLE_TEST = /[\p{Cc}\p{Cf}\u2028\u2029]/u
const RESERVED_CHARS = /[<>:"/\\|?*]/g
/** Windows device names, with or without an extension ("NUL", "com1.txt", "LPT¹"). */
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\..*)?$/i

/** Room kept for ".part" and a " (9999)" suffix inside the 255-byte limit of common file systems. */
export const FILE_NAME_MAX_BYTES = 240

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8')

/** Splits "name.ext" at the last dot (the extension is kept only when short and not the whole name). */
export function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || name.length - dot > 17) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext: name.slice(dot) }
}

function truncate(name: string): string {
  if ([...name].length <= FILE_NAME_MAX && byteLength(name) <= FILE_NAME_MAX_BYTES) return name
  const { stem, ext } = splitExtension(name)
  const points = [...stem]
  while (points.length > 1 && (points.length + [...ext].length > FILE_NAME_MAX || byteLength(points.join('') + ext) > FILE_NAME_MAX_BYTES)) points.pop()
  return (points.join('').replace(/[. ]+$/u, '') || '_') + ext
}

/**
 * Makes a peer-supplied name safe as a file name inside the downloads folder; null = `invalid-name`.
 * Removes invisible characters and `< > : " / \ | ? *`, leading dots, trailing dots and spaces;
 * prefixes Windows device names with `_`; shortens over-long names keeping the extension.
 */
export function sanitizeFileName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let name = raw.normalize('NFC').replace(INVISIBLE, '').replace(RESERVED_CHARS, '')
  name = name.replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '')
  if (name === '') return null
  name = truncate(name)
  if (WINDOWS_DEVICE.test(name)) name = `_${name}`
  name = name.replace(/[.\s]+$/u, '')
  return name === '' ? null : name
}

/** `name`, `name (1)`, `name (2)` … with the suffix before the extension. */
export function numberedName(name: string, n: number): string {
  if (n <= 0) return name
  const { stem, ext } = splitExtension(name)
  return `${stem} (${n})${ext}`
}

/** A directory entry name that passes the wire schema (FsEntrySchema.name). Others are omitted from listings. */
export function isListableName(name: string): boolean {
  return name.length >= 1 && name.length <= 255 && !INVISIBLE_TEST.test(name) && name.isWellFormed()
}

export type PeerPath = { ok: true; path: string } | { ok: false }

/**
 * A4: a path received from the peer must be absolute after normalisation.
 *   posix   starts with `/`
 *   win32   drive paths only (`X:\…`, `X:/…`, `X:`): UNC and device namespaces (`\\server\share`, `//…`,
 *           `\\?\…`, `\\.\…`) are refused. [the win32 branch runs in unit tests on Linux only]
 * The empty string (list of roots) is handled by the caller.
 */
export function normalizePeerPath(platform: Platform, raw: unknown): PeerPath {
  if (typeof raw !== 'string' || raw === '' || raw.length > FS_PATH_MAX || raw.includes('\0')) return { ok: false }
  if (platform === 'win32') {
    if (/^[\\/]{2}/.test(raw)) return { ok: false }
    const match = /^([A-Za-z]):(.*)$/s.exec(raw)
    if (!match) return { ok: false }
    const rest = match[2] ?? ''
    if (rest !== '' && !/^[\\/]/.test(rest)) return { ok: false } // "C:relative" depends on the current directory
    if (rest.includes(':')) return { ok: false } // alternate data streams
    const normalized = nodePath.win32.normalize(`${(match[1] ?? '').toUpperCase()}:${rest === '' ? '\\' : rest}`)
    if (!/^[A-Z]:\\/.test(normalized)) return { ok: false }
    return { ok: true, path: normalized }
  }
  if (!raw.startsWith('/')) return { ok: false }
  const normalized = nodePath.posix.normalize(raw)
  if (!normalized.startsWith('/')) return { ok: false }
  return { ok: true, path: normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized }
}

/** Parent of a normalised absolute path for the remote browser; win32 drive roots go up to '' (the drive list). */
export function parentOfPath(platform: Platform, path: string): string | null {
  if (platform === 'win32') {
    if (path === '') return null
    if (/^[A-Z]:\\$/i.test(path)) return ''
    return nodePath.win32.dirname(path)
  }
  if (path === '/') return null
  return nodePath.posix.dirname(path)
}
