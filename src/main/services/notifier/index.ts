/**
 * Notifier: OS notifications for the kinds of `AppNotification` (ARCHITECTURE.md 6.5).
 * Under GALMADESK_E2E nothing is shown: the kind is logged (9.3). The log never carries the text.
 */
import { Notification } from 'electron'
import { t, type Lang } from '@shared/i18n'
import type { AppNotification, Logger, Notifier } from '../types'

export interface NotificationContent {
  title: string
  body: string
}

const CHAT_PREVIEW_MAX = 120

/** `m:ss`, or `h:mm:ss` from one hour on. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function clock(now: Date): string {
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
}

/** The text of a notification. Pure: `now` is only used for the time of an unattended login. */
export function notificationContent(lang: Lang, notification: AppNotification, now: Date): NotificationContent {
  switch (notification.kind) {
    case 'minimized':
      return { title: t(lang, 'notify.minimized.title'), body: t(lang, 'notify.minimized.body') }
    case 'session-started':
      return { title: t(lang, 'notify.sessionStarted.title', { name: notification.peer }), body: t(lang, 'notify.sessionStarted.body') }
    case 'unattended-login':
      return { title: t(lang, 'notify.unattendedLogin.title', { name: notification.peer }), body: t(lang, 'notify.unattendedLogin.body', { time: clock(now) }) }
    case 'session-ended':
      return { title: 'GalmaDesk', body: t(lang, 'notify.sessionEnded', { name: notification.peer, duration: formatDuration(notification.durationMs) }) }
    case 'request-missed':
      return { title: 'GalmaDesk', body: t(lang, 'notify.requestMissed', { name: notification.peer }) }
    case 'file-received':
      return { title: 'GalmaDesk', body: t(lang, 'notify.fileReceived', { file: notification.name }) }
    case 'chat-message': {
      const text = notification.text.length > CHAT_PREVIEW_MAX ? `${notification.text.slice(0, CHAT_PREVIEW_MAX - 1)}…` : notification.text
      return { title: 'GalmaDesk', body: t(lang, 'notify.chatMessage', { name: notification.peer, text }) }
    }
  }
}

export interface NotifierOptions {
  log: Logger
  e2e: boolean
  language(): Lang
  /** A click on a notification (opens the main window). */
  onClick?(notification: AppNotification): void
  /** Replaceable in tests. Returns false when the OS cannot show notifications. */
  present?(content: NotificationContent, onClick: () => void): boolean
  now?(): Date
}

function electronPresent(): NonNullable<NotifierOptions['present']> {
  /** Kept until closed: a collected Notification object loses its click handler. */
  const alive = new Set<Notification>()
  return (content, onClick) => {
    if (!Notification.isSupported()) return false
    const notification = new Notification({ title: content.title, body: content.body })
    alive.add(notification)
    const drop = (): void => void alive.delete(notification)
    notification.on('click', () => {
      drop()
      onClick()
    })
    notification.on('close', drop)
    notification.on('failed', drop)
    // An OS that never reports `close` must not make the set grow without bound.
    if (alive.size > 32) alive.delete(alive.values().next().value as Notification)
    notification.show()
    return true
  }
}

export function createNotifier(options: NotifierOptions): Notifier {
  const { log } = options
  const present = options.present ?? electronPresent()
  return {
    show(notification) {
      if (options.e2e) {
        log.info('notification', { kind: notification.kind })
        return
      }
      try {
        const content = notificationContent(options.language(), notification, (options.now ?? (() => new Date()))())
        const shown = present(content, () => options.onClick?.(notification))
        log.info('notification', { kind: notification.kind, shown })
      } catch (error) {
        log.warn('notification: failed', { kind: notification.kind, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
}
