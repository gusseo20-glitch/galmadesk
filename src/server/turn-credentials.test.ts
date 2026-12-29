import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { iceServersFor, turnCredentials } from './turn-credentials';

describe('coturn REST API credentials', () => {
  it('username = expiry:userId, credential = base64(HMAC-SHA1(secret, username))', () => {
    const c = turnCredentials('north', '123456789', 3600, 1_700_000_000_000);
    expect(c.username).toBe('1700003600:123456789');
    expect(c.expiresAt).toBe(1_700_003_600);
    expect(c.credential).toBe(createHmac('sha1', 'north').update('1700003600:123456789').digest('base64'));
    expect(c.credential).toMatch(/^[A-Za-z0-9+/]{27}=$/); // 20 bytes -> 28 base64 chars
    console.log('example:', JSON.stringify(c));
  });

  it('known answer computed independently: printf 1700003600:123456789 | openssl dgst -sha1 -hmac north -binary | base64', () => {
    expect(turnCredentials('north', '123456789', 3600, 1_700_000_000_000).credential).toBe('7weQw0kBEyjXYqF9N9xZljRuBfU=');
  });

  it('rejects user ids that could confuse the timestamp separator, and bad secrets', () => {
    expect(() => turnCredentials('s', 'a:b')).toThrow();
    expect(() => turnCredentials('s', '')).toThrow();
    expect(() => turnCredentials('', 'a')).toThrow();
    expect(() => turnCredentials('a\nb', 'a')).toThrow();
  });

  it('iceServers JSON shape for RTCPeerConnection', () => {
    const r = iceServersFor({
      secret: 'north', stunUrls: ['stun:turn.example.org:3478'],
      turnUrls: ['turn:turn.example.org:3478?transport=udp', 'turn:turn.example.org:3478?transport=tcp', 'turns:turn.example.org:5349?transport=tcp'],
    }, '123456789', 1_700_000_000_000);
    expect(r.iceServers).toHaveLength(2);
    expect(r.iceServers[0]).toEqual({ urls: ['stun:turn.example.org:3478'] });
    expect(r.iceServers[1]).toMatchObject({ username: '1700003600:123456789' });
    expect(r.iceServers[1]!.urls).toHaveLength(3);
    console.log(JSON.stringify(r, null, 2));
  });
});
