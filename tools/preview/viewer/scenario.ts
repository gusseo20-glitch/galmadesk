// Scripted data of the viewer preview: one `ViewerState` per named state, plus what the fake
// connection shows (displays, chat, transfers, remote folders).
import type { ChatMessage, PeerIdentity, ViewerPrefs, ViewerState } from '@shared/ipc'
import type { DisplayInfo, FsEntry, KeyboardLayout, Permissions, Platform } from '@shared/protocol'
import type { ConnectionStats, TransferView } from '../../../src/renderer/rtc/types'

export const STATE_NAMES = [
  'connecting',
  'establishing',
  'waiting',
  'waiting-nopw',
  'password',
  'password-error',
  'password-locked',
  'password-checking',
  'password-only',
  'keychanged',
  'connected',
  'firstframe',
  'reconnecting',
  'ended',
  'ended-peer',
  'lost',
  'rejected',
  'timeout',
  'offline',
  'busy',
  'security',
  'noretry'
] as const
export type StateName = (typeof STATE_NAMES)[number]

export interface PreviewParams {
  state: StateName
  theme: 'light' | 'dark'
  lang: 'es' | 'en'
  /** Platform of the viewing device. */
  platform: Platform
  /** `known` = alias + pinned key; `unknown` = id as the title, claimed name in quotes. */
  peer: 'known' | 'unknown'
  layout: 'same' | 'diff' | 'unknown'
  permissions: Permissions
  hostInput: boolean
  viewOnly: boolean
  displays: number
  prefs: ViewerPrefs
  /** Show the log of what the UI sends on top of the page. */
  log: boolean
  /** Play the state transitions on timers (connect -> wait -> accept -> connected). */
  flow: boolean
  /** `AppInfo.e2e` (GALMADESK_E2E): animations off, toolbar pinned. */
  e2e: boolean
}

const now = (): number => Date.now()

export function peerOf(params: PreviewParams): PeerIdentity {
  return params.peer === 'known'
    ? { id: '731204968', alias: 'Mamá · salón', name: 'PC-SALON', platform: 'win32', appVersion: '0.1.0', fingerprint: 'K7QF-2M9X-TB4C-WZ8E-H3PD' }
    : { id: '208655913', alias: null, name: 'PC-Andrés', platform: 'linux', appVersion: '0.1.0', fingerprint: '9DXA-P2LM-6RTV-QJ4H-C8NE' }
}

export function stateOf(name: StateName, params: PreviewParams, attempt = 1): ViewerState {
  const base = { sessionId: 'preview-session', attempt, peer: peerOf(params), trust: params.peer === 'known' ? ('known' as const) : ('new' as const), viewOnly: params.viewOnly }
  const sas = '582 107'
  const granted = params.permissions
  const idle = { status: 'idle' as const, attemptsLeft: null, retryAt: null, usedSaved: false }
  const awaiting = { ...base, phase: 'awaiting-auth' as const, sas, offers: { interactive: true, password: true }, hostDialog: true, expiresAt: now() + 20_000, password: idle }
  const connectedAt = now() - 724_000
  const ended = { ...base, phase: 'ended' as const, connectedAt: null, endedAt: now(), canRetry: true }
  switch (name) {
    case 'connecting':
      return { ...base, trust: null, phase: 'requesting' }
    case 'establishing':
      return { ...base, phase: 'negotiating', sas, mode: 'interactive', granted }
    case 'waiting':
      return awaiting
    case 'waiting-nopw':
      return { ...awaiting, offers: { interactive: true, password: false } }
    case 'password':
      return { ...awaiting, password: idle }
    case 'password-error':
      return { ...awaiting, password: { status: 'wrong', attemptsLeft: 4, retryAt: null, usedSaved: false } }
    case 'password-locked':
      return { ...awaiting, password: { status: 'locked', attemptsLeft: 0, retryAt: now() + 5 * 60_000, usedSaved: false } }
    case 'password-checking':
      return { ...base, phase: 'authorizing', sas }
    case 'password-only':
      return { ...awaiting, offers: { interactive: false, password: true }, hostDialog: false }
    case 'keychanged':
      return { ...ended, trust: 'key-changed', outcome: { kind: 'identity-changed', pinnedFingerprint: 'K7QF-2M9X-TB4C-WZ8E-H3PD', presentedFingerprint: 'B2TN-8HVC-Y5KD-4MRA-X9QS', pinnedSince: Date.UTC(2026, 2, 14) } }
    case 'connected':
    case 'firstframe':
      return { ...base, phase: 'connected', sas, mode: 'interactive', granted, connectedAt }
    case 'reconnecting':
      return { ...base, phase: 'reconnecting', sas, mode: 'interactive', granted, connectedAt, deadline: now() + 24_000 }
    case 'ended':
      return { ...ended, connectedAt, outcome: { kind: 'ended', reason: 'hangup', by: 'local' } }
    case 'ended-peer':
      return { ...ended, connectedAt, outcome: { kind: 'ended', reason: 'hangup', by: 'remote' } }
    case 'lost':
      return { ...ended, connectedAt, outcome: { kind: 'ended', reason: 'connection-lost', by: 'local' } }
    case 'rejected':
      return { ...ended, outcome: { kind: 'rejected', reason: 'declined' } }
    case 'timeout':
      return { ...ended, outcome: { kind: 'rejected', reason: 'timeout' } }
    case 'offline':
      return { ...ended, trust: null, outcome: { kind: 'failed', reason: 'peer-offline' } }
    case 'busy':
      return { ...ended, outcome: { kind: 'rejected', reason: 'busy' } }
    case 'security':
      return { ...ended, connectedAt, outcome: { kind: 'ended', reason: 'security-error', by: 'local' } }
    case 'noretry':
      return { ...ended, canRetry: false, outcome: { kind: 'failed', reason: 'server-lost' } }
  }
}

