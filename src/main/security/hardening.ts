/**
 * Session-wide hardening (ARCHITECTURE.md 4): permission handlers per window role and the screen
 * capture handler. Window-level hardening (no window.open, no navigation) is in the window manager.
 */
import { session as electronSession, webContents } from 'electron'
import { isAppUrl } from '../app-protocol'
import type { MainContext } from '../services/types'

const VIEWER_PERMISSIONS: ReadonlySet<string> = new Set(['fullscreen', 'keyboardLock', 'pointerLock', 'clipboard-sanitized-write'])

export function installSessionSecurity(ctx: Pick<MainContext, 'windows' | 'sessions' | 'displays' | 'log'>): void {
  const ses = electronSession.defaultSession
  const log = ctx.log.child('security')

  // Otherwise Electron downloads a spell-check dictionary from a third-party host.
  ses.setSpellCheckerLanguages([])

  ses.setPermissionRequestHandler((contents, permission, callback) => {
    const info = ctx.windows.infoOf(contents.id)
    const granted =
      !!info && isAppUrl(contents.getURL()) && ((info.role === 'host' && permission === 'display-capture') || (info.role === 'viewer' && VIEWER_PERMISSIONS.has(permission)))
    if (!granted) log.debug('permission request denied', { permission, role: info?.role ?? null })
    callback(granted)
  })

  // `media` from our own pages must check as granted: without it WebRTC replaces host ICE
  // candidates by mDNS names. Capture itself is still decided by the handler below.
  ses.setPermissionCheckHandler((contents, permission, requestingOrigin) => {
    if (!isAppUrl(requestingOrigin)) return false
    if (permission === 'media') return true
    const info = contents ? ctx.windows.infoOf(contents.id) : null
    if (!info) return false
    if (info.role === 'host') return permission === 'display-capture'
    if (info.role === 'viewer') return VIEWER_PERMISSIONS.has(permission)
    return false
  })

  // Answers only for the main frame of a host engine window whose session is authorised. Always a
  // screen source chosen by main; never a window, never the system picker, never audio.
  ses.setDisplayMediaRequestHandler((request, callback) => {
    const frame = request.frame
    const contents = frame ? webContents.fromFrame(frame) : undefined
    const info = contents ? ctx.windows.infoOf(contents.id) : null
    const sessionId = info?.sessionId ?? null
    const allowed = !!contents && !!frame && frame === contents.mainFrame && isAppUrl(frame.url) && info?.role === 'host' && sessionId !== null && ctx.sessions.mayCapture(sessionId)
    if (!allowed || sessionId === null) {
      log.warn('screen capture request denied', { role: info?.role ?? null })
      callback(null)
      return
    }
    ctx.displays.captureSource(sessionId).then(
      (source) => {
        if (!source || !ctx.sessions.mayCapture(sessionId)) {
          log.warn('screen capture: no source for the session')
          callback(null)
        } else callback({ video: source })
      },
      (error: unknown) => {
        log.error('screen capture: source lookup failed', { error: error instanceof Error ? error.message : String(error) })
        callback(null)
      }
    )
  })
}
