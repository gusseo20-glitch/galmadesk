/**
 * Pure view-model of the viewer window: which card is on screen for a `ViewerState`, how an
 * outcome is worded, how the peer is named. No React, no DOM.
 */
import type { MessageKey } from '@shared/i18n'
import type { ConnectError, PeerIdentity, PeerTrust, SessionOutcome, ViewerState } from '@shared/ipc'
import { formatDeviceId, type AuthMode, type Permissions } from '@shared/protocol'
import type { TransferError, TransferView, ViewerConnectionStatus } from '../rtc/types'

// ───────────────────────────── names ─────────────────────────────

/** Title for the peer: the user's own alias, else the id. The self-reported name is never a title. */
export function peerTitle(peer: PeerIdentity): string {
  const alias = peer.alias?.trim()
  return alias ? alias : formatDeviceId(peer.id)
}

/** The self-reported (untrusted) name, to be shown in quotes; null when there is nothing to add. */
export function claimedName(peer: PeerIdentity): string | null {
  const name = peer.name?.trim()
  if (!name || name === peer.alias?.trim()) return null
  return name
}

// ───────────────────────────── screen ─────────────────────────────

export type CardKind = 'connecting' | 'waiting' | 'password' | 'reconnecting' | 'ended' | 'key-changed'
export type AuthView = 'waiting' | 'password'

export interface ScreenModel {
  /** null = the session view itself (remote screen + toolbar). */
  card: CardKind | null
  /** Step that is in progress on the connecting card (1 server, 2 device, 3 secure channel, 4 first frame). */
  step: 1 | 2 | 3 | 4
  /** The `<video>` stays on screen (live, or frozen behind the reconnecting card). */
  showVideo: boolean
  frozen: boolean
  /** Toolbar, panels and input capture are available. */
  live: boolean
}

export interface ConnectionGlance {
  status: ViewerConnectionStatus
  hasVideo: boolean
}

/** Which of the two authorisation cards to show when the user has not chosen. */
export function defaultAuthView(state: Extract<ViewerState, { phase: 'awaiting-auth' }>): AuthView {
  if (!state.hostDialog || !state.offers.interactive) return 'password'
  if (state.password.status !== 'idle') return 'password'
  return 'waiting'
}

export function screenFor(state: ViewerState, connection: ConnectionGlance | null, authView: AuthView | null): ScreenModel {
  const base = { step: 2 as const, showVideo: false, frozen: false, live: false }
  switch (state.phase) {
    case 'requesting':
      return { ...base, card: 'connecting' }
    case 'awaiting-auth': {
      const fallback = defaultAuthView(state)
      // the waiting card only makes sense while the host shows its dialog; the password card only when offered
      const wanted = authView ?? fallback
      const view: AuthView = wanted === 'waiting' ? (state.hostDialog ? 'waiting' : 'password') : state.offers.password ? 'password' : 'waiting'
      return { ...base, card: view }
    }
    case 'authorizing':
      return { ...base, card: 'password' }
    case 'negotiating':
      return { ...base, card: 'connecting', step: 3 }
    case 'connected': {
      const open = connection?.status === 'open'
      if (open && connection.hasVideo) return { card: null, step: 4, showVideo: true, frozen: false, live: true }
      // main already verified the certificate; the picture is not there yet
      return { card: 'connecting', step: open ? 4 : 3, showVideo: open, frozen: false, live: false }
    }
    case 'reconnecting':
      return { card: 'reconnecting', step: 4, showVideo: true, frozen: true, live: false }
    case 'ended':
      return { ...base, card: state.outcome.kind === 'identity-changed' ? 'key-changed' : 'ended' }
  }
}

// ───────────────────────────── outcomes ─────────────────────────────

export type OutcomeTone = 'neutral' | 'danger' | 'warning'

export interface OutcomeView {
  tone: OutcomeTone
  icon: 'check' | 'x' | 'alert' | 'shield-alert' | 'clock'
  title: MessageKey
  /** Takes `{name}`. */
  body: MessageKey
  /** The session summary (duration, files, connection) is worth showing. */
  summary: boolean
  retryLabel: MessageKey
  /** `role="alert"` instead of a plain status. */
  alert: boolean
}

