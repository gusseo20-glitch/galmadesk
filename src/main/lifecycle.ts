/**
 * Decisions of the application lifecycle (ARCHITECTURE.md 6.5), kept free of Electron so that they
 * can be unit-tested; the composition root applies them.
 */
import type { OnClose } from '@shared/config'
import type { SessionSummary } from '@shared/ipc'

/**
 * What closing the main window does: it is hidden only when the setting says so AND a tray exists
 * to bring it back; otherwise the quit sequence starts. The last window is never hidden without a tray.
 */
export function mainCloseAction(onClose: OnClose, trayAvailable: boolean): 'hide' | 'quit' {
  return onClose === 'tray' && trayAvailable ? 'hide' : 'quit'
}

/** The session a quit confirmation must name: one that is negotiating, connected or reconnecting. */
export function sessionBlockingQuit(sessions: readonly SessionSummary[]): SessionSummary | null {
  return sessions.find((session) => session.phase === 'negotiating' || session.phase === 'connected' || session.phase === 'reconnecting') ?? null
}
