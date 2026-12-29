/**
 * What the tray shows, as plain data (ARCHITECTURE.md 6.5). No Electron here: `index.ts` turns the
 * model into a native tray and menu.
 */
import { t, type Lang } from '@shared/i18n'
import type { ServerStatus, SessionSummary } from '@shared/ipc'
import { formatDeviceId, type DeviceId } from '@shared/protocol'

export interface TrayState {
  language: Lang
  server: ServerStatus['state']
  /** This device's id while it is registered, else null. */
  deviceId: DeviceId | null
  incomingPaused: boolean
  sessions: readonly SessionSummary[]
}

export type TrayAction =
  | { type: 'open' }
  | { type: 'copy-id'; id: DeviceId }
  | { type: 'disconnect'; sessionId: string }
  | { type: 'set-paused'; paused: boolean }
  | { type: 'settings' }
  | { type: 'quit' }

export type TrayItem = { separator: true } | { separator?: false; label: string; action: TrayAction }

export interface TrayModel {
  /** `active` while somebody is connected to this device. */
  icon: 'idle' | 'active'
  tooltip: string
  items: TrayItem[]
}

const LIVE: readonly string[] = ['negotiating', 'connected', 'reconnecting']
const labelOf = (session: SessionSummary): string => session.peer.alias ?? formatDeviceId(session.peer.id)

export function trayModel(state: TrayState): TrayModel {
  const lang = state.language
  const live = state.sessions.filter((session) => LIVE.includes(session.phase))
  const hosted = live.filter((session) => session.role === 'host')
  const first = hosted[0]
  const tooltip = first
    ? t(lang, 'tray.tooltip.active', { name: labelOf(first) })
    : state.server === 'online'
      ? t(lang, 'tray.tooltip.idle')
      : t(lang, 'tray.tooltip.offline')

  const items: TrayItem[] = [{ label: t(lang, 'tray.menu.open'), action: { type: 'open' } }]
  if (state.server === 'online' && state.deviceId !== null) {
    items.push({ label: t(lang, 'tray.menu.copyId', { id: formatDeviceId(state.deviceId) }), action: { type: 'copy-id', id: state.deviceId } })
  }
  items.push({ separator: true })
  for (const session of live) {
    items.push({ label: t(lang, 'tray.menu.disconnect', { name: labelOf(session) }), action: { type: 'disconnect', sessionId: session.sessionId } })
  }
  items.push({
    label: t(lang, state.incomingPaused ? 'tray.menu.resume' : 'tray.menu.pause'),
    action: { type: 'set-paused', paused: !state.incomingPaused }
  })
  items.push({ label: t(lang, 'tray.menu.settings'), action: { type: 'settings' } })
  items.push({ separator: true })
  items.push({ label: t(lang, 'tray.menu.quit'), action: { type: 'quit' } })
  return { icon: hosted.length > 0 ? 'active' : 'idle', tooltip, items }
}

/** File name (inside resources/tray) of the icon for a platform, state and panel colour. */
export function trayIconFile(platform: NodeJS.Platform, icon: TrayModel['icon'], darkPanel: boolean): string {
  if (platform === 'darwin') return icon === 'active' ? 'trayActiveTemplate.png' : 'trayTemplate.png'
  const ink = darkPanel ? 'white' : 'black'
  const size = platform === 'win32' ? 16 : 24
  return icon === 'active' ? `tray-active-color-${ink}-${size}.png` : `tray-idle-${ink}-${size}.png`
}