const FAILED: Pick<OutcomeView, 'tone' | 'icon' | 'title' | 'summary' | 'retryLabel' | 'alert'> = {
  tone: 'warning',
  icon: 'alert',
  title: 'viewer.failed.title',
  summary: false,
  retryLabel: 'common.retry',
  alert: true
}

/** Wording of the "ended" card. `identity-changed` has its own dialog and is not handled here. */
export function describeOutcome(outcome: Exclude<SessionOutcome, { kind: 'identity-changed' }>, connected: boolean): OutcomeView {
  if (outcome.kind === 'rejected') {
    switch (outcome.reason) {
      case 'declined':
        return { tone: 'danger', icon: 'x', title: 'viewer.rejected.title', body: 'viewer.rejected.body', summary: false, retryLabel: 'common.retry', alert: true }
      case 'timeout':
        return { ...FAILED, icon: 'clock', body: 'errors.timeout' }
      case 'blocked':
        return { ...FAILED, tone: 'danger', icon: 'x', body: 'errors.blocked' }
      case 'not-allowed':
        return { ...FAILED, tone: 'danger', icon: 'x', body: 'errors.notAllowed' }
      case 'incoming-disabled':
        return { ...FAILED, body: 'errors.incomingDisabled' }
      case 'busy':
        return { ...FAILED, body: 'errors.busy' }
      case 'version':
        return { ...FAILED, body: 'errors.versionMismatch' }
      case 'declined-recently':
        return { ...FAILED, icon: 'clock', body: 'errors.declinedRecently' }
    }
  }
  if (outcome.kind === 'failed') {
    switch (outcome.reason) {
      case 'peer-offline':
        return { ...FAILED, body: 'errors.peerOffline' }
      case 'server-error':
        return { ...FAILED, body: 'errors.unknown' }
      case 'server-lost':
        return { ...FAILED, body: 'errors.serverLost' }
      case 'no-response':
        return { ...FAILED, icon: 'clock', body: 'errors.noResponse' }
      case 'unattended-disabled':
        return { ...FAILED, body: 'errors.unattendedDisabled' }
    }
  }
  const done: OutcomeView = { tone: 'neutral', icon: 'check', title: 'viewer.ended.title', body: 'viewer.ended.byYou', summary: connected, retryLabel: 'viewer.ended.reconnect', alert: false }
  const local = outcome.by === 'local'
  switch (outcome.reason) {
    case 'hangup':
      return { ...done, body: local ? 'viewer.ended.byYou' : 'viewer.ended.byPeer' }
    case 'cancelled':
      return { ...done, summary: false, body: local ? 'viewer.ended.cancelled' : 'viewer.ended.peerCancelled', retryLabel: 'common.retry' }
    case 'quit':
      return { ...done, body: local ? 'viewer.ended.byYou' : 'errors.peerQuit' }
    case 'connection-lost':
      return { ...FAILED, title: 'viewer.lost.title', body: 'viewer.ended.lost', summary: connected, retryLabel: 'viewer.ended.reconnect' }
    case 'ice-failed':
      return { ...FAILED, body: 'errors.p2pFailed' }
    case 'timeout':
      return { ...FAILED, icon: 'clock', body: 'errors.noResponse' }
    case 'capture-failed':
      return { ...FAILED, body: 'viewer.ended.captureFailed' }
    case 'security-error':
      return { tone: 'danger', icon: 'shield-alert', title: 'viewer.security.title', body: 'errors.securityCheck', summary: false, retryLabel: 'common.retry', alert: true }
    case 'protocol-error':
      return { ...FAILED, body: 'errors.protocol' }
    case 'internal-error':
      return { ...FAILED, body: 'errors.unknown' }
  }
}

