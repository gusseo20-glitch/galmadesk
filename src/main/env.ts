/**
 * Everything the main process reads from its environment, read once (ARCHITECTURE.md 9.1).
 * No other file of src/main reads `process.env` or `process.argv`.
 */
import { app } from 'electron'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DOWNLOADS_SUBDIR, LOGS_DIR } from '@shared/constants'
import { PlatformSchema } from '@shared/protocol'
import type { RuntimeEnv } from './services/types'

export const E2E_FLAG = process.env['GALMADESK_E2E'] === '1'
/** GALMADESK_USER_DATA: must be applied before the single-instance lock is requested. */
export const USER_DATA_OVERRIDE: string | null = process.env['GALMADESK_USER_DATA'] || null

/**
 * Linux: a tray icon is published through the session bus (StatusNotifierItem); without a bus there
 * can be no tray. Always true on Windows and macOS.
 */
export function trayHostAvailable(): boolean {
  if (process.platform !== 'linux') return true
  if (process.env['DBUS_SESSION_BUS_ADDRESS']) return true
  const runtime = process.env['XDG_RUNTIME_DIR']
  return !!runtime && existsSync(path.join(runtime, 'bus'))
}

/** The command that starts this app at login: the AppImage, the installed binary, or `electron <app>` in development. */
export function autostartCommand(): string[] {
  const appImage = process.env['APPIMAGE']
  if (appImage) return [appImage]
  return app.isPackaged ? [process.execPath] : [process.execPath, app.getAppPath()]
}

/** `$XDG_CONFIG_HOME`, else `~/.config`. */
export function xdgConfigHome(): string {
  const value = process.env['XDG_CONFIG_HOME']
  return value && path.isAbsolute(value) ? value : path.join(os.homedir(), '.config')
}

/** Where the tray PNGs may be: unpacked next to the asar when packaged, else the repository. */
export function trayIconDirs(): string[] {
  if (app.isPackaged) return [path.join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'tray')]
  return [path.join(app.getAppPath(), 'resources', 'tray'), path.join(process.cwd(), 'resources', 'tray')]
}

function downloadsDir(): string {
  try {
    return path.join(app.getPath('downloads'), DOWNLOADS_SUBDIR)
  } catch {
    return path.join(os.homedir(), DOWNLOADS_SUBDIR)
  }
}

/** Call after `app.setPath('userData', …)` (the paths derive from it). */
export function readRuntimeEnv(): RuntimeEnv {
  const env = process.env
  const platform = PlatformSchema.safeParse(process.platform)
  const lang = env['GALMADESK_LANG']
  const backend = env['GALMADESK_INPUT_BACKEND']
  const sessionType = env['XDG_SESSION_TYPE']
  const userDataDir = app.getPath('userData')
  const override = env['GALMADESK_SERVER_URL']
  return {
    platform: platform.success ? platform.data : 'linux',
    appVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    e2e: E2E_FLAG,
    userDataDir,
    logsDir: path.join(userDataDir, LOGS_DIR),
    downloadsDir: downloadsDir(),
    hostname: os.hostname(),
    serverUrlOverride: override !== undefined && override !== '' ? override : null,
    buildDefaultServer: import.meta.env?.MAIN_VITE_GALMADESK_DEFAULT_SERVER ?? '',
    languageOverride: lang === 'es' || lang === 'en' ? lang : null,
    inputBackend: backend === 'koffi' || backend === 'robotjs' ? backend : 'auto',
    devServerUrl: app.isPackaged ? null : (env['ELECTRON_RENDERER_URL'] ?? null),
    sessionType: process.platform !== 'linux' ? 'other' : sessionType === 'wayland' ? 'wayland' : 'x11',
    startHidden: process.argv.includes('--hidden')
  }
}
