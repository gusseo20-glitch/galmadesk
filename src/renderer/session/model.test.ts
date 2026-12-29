import { describe, expect, it } from 'vitest'
import { hasMessage } from '@shared/i18n'
import type { ConnectError, PeerIdentity, SessionOutcome, ViewerState } from '@shared/ipc'
import { EndReasonSchema, RejectReasonSchema } from '@shared/protocol'
import {
  claimedName,
  connectErrorKey,
  defaultAuthView,
  describeOutcome,
  identityKey,
  nextWant,
  peerTitle,
  permissionChanges,
  samePermissions,
  screenFor,
  transferErrorKey
} from './model'

const peer: PeerIdentity = { id: '731204968', alias: null, name: 'PC-Andrés', platform: 'win32', appVersion: '0.1.0', fingerprint: null }
const base = { sessionId: 's1', attempt: 1, peer, trust: 'known' as const, viewOnly: false }
const granted = { control: true, clipboard: true, files: true }
const idle = { status: 'idle' as const, attemptsLeft: null, retryAt: null, usedSaved: false }
const awaiting = (over: Partial<Extract<ViewerState, { phase: 'awaiting-auth' }>> = {}): Extract<ViewerState, { phase: 'awaiting-auth' }> => ({
  ...base,
  phase: 'awaiting-auth',
  sas: '123 456',
  offers: { interactive: true, password: true },
  hostDialog: true,
  expiresAt: 60_000,
  password: idle,
  ...over
})

describe('names', () => {
  it('the title is the alias or the grouped id, never the self-reported name', () => {
    expect(peerTitle(peer)).toBe('731 204 968')
    expect(peerTitle({ ...peer, alias: 'Mamá · salón' })).toBe('Mamá · salón')
    expect(peerTitle({ ...peer, alias: '  ' })).toBe('731 204 968')
  })
  it('the claimed name is offered separately unless it adds nothing', () => {
    expect(claimedName(peer)).toBe('PC-Andrés')
    expect(claimedName({ ...peer, name: null })).toBeNull()
    expect(claimedName({ ...peer, alias: 'PC-Andrés' })).toBeNull()
  })
})

describe('screenFor', () => {
  it('requesting -> connecting card, step 2', () => {
    expect(screenFor({ ...base, phase: 'requesting' }, null, null)).toMatchObject({ card: 'connecting', step: 2, live: false, showVideo: false })
  })
  it('awaiting-auth follows the host dialog, the offers and the user choice', () => {
    expect(screenFor(awaiting(), null, null).card).toBe('waiting')
    expect(screenFor(awaiting(), null, 'password').card).toBe('password')
    expect(screenFor(awaiting({ offers: { interactive: true, password: false } }), null, 'password').card).toBe('waiting')
    expect(screenFor(awaiting({ hostDialog: false }), null, null).card).toBe('password')
    expect(screenFor(awaiting({ hostDialog: false }), null, 'waiting').card).toBe('password')
    expect(screenFor(awaiting({ password: { ...idle, status: 'wrong', attemptsLeft: 4 } }), null, null).card).toBe('password')
    expect(defaultAuthView(awaiting({ offers: { interactive: false, password: true } }))).toBe('password')
  })
  it('authorizing keeps the password card; negotiating is step 3', () => {
    expect(screenFor({ ...base, phase: 'authorizing', sas: '1' }, null, null).card).toBe('password')
    expect(screenFor({ ...base, phase: 'negotiating', sas: '1', mode: 'interactive', granted }, { status: 'negotiating', hasVideo: false }, null)).toMatchObject({ card: 'connecting', step: 3 })
  })
  it('connected shows the session only once the connection is open and a frame arrived', () => {
    const state: ViewerState = { ...base, phase: 'connected', sas: '1', mode: 'interactive', granted, connectedAt: 1 }
    expect(screenFor(state, { status: 'verifying', hasVideo: false }, null)).toMatchObject({ card: 'connecting', step: 3, showVideo: false, live: false })
    expect(screenFor(state, { status: 'open', hasVideo: false }, null)).toMatchObject({ card: 'connecting', step: 4, showVideo: true, live: false })
    expect(screenFor(state, { status: 'open', hasVideo: true }, null)).toEqual({ card: null, step: 4, showVideo: true, frozen: false, live: true })
    expect(screenFor(state, null, null).card).toBe('connecting')
  })
  it('reconnecting freezes the frame behind a card', () => {
    const state: ViewerState = { ...base, phase: 'reconnecting', sas: '1', mode: 'password', granted, connectedAt: 1, deadline: 9 }
    expect(screenFor(state, { status: 'reconnecting', hasVideo: true }, null)).toEqual({ card: 'reconnecting', step: 4, showVideo: true, frozen: true, live: false })
  })
  it('ended: a changed identity gets its own blocking dialog', () => {
    const ended = (outcome: SessionOutcome): ViewerState => ({ ...base, phase: 'ended', outcome, connectedAt: null, endedAt: 5, canRetry: true })
    expect(screenFor(ended({ kind: 'ended', reason: 'hangup', by: 'local' }), null, null).card).toBe('ended')
    expect(screenFor(ended({ kind: 'identity-changed', pinnedFingerprint: 'a', presentedFingerprint: 'b', pinnedSince: 1 }), null, null).card).toBe('key-changed')
  })
})