/** Message for a refused `viewer:retry`. Takes `{name}`. */
export function connectErrorKey(error: ConnectError): MessageKey {
  switch (error) {
    case 'no-server':
    case 'server-offline':
      return 'errors.noServer'
    case 'peer-offline':
      return 'errors.peerOffline'
    case 'rate-limited':
      return 'errors.rateLimited'
    case 'too-many-sessions':
      return 'errors.tooManySessions'
    case 'blocked':
      return 'errors.blocked'
    case 'not-allowed':
      return 'errors.notAllowed'
    case 'incoming-disabled':
      return 'errors.incomingDisabled'
    case 'busy':
      return 'errors.busy'
    case 'version':
      return 'errors.versionMismatch'
    case 'declined-recently':
      return 'errors.declinedRecently'
    case 'id-invalid':
    case 'id-self':
    case 'internal':
      return 'errors.unknown'
  }
}

// ───────────────────────────── retry ─────────────────────────────

/**
 * What a new attempt should ask for. `ViewerState` does not carry the `want` of the original
 * attempt, so it is inferred from what this window saw: password access once it was used.
 */
export function nextWant(previous: AuthMode, state: ViewerState): AuthMode {
  if ('mode' in state) return state.mode
  // the host has no password access: the only way in is to ask
  if (state.phase === 'ended' && state.outcome.kind === 'failed' && state.outcome.reason === 'unattended-disabled') return 'interactive'
  if (state.phase === 'authorizing') return 'password'
  if (state.phase === 'awaiting-auth') {
    if (state.password.status !== 'idle' || state.password.usedSaved) return 'password'
    if (!state.hostDialog && state.offers.password) return 'password'
    if (state.hostDialog) return 'interactive'
  }
  return previous
}

// ───────────────────────────── identity ─────────────────────────────

export function identityKey(trust: PeerTrust | null): MessageKey | null {
  switch (trust) {
    case 'known':
      return 'viewer.info.identity.known'
    case 'new':
      return 'viewer.info.identity.new'
    case 'key-changed':
      return 'viewer.info.identity.changed'
    case null:
      return null
  }
}

// ───────────────────────────── permissions ─────────────────────────────

export const PERMISSION_LABEL: Readonly<Record<keyof Permissions, MessageKey>> = {
  control: 'permissions.control',
  clipboard: 'permissions.clipboard',
  files: 'permissions.files'
}

export interface PermissionChange {
  name: keyof Permissions
  granted: boolean
}

export function permissionChanges(previous: Permissions, next: Permissions): PermissionChange[] {
  const out: PermissionChange[] = []
  for (const name of ['control', 'clipboard', 'files'] as const) if (previous[name] !== next[name]) out.push({ name, granted: next[name] })
  return out
}

export function samePermissions(a: Permissions, b: Permissions): boolean {
  return a.control === b.control && a.clipboard === b.clipboard && a.files === b.files
}

// ───────────────────────────── transfers ─────────────────────────────

export function transferErrorKey(error: TransferError | null, direction: TransferView['direction']): MessageKey {
  switch (error) {
    case 'not-permitted':
      return 'viewer.files.error.notAllowed'
    case 'no-space':
      return direction === 'upload' ? 'viewer.files.error.noSpace' : 'viewer.files.error.noSpaceLocal'
    case 'too-large':
      return 'viewer.files.error.tooLarge'
    case 'unexpected':
    case 'invalid-name':
    case 'busy':
      return direction === 'upload' ? 'viewer.files.error.rejected' : 'viewer.files.error.generic'
    case 'hash-mismatch':
    case 'size-mismatch':
      return 'viewer.files.error.damaged'
    case 'interrupted':
      return 'viewer.files.error.interrupted'
    case 'not-found':
      return 'viewer.files.error.notFound'
    case 'access-denied':
      return 'viewer.files.error.accessDenied'
    case 'timeout':
      return 'viewer.files.error.timeout'
    case 'io-error':
    case null:
      return 'viewer.files.error.generic'
  }
}

export function countDone(transfers: readonly TransferView[], direction: TransferView['direction']): number {
  return transfers.filter((transfer) => transfer.direction === direction && transfer.status === 'done').length
}
