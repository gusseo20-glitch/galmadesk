import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyAutostart, autostartDesktopEntry, quoteExecArg } from '../autostart'
import type { AppNotification, Logger } from '../types'
import { createNotifier, formatDuration, notificationContent } from './index'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function recordingLog(): { log: Logger; lines: string[] } {
  const lines: string[] = []
  const log: Logger = {
    debug: (message, meta) => void lines.push(`debug ${message} ${JSON.stringify(meta ?? {})}`),
    info: (message, meta) => void lines.push(`info ${message} ${JSON.stringify(meta ?? {})}`),
    warn: (message, meta) => void lines.push(`warn ${message} ${JSON.stringify(meta ?? {})}`),
    error: (message, meta) => void lines.push(`error ${message} ${JSON.stringify(meta ?? {})}`),
    child: () => log
  }
  return { log, lines }
}

describe('notifications', () => {
  const at = new Date(2026, 0, 5, 9, 7)

  it('has a text for every kind, in both languages', () => {
    const all: AppNotification[] = [
      { kind: 'minimized' },
      { kind: 'session-started', peer: 'Ana' },
      { kind: 'unattended-login', peer: 'Ana' },
      { kind: 'session-ended', peer: 'Ana', durationMs: 754_000 },
      { kind: 'request-missed', peer: '123 456 789' },
      { kind: 'file-received', name: 'informe.pdf' },
      { kind: 'chat-message', peer: 'Ana', text: 'hola' }
    ]
    for (const lang of ['es', 'en'] as const) {
      for (const notification of all) {
        const content = notificationContent(lang, notification, at)
        expect(content.title).not.toBe('')
        expect(content.body).not.toBe('')
        expect(`${content.title}${content.body}`).not.toMatch(/\{\w+\}|notify\./)
      }
    }
    expect(notificationContent('es', all[2]!, at)).toEqual({ title: 'Ana ha entrado con la contraseña', body: 'Acceso desatendido a las 09:07. Si no lo esperabas, desconéctale y cambia la contraseña.' })
    expect(notificationContent('es', all[3]!, at).body).toBe('Ana se ha desconectado. Duración: 12:34.')
    expect(notificationContent('en', { kind: 'chat-message', peer: 'Ana', text: 'x'.repeat(500) }, at).body.length).toBeLessThan(140)
  })

  it('formats durations', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(65_400)).toBe('1:05')
    expect(formatDuration(3_725_000)).toBe('1:02:05')
  })

  it('under E2E nothing is shown and only the kind is logged', () => {
    const { log, lines } = recordingLog()
    const present = vi.fn(() => true)
    createNotifier({ log, e2e: true, language: () => 'es', present }).show({ kind: 'chat-message', peer: 'Ana', text: 'secreto' })
    expect(present).not.toHaveBeenCalled()
    expect(lines).toEqual(['info notification {"kind":"chat-message"}'])
  })

  it('shows the text, never logs it, and reports clicks', () => {
    const { log, lines } = recordingLog()
    const shown: { title: string; body: string }[] = []
    let click: (() => void) | null = null
    const onClick = vi.fn()
    const notifier = createNotifier({
      log,
      e2e: false,
      language: () => 'en',
      onClick,
      present(content, clicked) {
        shown.push(content)
        click = clicked
        return true
      }
    })
    notifier.show({ kind: 'chat-message', peer: 'Ana', text: 'secret words' })
    expect(shown).toEqual([{ title: 'GalmaDesk', body: 'Ana: secret words' }])
    expect(lines.join('\n')).not.toContain('secret')
    click!()
    expect(onClick).toHaveBeenCalledWith({ kind: 'chat-message', peer: 'Ana', text: 'secret words' })
  })

  it('a failing OS notification never throws', () => {
    const { log, lines } = recordingLog()
    createNotifier({ log, e2e: false, language: () => 'es', present: () => { throw new Error('no daemon') } }).show({ kind: 'minimized' })
    expect(lines[0]).toContain('warn notification: failed')
  })
})

describe('autostart', () => {
  const quiet = { info: () => {}, warn: () => {} }

  it('quotes the Exec line as the desktop entry specification asks', () => {
    expect(quoteExecArg('/opt/GalmaDesk/galmadesk')).toBe('/opt/GalmaDesk/galmadesk')
    expect(quoteExecArg('/home/a b/Galma Desk.AppImage')).toBe('"/home/a b/Galma Desk.AppImage"')
    expect(quoteExecArg('we"ird$`\\100%')).toBe('"we\\"ird\\$\\`\\\\100%%"')
    expect(autostartDesktopEntry(['/home/a b/app.AppImage'])).toContain('Exec="/home/a b/app.AppImage" --hidden\n')
  })

  it('Linux: writes and removes the XDG autostart entry', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-autostart-test-'))
    dirs.push(dir)
    const setLoginItem = vi.fn()
    const deps = { platform: 'linux' as const, e2e: false, command: ['/opt/GalmaDesk/galmadesk'], configHome: dir, setLoginItem, log: quiet }
    const file = path.join(dir, 'autostart', 'galmadesk.desktop')
    expect(applyAutostart(true, deps)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('[Desktop Entry]\nType=Application\nName=GalmaDesk\nExec=/opt/GalmaDesk/galmadesk --hidden\nIcon=galmadesk\nTerminal=false\nX-GNOME-Autostart-enabled=true\n')
    expect(applyAutostart(true, deps)).toBe(true)
    expect(applyAutostart(false, deps)).toBe(true)
    expect(existsSync(file)).toBe(false)
    expect(applyAutostart(false, deps)).toBe(true)
    expect(setLoginItem).not.toHaveBeenCalled()
  })

  it('Windows and macOS: a login item started hidden', () => {
    const setLoginItem = vi.fn()
    const deps = { e2e: false, command: ['C:\\GalmaDesk.exe'], configHome: '/nowhere', setLoginItem, log: quiet }
    applyAutostart(true, { ...deps, platform: 'win32' })
    applyAutostart(false, { ...deps, platform: 'darwin' })
    expect(setLoginItem.mock.calls).toEqual([[{ openAtLogin: true, args: ['--hidden'] }], [{ openAtLogin: false, args: [] }]])
  })

  it('under E2E nothing is written', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'galmadesk-autostart-test-'))
    dirs.push(dir)
    const setLoginItem = vi.fn()
    expect(applyAutostart(true, { platform: 'linux', e2e: true, command: ['x'], configHome: dir, setLoginItem, log: quiet })).toBe(false)
    expect(existsSync(path.join(dir, 'autostart'))).toBe(false)
  })
})
