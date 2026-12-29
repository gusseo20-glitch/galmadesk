import { describe, expect, it } from 'vitest'
import { createT, type MessageKey } from '@shared/i18n'
import type { ConnectError } from '@shared/ipc'
import { connectErrorKey } from './connect-errors'

const ALL: Record<ConnectError, true> = {
  'id-invalid': true,
  'id-self': true,
  'no-server': true,
  'server-offline': true,
  'peer-offline': true,
  'rate-limited': true,
  'too-many-sessions': true,
  blocked: true,
  'not-allowed': true,
  'incoming-disabled': true,
  busy: true,
  version: true,
  'declined-recently': true,
  internal: true
}

describe('connectErrorKey', () => {
  it('has a sentence in both languages for every way a connection can be refused', () => {
    for (const lang of ['es', 'en'] as const) {
      const t = createT(lang)
      for (const error of Object.keys(ALL) as ConnectError[]) {
        for (const known of [true, false]) {
          const key: MessageKey = connectErrorKey(error, known)
          const text = t(key)
          expect(text, `${lang} ${error}`).not.toBe(key)
          expect(text.length).toBeGreaterThan(10)
        }
      }
    }
  })

  it('tells a known device that is offline from an id nobody has', () => {
    expect(connectErrorKey('peer-offline', true)).toBe('errors.peerOffline')
    expect(connectErrorKey('peer-offline', false)).toBe('errors.idNotFound')
  })

  it('does not reveal whether this device is blocked or simply not on the allowlist', () => {
    expect(connectErrorKey('blocked', true)).toBe(connectErrorKey('not-allowed', true))
  })
})
