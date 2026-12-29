/**
 * Autostart (ARCHITECTURE.md 6.5): `general.autostart` -> a login item started with `--hidden`.
 * Windows and macOS use Electron's login-item settings; Linux gets an XDG autostart entry.
 * Under GALMADESK_E2E nothing is written (9.3).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const HIDDEN_FLAG = '--hidden'
export const AUTOSTART_FILE = 'galmadesk.desktop'

/** One argument of a desktop-entry `Exec` line (Desktop Entry Specification, "The Exec key"). */
export function quoteExecArg(arg: string): string {
  if (/^[A-Za-z0-9_\-+.,/:=@]+$/.test(arg)) return arg
  return `"${arg.replace(/(["`$\\])/g, '\\$1').replace(/%/g, '%%')}"`
}

/** Content of `~/.config/autostart/galmadesk.desktop`. `command` is the program followed by its arguments. */
export function autostartDesktopEntry(command: readonly string[]): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=GalmaDesk',
    `Exec=${[...command, HIDDEN_FLAG].map(quoteExecArg).join(' ')}`,
    'Icon=galmadesk',
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    ''
  ].join('\n')
}

export interface AutostartDeps {
  platform: NodeJS.Platform
  e2e: boolean
  /** Program and leading arguments that start this app (the AppImage path, the installed binary, or `electron <app dir>` in development). */
  command: readonly string[]
  /** Linux: `$XDG_CONFIG_HOME` or `~/.config`. */
  configHome: string
  /** Windows and macOS. */
  setLoginItem(settings: { openAtLogin: boolean; args: string[] }): void
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void }
}

/** Makes the OS state match `enabled`. Idempotent; never throws. Returns false when nothing was done. */
export function applyAutostart(enabled: boolean, deps: AutostartDeps): boolean {
  if (deps.e2e) return false
  try {
    if (deps.platform === 'linux') {
      const file = path.join(deps.configHome, 'autostart', AUTOSTART_FILE)
      if (enabled) {
        const content = autostartDesktopEntry(deps.command)
        let existing: string | null = null
        try {
          existing = readFileSync(file, 'utf8')
        } catch {
          existing = null
        }
        if (existing !== content) {
          mkdirSync(path.dirname(file), { recursive: true })
          writeFileSync(file, content, { mode: 0o644 })
        }
      } else {
        rmSync(file, { force: true })
      }
    } else {
      deps.setLoginItem({ openAtLogin: enabled, args: enabled ? [HIDDEN_FLAG] : [] })
    }
    deps.log.info('autostart applied', { enabled })
    return true
  } catch (error) {
    deps.log.warn('autostart: could not be applied', { error: error instanceof Error ? error.message : String(error) })
    return false
  }
}
