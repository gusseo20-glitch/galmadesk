import { describe, expect, it } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { KeyedRateLimiter, TokenBucket } from './rate-limiter';
import { clientIp, normalizeIp, rateLimitKey } from './client-ip';

describe('TokenBucket', () => {
  it('allows a burst of `capacity`, then refills at the configured rate', () => {
    const b = new TokenBucket({ capacity: 5, refillPerSec: 2 }, 0);
    for (let i = 0; i < 5; i++) expect(b.tryRemove(1, 0)).toBe(true);
    expect(b.tryRemove(1, 0)).toBe(false);
    expect(b.retryAfterMs(1, 0)).toBe(500);
    expect(b.tryRemove(1, 499)).toBe(false);
    expect(b.tryRemove(1, 500)).toBe(true);
    expect(b.tryRemove(1, 500)).toBe(false);
    // long idle period: never more than capacity
    for (let i = 0; i < 5; i++) expect(b.tryRemove(1, 1_000_000)).toBe(true);
    expect(b.tryRemove(1, 1_000_000)).toBe(false);
  });

  it('denied requests do not consume tokens or create debt; clock going backwards is harmless', () => {
    const b = new TokenBucket({ capacity: 2, refillPerSec: 1 }, 1000);
    expect(b.tryRemove(2, 1000)).toBe(true);
    for (let i = 0; i < 1000; i++) expect(b.tryRemove(1, 1000)).toBe(false);
    expect(b.tryRemove(1, 900)).toBe(false);
    expect(b.tryRemove(1, 2000)).toBe(true);
    expect(b.retryAfterMs(3, 2000)).toBe(Infinity); // cost above capacity can never be served
    expect(b.isFull(10_000)).toBe(true);
  });
});

describe('KeyedRateLimiter', () => {
  it('keys are independent; sweep() forgets refilled keys; memory is bounded', () => {
    let t = 0;
    const lim = new KeyedRateLimiter({ capacity: 2, refillPerSec: 1, maxKeys: 100, now: () => t });
    expect(lim.tryRemove('a')).toBe(true);
    expect(lim.tryRemove('a')).toBe(true);
    expect(lim.tryRemove('a')).toBe(false);
    expect(lim.retryAfterMs('a')).toBe(1000);
    expect(lim.tryRemove('b')).toBe(true);
    expect(lim.size).toBe(2);
    t = 5000;
    expect(lim.sweep()).toBe(2);
    expect(lim.size).toBe(0);
    for (let i = 0; i < 1000; i++) lim.tryRemove(`flood-${i}`);
    expect(lim.size).toBeLessThanOrEqual(100);
  });
});

const req = (remoteAddress: string, xff?: string | string[]): IncomingMessage =>
  ({ socket: { remoteAddress }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } }) as unknown as IncomingMessage;

describe('clientIp (X-Forwarded-For with a trusted hop count)', () => {
  it('trustedHops = 0 ignores the header completely', () => {
    expect(clientIp(req('::ffff:198.51.100.7', '1.2.3.4'), 0)).toBe('198.51.100.7');
  });
  it('takes the n-th entry from the right, never the spoofable left side', () => {
    expect(clientIp(req('10.0.0.2', '203.0.113.5'), 1)).toBe('203.0.113.5');
    expect(clientIp(req('10.0.0.2', '6.6.6.6, 203.0.113.5'), 1)).toBe('203.0.113.5'); // "6.6.6.6" was sent by the client
    expect(clientIp(req('10.0.0.2', '6.6.6.6, 203.0.113.5, 10.0.0.1'), 2)).toBe('203.0.113.5');
    expect(clientIp(req('10.0.0.2', ['6.6.6.6', '203.0.113.5']), 1)).toBe('203.0.113.5');
  });
  it('falls back to the socket address when the header is missing, too short or garbage', () => {
    expect(clientIp(req('10.0.0.2'), 1)).toBe('10.0.0.2');
    expect(clientIp(req('10.0.0.2', '203.0.113.5'), 2)).toBe('10.0.0.2');
    expect(clientIp(req('10.0.0.2', 'unknown'), 1)).toBe('10.0.0.2');
    expect(clientIp(req('10.0.0.2', '<script>'), 1)).toBe('10.0.0.2');
  });
  it('accepts ports and brackets some proxies add', () => {
    expect(clientIp(req('10.0.0.2', '203.0.113.5:51234'), 1)).toBe('203.0.113.5');
    expect(clientIp(req('10.0.0.2', '[2001:db8::1]:443'), 1)).toBe('2001:db8::1');
    expect(clientIp(req('10.0.0.2', '2001:DB8::1'), 1)).toBe('2001:db8::1');
  });
});

describe('rateLimitKey', () => {
  it('IPv4 as is, IPv4-mapped unwrapped, IPv6 grouped by /64', () => {
    expect(rateLimitKey('198.51.100.7')).toBe('198.51.100.7');
    expect(rateLimitKey('::ffff:198.51.100.7')).toBe('198.51.100.7');
    expect(rateLimitKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:0db8:0001:0002:ffff::')).toBe('2001:db8:1:2::/64');
    expect(rateLimitKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(rateLimitKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(rateLimitKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    expect(normalizeIp(' 2001:DB8::1 ')).toBe('2001:db8::1');
  });
});
