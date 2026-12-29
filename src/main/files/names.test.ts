import { describe, expect, it } from 'vitest'
import { FILE_NAME_MAX } from '@shared/constants'
import { FILE_NAME_MAX_BYTES, isListableName, normalizePeerPath, numberedName, parentOfPath, sanitizeFileName, splitExtension } from './names'

describe('sanitizeFileName (A4)', () => {
  it('keeps ordinary names, including unicode and inner dots and spaces', () => {
    for (const name of ['report.pdf', 'Informe final (2).docx', 'año nuevo.tar.gz', '你好.txt', '😀 party.png', 'archive.v1.2.zip', 'Makefile']) expect(sanitizeFileName(name)).toBe(name)
  })

  it('removes path separators and the characters Windows reserves', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('etcpasswd')
    expect(sanitizeFileName('..\\..\\Windows\\system32\\x.dll')).toBe('Windowssystem32x.dll')
    expect(sanitizeFileName('a<b>c:d"e/f\\g|h?i*j.txt')).toBe('abcdefghij.txt')
    expect(sanitizeFileName('C:\\x.txt')).toBe('Cx.txt')
    expect(sanitizeFileName('file.txt:stream')).toBe('file.txtstream')
  })

  it('removes control, format and bidi characters and line separators', () => {
    expect(sanitizeFileName('a\u0000b\u001fc\u007fd\u0085e.txt')).toBe('abcde.txt')
    expect(sanitizeFileName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe') // right-to-left override
    expect(sanitizeFileName('a\u200Bb\u200Ec\u2066d\uFEFFe\u00ADf')).toBe('abcdef')
    expect(sanitizeFileName('line\u2028para\u2029x')).toBe('lineparax')
    expect(sanitizeFileName('tab\tnew\nline')).toBe('tabnewline')
  })

  it('no leading dot, no trailing dots or spaces', () => {
    expect(sanitizeFileName('.bashrc')).toBe('bashrc')
    expect(sanitizeFileName('...hidden')).toBe('hidden')
    expect(sanitizeFileName(' . .profile')).toBe('profile')
    expect(sanitizeFileName('name. . .')).toBe('name')
    expect(sanitizeFileName('name.txt   ')).toBe('name.txt')
    expect(sanitizeFileName('.\u200B.ssh')).toBe('ssh')
  })

  it('prefixes Windows device names, with or without extension, in any case', () => {
    for (const [raw, safe] of [['CON', '_CON'], ['nul', '_nul'], ['Aux.txt', '_Aux.txt'], ['COM1', '_COM1'], ['lpt9.tar.gz', '_lpt9.tar.gz'], ['PRN.', '_PRN'], ['COM\u00b9.log', '_COM\u00b9.log'], ['CONIN$', '_CONIN$'], ['C:ON', '_CON'], ['N\u200BUL', '_NUL']] as const) {
      expect(sanitizeFileName(raw), raw).toBe(safe)
    }
    for (const fine of ['CONSOLE.txt', 'COM10', 'nulls', 'com', 'LPT']) expect(sanitizeFileName(fine)).toBe(fine)
  })

  it('an empty result is invalid', () => {
    for (const bad of ['', '.', '..', '...', ' ', '/', '\\\\', '???', '\u202E\u200B', '. . .', ':', 5, null, undefined]) expect(sanitizeFileName(bad), String(bad)).toBeNull()
  })

  it('shortens over-long names and keeps the extension', () => {
    const long = sanitizeFileName('a'.repeat(300) + '.pdf')
    expect(long).toBe('a'.repeat(FILE_NAME_MAX - 4) + '.pdf')
    const wide = sanitizeFileName('😀'.repeat(150) + '.png') as string
    expect(wide.endsWith('.png')).toBe(true)
    expect(Buffer.byteLength(wide)).toBeLessThanOrEqual(FILE_NAME_MAX_BYTES)
    expect(wide.isWellFormed()).toBe(true)
    expect(sanitizeFileName('x'.repeat(250))).toHaveLength(FILE_NAME_MAX)
  })

  it('is idempotent', () => {
    for (const raw of ['..\\a<b>.txt ', 'CON.txt', '.hidden.', '😀'.repeat(150) + '.png', 'e\u0301.txt']) {
      const once = sanitizeFileName(raw) as string
      expect(sanitizeFileName(once)).toBe(once)
    }
  })

  it('numbered names put the counter before the extension', () => {
    expect(numberedName('a.txt', 0)).toBe('a.txt')
    expect(numberedName('a.txt', 1)).toBe('a (1).txt')
    expect(numberedName('archive.tar.gz', 2)).toBe('archive.tar (2).gz')
    expect(numberedName('README', 3)).toBe('README (3)')
    expect(splitExtension('.x')).toEqual({ stem: '.x', ext: '' })
  })
})