/** The states in which the fake connection exists and is open. */
export function connectionWanted(name: StateName): 'open' | 'open-no-video' | 'reconnecting' | 'negotiating' | 'closed' | null {
  switch (name) {
    case 'connected':
      return 'open'
    case 'firstframe':
      return 'open-no-video'
    case 'reconnecting':
      return 'reconnecting'
    case 'establishing':
      return 'negotiating'
    case 'ended':
    case 'ended-peer':
    case 'lost':
    case 'security':
      return 'closed'
    default:
      return null
  }
}

export const DISPLAYS: DisplayInfo[] = [
  { id: 'd1', label: '', primary: true, width: 1920, height: 1080, scaleFactor: 1 },
  { id: 'd2', label: '', primary: false, width: 2560, height: 1440, scaleFactor: 1 },
  { id: 'd3', label: 'Proyector', primary: false, width: 1280, height: 720, scaleFactor: 1 }
]

export const LAYOUT_ES: KeyboardLayout = { KeyA: 'a', KeyQ: 'q', Semicolon: 'ñ', BracketLeft: '`', Backquote: 'º', Minus: "'" }
export const LAYOUT_US: KeyboardLayout = { KeyA: 'a', KeyQ: 'q', Semicolon: ';', BracketLeft: '[', Backquote: '`', Minus: '-' }

export const STATS: ConnectionStats = { route: 'direct', rttMs: 38, width: 1920, height: 1080, fps: 30, bitrateKbps: 2400, codec: 'VP9' }

export function chatScript(): ChatMessage[] {
  const at = (h: number, m: number): number => new Date(2026, 4, 12, h, m).getTime()
  return [
    { id: 'c1', from: 'local', text: 'Hola, mamá. Ya estoy dentro, ¿me ves mover el ratón?', ts: at(10, 43) },
    { id: 'c2', from: 'remote', text: '¡Sí! Qué bien. La impresora sigue sin imprimir.', ts: at(10, 44) },
    { id: 'c3', from: 'local', text: 'Vale, te paso el instalador y lo arreglo yo. No toques nada un momento 🙂', ts: at(10, 45) },
    { id: 'c4', from: 'remote', text: 'De acuerdo. Te dejo las fotos apuntadas en la nota.', ts: at(10, 53) }
  ]
}

export function transferScript(): TransferView[] {
  return [
    { key: 't4', direction: 'upload', name: 'copia-completa.iso', size: 4_700_000_000, transferred: 120_000_000, status: 'failed', error: 'no-space', savedName: null, showInFolderId: null },
    { key: 't3', direction: 'upload', name: 'guia-rapida.pdf', size: 212_000, transferred: 212_000, status: 'done', error: null, savedName: null, showInFolderId: null },
    { key: 't2', direction: 'download', name: 'fotos-cumpleaños.zip', size: 112_000_000, transferred: 112_000_000, status: 'done', error: null, savedName: 'fotos-cumpleaños.zip', showInFolderId: 2 },
    { key: 't1', direction: 'upload', name: 'instalador-impresora.zip', size: 48_000_000, transferred: 29_760_000, status: 'active', error: null, savedName: null, showInFolderId: null }
  ]
}

const dir = (name: string): FsEntry => ({ name, kind: 'dir', size: 0, mtime: 0 })
const file = (name: string, size: number): FsEntry => ({ name, kind: 'file', size, mtime: 0 })

export const REMOTE_FS: Record<string, FsEntry[]> = {
  'C:\\Users\\Carmen': [dir('Documentos'), dir('Escritorio'), dir('Imágenes'), dir('Descargas'), file('notas.txt', 1_840), file('gastos-2026.ods', 48_200)],
  'C:\\Users\\Carmen\\Imágenes': [dir('Cumpleaños 2026'), file('fondo.jpg', 2_400_000), file('receta-abuela.png', 880_000)],
  'C:\\Users\\Carmen\\Imágenes\\Cumpleaños 2026': [file('IMG_0412.jpg', 3_100_000), file('IMG_0413.jpg', 2_950_000), file('IMG_0414.jpg', 3_420_000), file('video-tarta.mp4', 88_000_000)],
  'C:\\Users\\Carmen\\Documentos': [],
  'C:\\Users\\Carmen\\Descargas': [file('instalador-impresora.zip', 48_000_000)]
}
export const REMOTE_HOME = 'C:\\Users\\Carmen'