describe('describeOutcome', () => {
  it('covers every reject reason, end reason (both sides) and local failure with existing strings', () => {
    const outcomes: Exclude<SessionOutcome, { kind: 'identity-changed' }>[] = [
      ...RejectReasonSchema.options.map((reason) => ({ kind: 'rejected' as const, reason })),
      ...EndReasonSchema.options.flatMap((reason) => [
        { kind: 'ended' as const, reason, by: 'local' as const },
        { kind: 'ended' as const, reason, by: 'remote' as const }
      ]),
      ...(['peer-offline', 'server-error', 'server-lost', 'no-response', 'unattended-disabled'] as const).map((reason) => ({ kind: 'failed' as const, reason }))
    ]
    for (const outcome of outcomes) {
      const view = describeOutcome(outcome, true)
      expect(view, JSON.stringify(outcome)).toBeDefined()
      expect(hasMessage(view.title), view.title).toBe(true)
      expect(hasMessage(view.body), view.body).toBe(true)
      expect(hasMessage(view.retryLabel)).toBe(true)
    }
  })
  it('words the common endings', () => {
    expect(describeOutcome({ kind: 'ended', reason: 'hangup', by: 'local' }, true)).toMatchObject({ tone: 'neutral', body: 'viewer.ended.byYou', summary: true, retryLabel: 'viewer.ended.reconnect' })
    expect(describeOutcome({ kind: 'ended', reason: 'hangup', by: 'remote' }, true)).toMatchObject({ body: 'viewer.ended.byPeer' })
    expect(describeOutcome({ kind: 'ended', reason: 'connection-lost', by: 'local' }, true)).toMatchObject({ title: 'viewer.lost.title', body: 'viewer.ended.lost', summary: true })
    expect(describeOutcome({ kind: 'rejected', reason: 'declined' }, false)).toMatchObject({ tone: 'danger', title: 'viewer.rejected.title', alert: true })
    expect(describeOutcome({ kind: 'ended', reason: 'security-error', by: 'local' }, true)).toMatchObject({ tone: 'danger', icon: 'shield-alert', summary: false })
    expect(describeOutcome({ kind: 'ended', reason: 'hangup', by: 'local' }, false).summary).toBe(false)
  })
})

describe('retry', () => {
  it('connectErrorKey has a message for every error', () => {
    const errors: ConnectError[] = ['id-invalid', 'id-self', 'no-server', 'server-offline', 'peer-offline', 'rate-limited', 'too-many-sessions', 'blocked', 'not-allowed', 'incoming-disabled', 'busy', 'version', 'declined-recently', 'internal']
    for (const error of errors) expect(hasMessage(connectErrorKey(error)), error).toBe(true)
  })
  it('nextWant remembers how this window got in', () => {
    expect(nextWant('interactive', { ...base, phase: 'requesting' })).toBe('interactive')
    expect(nextWant('password', { ...base, phase: 'requesting' })).toBe('password')
    expect(nextWant('interactive', awaiting())).toBe('interactive')
    expect(nextWant('password', awaiting())).toBe('interactive')
    expect(nextWant('interactive', awaiting({ hostDialog: false }))).toBe('password')
    expect(nextWant('interactive', awaiting({ password: { ...idle, status: 'checking' } }))).toBe('password')
    expect(nextWant('interactive', { ...base, phase: 'authorizing', sas: '1' })).toBe('password')
    expect(nextWant('interactive', { ...base, phase: 'connected', sas: '1', mode: 'password', granted, connectedAt: 1 })).toBe('password')
    expect(nextWant('password', { ...base, phase: 'ended', outcome: { kind: 'ended', reason: 'hangup', by: 'local' }, connectedAt: 1, endedAt: 2, canRetry: true })).toBe('password')
    expect(nextWant('password', { ...base, phase: 'ended', outcome: { kind: 'failed', reason: 'unattended-disabled' }, connectedAt: null, endedAt: 2, canRetry: true })).toBe('interactive')
  })
})

describe('permissions, identity, transfers', () => {
  it('permissionChanges lists what changed', () => {
    expect(permissionChanges(granted, { ...granted, control: false })).toEqual([{ name: 'control', granted: false }])
    expect(permissionChanges({ control: false, clipboard: false, files: false }, granted)).toHaveLength(3)
    expect(permissionChanges(granted, granted)).toEqual([])
    expect(samePermissions(granted, { ...granted })).toBe(true)
    expect(samePermissions(granted, { ...granted, files: false })).toBe(false)
  })
  it('identityKey', () => {
    expect(identityKey('known')).toBe('viewer.info.identity.known')
    expect(identityKey('new')).toBe('viewer.info.identity.new')
    expect(identityKey('key-changed')).toBe('viewer.info.identity.changed')
    expect(identityKey(null)).toBeNull()
  })
  it('transferErrorKey distinguishes the side that is out of space', () => {
    expect(transferErrorKey('no-space', 'upload')).toBe('viewer.files.error.noSpace')
    expect(transferErrorKey('no-space', 'download')).toBe('viewer.files.error.noSpaceLocal')
    for (const error of ['not-permitted', 'unexpected', 'too-large', 'invalid-name', 'busy', 'io-error', 'hash-mismatch', 'size-mismatch', 'interrupted', 'not-found', 'access-denied', 'timeout', null] as const) {
      expect(hasMessage(transferErrorKey(error, 'upload'))).toBe(true)
      expect(hasMessage(transferErrorKey(error, 'download'))).toBe(true)
    }
  })
})