describe('isListableName', () => {
  it('accepts what the wire schema accepts and nothing with invisible characters', () => {
    expect(isListableName('ok.txt')).toBe(true)
    expect(isListableName('.hidden')).toBe(true)
    expect(isListableName('')).toBe(false)
    expect(isListableName('a\nb')).toBe(false)
    expect(isListableName('a\u202Eb')).toBe(false)
    expect(isListableName('a\u2028b')).toBe(false)
    expect(isListableName('x'.repeat(256))).toBe(false)
    expect(isListableName('bad\ud800')).toBe(false)
  })
})

describe('normalizePeerPath (A4)', () => {
  it('posix: absolute paths only, normalised', () => {
    expect(normalizePeerPath('linux', '/home/u/docs')).toEqual({ ok: true, path: '/home/u/docs' })
    expect(normalizePeerPath('linux', '/home/u/../v/./x/')).toEqual({ ok: true, path: '/home/v/x' })
    expect(normalizePeerPath('darwin', '//Users///a')).toEqual({ ok: true, path: '/Users/a' })
    expect(normalizePeerPath('linux', '/../..')).toEqual({ ok: true, path: '/' })
    expect(normalizePeerPath('linux', '/')).toEqual({ ok: true, path: '/' })
    for (const bad of ['', 'relative/x', './x', '~/x', 'C:\\x', '/a\u0000b', 5, null, '/' + 'x'.repeat(5000)]) expect(normalizePeerPath('linux', bad), String(bad).slice(0, 20)).toEqual({ ok: false })
  })

  it('win32: drive paths only', () => {
    expect(normalizePeerPath('win32', 'C:\\Users\\u')).toEqual({ ok: true, path: 'C:\\Users\\u' })
    expect(normalizePeerPath('win32', 'c:/Users/u/../v')).toEqual({ ok: true, path: 'C:\\Users\\v' })
    expect(normalizePeerPath('win32', 'D:')).toEqual({ ok: true, path: 'D:\\' })
    expect(normalizePeerPath('win32', 'C:\\..\\..\\x')).toEqual({ ok: true, path: 'C:\\x' })
  })

  it('win32: UNC, device namespaces, relative and stream paths are refused', () => {
    for (const bad of ['\\\\server\\share\\x', '//server/share/x', '\\\\?\\C:\\x', '\\\\.\\PhysicalDrive0', '\\/server/share', '/\\server\\share', '\\\\?\\UNC\\server\\share', 'C:relative', 'C:', '\\Windows', '/Windows', 'Users\\u', '', 'C:\\x:stream', '1:\\x', 'CC:\\x', 'C:\\a\u0000']) {
      const result = normalizePeerPath('win32', bad)
      if (bad === 'C:') expect(result).toEqual({ ok: true, path: 'C:\\' })
      else expect(result, bad).toEqual({ ok: false })
    }
  })

  it('parents', () => {
    expect(parentOfPath('linux', '/')).toBeNull()
    expect(parentOfPath('linux', '/home')).toBe('/')
    expect(parentOfPath('linux', '/home/u')).toBe('/home')
    expect(parentOfPath('win32', 'C:\\Users\\u')).toBe('C:\\Users')
    expect(parentOfPath('win32', 'C:\\Users')).toBe('C:\\')
    expect(parentOfPath('win32', 'C:\\')).toBe('')
    expect(parentOfPath('win32', '')).toBeNull()
  })
})
