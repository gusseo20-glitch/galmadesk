import { describe, expect, it } from 'vitest'
import { ICE_URL_MAX } from '@shared/constants'
import { buildIceServer } from './Network'

describe('buildIceServer', () => {
  it('accepts a STUN url without credentials and drops any that were typed', () => {
    expect(buildIceServer(' stun:stun.example:3478 ', 'user', 'secret')).toEqual({ ok: true, server: { urls: ['stun:stun.example:3478'] } })
    expect(buildIceServer('stuns:stun.example:5349', '', '')).toEqual({ ok: true, server: { urls: ['stuns:stun.example:5349'] } })
  })

  it('requires user and password for TURN', () => {
    expect(buildIceServer('turn:turn.example:3478', '', '')).toEqual({ ok: false, error: 'credentials' })
    expect(buildIceServer('turns:turn.example:5349', 'galma', '')).toEqual({ ok: false, error: 'credentials' })
    expect(buildIceServer('turn:turn.example:3478?transport=tcp', ' galma ', ' pass ')).toEqual({ ok: true, server: { urls: ['turn:turn.example:3478?transport=tcp'], username: 'galma', credential: ' pass ' } })
  })

  it('refuses anything that is not a stun/turn url', () => {
    for (const url of ['', 'stun.example:3478', 'https://stun.example', 'turn:', 'stun:a b', `stun:${'a'.repeat(ICE_URL_MAX)}`]) {
      expect(buildIceServer(url, 'u', 'p'), url).toEqual({ ok: false, error: 'url' })
    }
  })
})
