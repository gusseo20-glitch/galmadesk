// Server behaviour added on top of the research prototype: ICE configuration variants, presence
// rate limits (changelog A3), Origin refusal (A10), connection caps, and what reaches the log.
import { afterEach, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type WebSocket from 'ws';
import { generateIdentity } from '@core/identity';
import { b64u } from '@core/encoding';
import { SERVER_LIMITS } from '@shared/constants';
import { JsonFileRegistry } from './registry-store';
import { createSignalingServer, type SignalingServer, type SignalingServerOptions } from './server';
import { TestClient, newSid } from './test-client';

const NAME = 'signal.example.com';
let server: SignalingServer | undefined;
let dir: string | undefined;
const sockets: WebSocket[] = [];

async function start(over: Partial<SignalingServerOptions> = {}): Promise<{ url: string; port: number; server: SignalingServer }> {
  dir = mkdtempSync(join(tmpdir(), 'galmadesk-limits-'));
  server = createSignalingServer({ store: new JsonFileRegistry({ path: join(dir, 'registry.json'), debounceMs: 1, fsync: false }), serverNames: [NAME], ...over });
  const { port } = await server.listen(0, '127.0.0.1');
  return { url: `ws://127.0.0.1:${port}/ws`, port, server };
}

const client = (url: string, opts: WebSocket.ClientOptions = {}): TestClient => new TestClient(url, opts, sockets);

/** Distinct, syntactically valid device ids that are not registered. */
const ids = (count: number, from = 0): string[] => Array.from({ length: count }, (_, i) => String(200_000_000 + from + i));

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await server?.close(200);
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('server name binding', () => {
  it('several configured names: each is accepted (case-insensitively configured), anything else is refused, the Host header is ignored', async () => {
    const { url } = await start({ serverNames: ['Signal.Example.com', 'alt.example.com:8443'] });
    const identity = generateIdentity();
    expect((await client(url).register(identity, 'signal.example.com')).t).toBe('registered');
    expect((await client(url).register(generateIdentity(), 'alt.example.com:8443')).t).toBe('registered');
    // the Host header the client dialled (127.0.0.1:port) is NOT a name of this server
    const host = new URL(url).host;
    const wrong = client(url);
    expect(await wrong.register(generateIdentity(), host)).toEqual({ t: 'error', code: 'bad-server-name' });
    expect((await wrong.closed).code).toBe(1008);
    // a signature made for another name does not verify under a configured one
    const forwarded = client(url);
    expect(await forwarded.register(generateIdentity(), 'signal.example.com', {}, 'evil.example.net')).toEqual({ t: 'error', code: 'bad-signature' });
    expect((await forwarded.closed).code).toBe(1008);
  });

  it('Host fallback: only the Host header of that connection, lower case; a connection without usable Host cannot register', async () => {
    const { url, port } = await start({ serverNames: [] });
    const viaHeader = client(url, { headers: { host: 'Desk.Local:4000' } });
    expect((await viaHeader.register(generateIdentity(), 'desk.local:4000')).t).toBe('registered');
    const other = client(url, { headers: { host: 'desk.local:4000' } });
    expect(await other.register(generateIdentity(), `127.0.0.1:${port}`)).toEqual({ t: 'error', code: 'bad-server-name' });
    expect((await other.closed).code).toBe(1008);
  });
});

describe('ICE servers', () => {
  it('none configured: an empty list that never expires', async () => {
    const { url } = await start();
    const c = client(url);
    expect(await c.register(generateIdentity(), NAME)).toMatchObject({ t: 'registered', iceServers: [], iceTtlSec: 0 });
    c.send({ t: 'ice-refresh' });
    expect(await c.next((m) => m.t === 'ice')).toEqual({ t: 'ice', iceServers: [], iceTtlSec: 0 });
  });

  it('STUN only: URLs without credentials, no secret needed, iceTtlSec 0', async () => {
    const { url } = await start({ ice: { stunUrls: ['stun:turn.example.com:3478', 'stun:turn2.example.com:3478'] } });
    const c = client(url);
    const registered = await c.register(generateIdentity(), NAME);
    expect(registered).toMatchObject({ iceServers: [{ urls: ['stun:turn.example.com:3478', 'stun:turn2.example.com:3478'] }], iceTtlSec: 0 });
    c.send({ t: 'ice-refresh' });
    expect(await c.next((m) => m.t === 'ice')).toEqual({ t: 'ice', iceServers: registered.iceServers, iceTtlSec: 0 });
    expect(c.invalid).toEqual([]);
  });

  it('TURN: username "<expiry>:<id>", credential base64(HMAC-SHA1(secret, username)); ice-refresh issues a later expiry', async () => {
    let now = 1_800_000_000_000;
    const { url } = await start({
      ice: { stunUrls: ['stun:turn.example.com:3478'], turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp'], turnSecret: 'north', ttlSec: 600 },
      wallClock: () => now,
    });
    const c = client(url);
    const registered = await c.register(generateIdentity(), NAME);
    expect(registered.iceTtlSec).toBe(600);
    expect(registered.iceServers).toHaveLength(2);
    expect(registered.iceServers[0]).toEqual({ urls: ['stun:turn.example.com:3478'] });
    const turn = registered.iceServers[1];
    expect(turn.urls).toEqual(['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp']);
    expect(turn.username).toBe(`${1_800_000_000 + 600}:${registered.id}`);
    expect(turn.credential).toBe(createHmac('sha1', 'north').update(turn.username).digest('base64'));

    now += 400_000;
    c.send({ t: 'ice-refresh' });
    const ice = await c.next((m) => m.t === 'ice');
    expect(ice.iceTtlSec).toBe(600);
    expect(ice.iceServers[1].username).toBe(`${1_800_000_400 + 600}:${registered.id}`);
    expect(ice.iceServers[1].credential).toBe(createHmac('sha1', 'north').update(ice.iceServers[1].username).digest('base64'));
    expect(ice.iceServers[1].credential).not.toBe(turn.credential);
    expect(c.invalid).toEqual([]);
  });

  it('ice-refresh before registration is refused and closes the connection', async () => {
    const { url } = await start({ ice: { turnUrls: ['turn:turn.example.com:3478'], turnSecret: 'north' } });
    const c = client(url);
    await c.next((m) => m.t === 'hello');
    c.send({ t: 'ice-refresh' });
    expect(await c.next((m) => m.t === 'error')).toEqual({ t: 'error', code: 'bad-message' });
    expect((await c.closed).code).toBe(1008);
  });

  it('an unusable ICE configuration is refused when the server is created', () => {
    const store = (): JsonFileRegistry => new JsonFileRegistry({ path: join(tmpdir(), 'galmadesk-never-written.json'), debounceMs: 1, fsync: false });
    expect(() => createSignalingServer({ store: store(), ice: { turnUrls: ['turn:turn.example.com:3478'] } })).toThrow(/secret/);
    expect(() => createSignalingServer({ store: store(), ice: { stunUrls: ['https://example.com'] } })).toThrow(/STUN/);
  });
});

describe('presence limits (changelog A3)', () => {
  it('defaults come from the shared constants', () => {
    expect(SERVER_LIMITS.presenceSubsPerMinute).toBe(6);
    expect(SERVER_LIMITS.presenceNewIdsPerHour).toBe(2000);
  });

  it('frames per connection: the one over the limit gets rate-limited with retryAfterMs and the previous set stays in force', async () => {
    const { url } = await start({ presenceSubRate: { capacity: 3, refillPerSec: 0.001 } });
    const watcher = client(url);
    await watcher.register(generateIdentity(), NAME);
    const target = generateIdentity();
    const first = client(url);
    const targetId = (await first.register(target, NAME)).id as string;

    watcher.send({ t: 'presence-sub', ids: [targetId] });
    expect(await watcher.next((m) => m.t === 'presence')).toEqual({ t: 'presence', id: targetId, online: true });
    watcher.send({ t: 'presence-sub', ids: [targetId] });
    watcher.send({ t: 'presence-sub', ids: [targetId] });
    await watcher.sync();
    watcher.inbox.length = 0;
    // the fourth frame would clear the subscription -- it is refused instead
    watcher.send({ t: 'presence-sub', ids: [] });
    const error = await watcher.next((m) => m.t === 'error');
    expect(error.code).toBe('rate-limited');
    expect(error.retryAfterMs).toBeGreaterThan(0);
    first.ws.close();
    expect(await watcher.next((m) => m.t === 'presence')).toEqual({ t: 'presence', id: targetId, online: false });
    expect(watcher.ws.readyState).toBe(watcher.ws.OPEN);
    expect(watcher.invalid).toEqual([]);
  });

  it('new ids per identity: ids subscribed before are free, also after a reconnect; never-seen ids over the budget are refused', async () => {
    const { url } = await start({ presenceSubRate: { capacity: 100, refillPerSec: 1 }, presenceNewIdRate: { capacity: 10, refillPerSec: 0.0001 }, connectRate: { capacity: 100, refillPerSec: 100 } });
    const identity = generateIdentity();
    const a = client(url);
    await a.register(identity, NAME);
    a.send({ t: 'presence-sub', ids: ids(8) });
    a.send({ t: 'presence-sub', ids: ids(8) }); // same list again: costs nothing
    a.send({ t: 'presence-sub', ids: [...ids(8), ...ids(2, 8)] }); // 2 new -> 10 used
    await a.sync();
    expect(a.inbox.filter((m) => m.t === 'error')).toEqual([]);
    a.send({ t: 'presence-sub', ids: ids(1, 100) });
    expect(await a.next((m) => m.t === 'error')).toMatchObject({ code: 'rate-limited' });

    // a reconnect of the same identity neither resets the budget nor charges the known ids again
    const b = client(url);
    await b.register(identity, NAME);
    b.send({ t: 'presence-sub', ids: ids(10) });
    await b.sync();
    expect(b.inbox.filter((m) => m.t === 'error')).toEqual([]);
    b.send({ t: 'presence-sub', ids: ids(1, 200) });
    const refused = await b.next((m) => m.t === 'error');
    expect(refused).toMatchObject({ code: 'rate-limited' });
    expect(refused.retryAfterMs).toBeLessThanOrEqual(86_400_000);
    expect(b.invalid).toEqual([]);
  });

  it('new ids per client address: fresh identities from one address share one budget; another address has its own', async () => {
    const { url } = await start({ trustedProxyHops: 1, presenceNewIdRate: { capacity: 10, refillPerSec: 0.0001 }, connectRate: { capacity: 100, refillPerSec: 100 } });
    const from = (ip: string): TestClient => client(url, { headers: { 'x-forwarded-for': ip } });
    const one = from('203.0.113.5');
    await one.register(generateIdentity(), NAME);
    one.send({ t: 'presence-sub', ids: ids(6) });
    await one.sync();
    expect(one.inbox.filter((m) => m.t === 'error')).toEqual([]);

    const two = from('203.0.113.5');
    await two.register(generateIdentity(), NAME);
    two.send({ t: 'presence-sub', ids: ids(6, 50) }); // 6 + 6 > 10 for this address
    expect(await two.next((m) => m.t === 'error')).toMatchObject({ code: 'rate-limited' });
    two.send({ t: 'presence-sub', ids: ids(4, 50) }); // the refusal used up nothing: 6 + 4 fits
    await two.sync();
    expect(two.inbox.filter((m) => m.t === 'error')).toEqual([]);

    const elsewhere = from('203.0.113.6');
    await elsewhere.register(generateIdentity(), NAME);
    elsewhere.send({ t: 'presence-sub', ids: ids(10, 300) });
    await elsewhere.sync();
    expect(elsewhere.inbox.filter((m) => m.t === 'error')).toEqual([]);
  });

  it('more than 500 ids in one frame is a schema violation; unknown and offline ids are indistinguishable', async () => {
    const { url } = await start();
    const c = client(url);
    await c.register(generateIdentity(), NAME);
    c.send({ t: 'presence-sub', ids: ids(501) });
    expect(await c.next((m) => m.t === 'error')).toEqual({ t: 'error', code: 'bad-message' });
    c.send({ t: 'presence-sub', ids: ids(500) });
    await c.sync();
    expect(c.inbox).toEqual([]); // nothing at all for ids that are not connected (or do not exist)
  });
});

describe('Origin refusal (changelog A10)', () => {
  it('an upgrade that carries an Origin header is answered with 403, whatever the origin; without it the upgrade succeeds', async () => {
    const { url, server: s } = await start();
    for (const origin of ['https://evil.example.net', `http://127.0.0.1`, 'null', 'app://galmadesk']) {
      const browser = client(url, { headers: { Origin: origin } });
      expect(await browser.opened, origin).toBe('Unexpected server response: 403');
    }
    expect(s.stats().connections).toBe(0);
    const native = client(url);
    expect(await native.opened).toBe('open');
    expect((await native.next()).t).toBe('hello');
  });
});

describe('caps', () => {
  it('connections per client address: the one over the cap gets 429; closing one frees a slot; other addresses are unaffected', async () => {
    const { url } = await start({ maxConnectionsPerIp: 2, trustedProxyHops: 1, connectRate: { capacity: 100, refillPerSec: 100 } });
    const from = (ip: string): TestClient => client(url, { headers: { 'x-forwarded-for': ip } });
    const a = from('198.51.100.7');
    const b = from('198.51.100.7');
    expect(await a.opened).toBe('open');
    expect(await b.opened).toBe('open');
    expect(await from('198.51.100.7').opened).toBe('Unexpected server response: 429');
    expect(await from('198.51.100.8').opened).toBe('open');
    a.ws.close();
    await a.closed;
    await b.sync();
    expect(await from('198.51.100.7').opened).toBe('open');
  });

  it('IPv6 clients are counted per /64', async () => {
    const { url } = await start({ maxConnectionsPerIp: 1, trustedProxyHops: 1, connectRate: { capacity: 100, refillPerSec: 100 } });
    const from = (ip: string): TestClient => client(url, { headers: { 'x-forwarded-for': ip } });
    expect(await from('2001:db8:1:2::1').opened).toBe('open');
    expect(await from('2001:db8:1:2:ffff::9').opened).toBe('Unexpected server response: 429');
    expect(await from('2001:db8:1:3::1').opened).toBe('open');
  });

  it('total connections: 503 with Retry-After above the cap', async () => {
    const { url } = await start({ maxConnections: 1 });
    expect(await client(url).opened).toBe('open');
    expect(await client(url).opened).toBe('Unexpected server response: 503');
  });

  it('new identities per address: refused with rate-limited + retryAfterMs and close 1013; the key gets no id', async () => {
    const { url, server: s } = await start({ newDeviceRate: { capacity: 2, refillPerSec: 0.0001 } });
    const known = generateIdentity();
    expect((await client(url).register(known, NAME)).t).toBe('registered');
    expect((await client(url).register(generateIdentity(), NAME)).t).toBe('registered');
    const third = client(url);
    const refused = await third.register(generateIdentity(), NAME);
    expect(refused).toMatchObject({ t: 'error', code: 'rate-limited' });
    expect(refused.retryAfterMs).toBeGreaterThan(0);
    expect(refused.retryAfterMs).toBeLessThanOrEqual(86_400_000);
    expect((await third.closed).code).toBe(1013);
    expect(s.stats().online).toBe(2);
    // a key that already has an id is not a new identity
    expect((await client(url).register(known, NAME)).t).toBe('registered');
  });

  it('connect-request: 10 per minute per sender by default; other message types are not counted; another sender has its own budget', async () => {
    const { url } = await start({ messageRate: { capacity: 1000, refillPerSec: 1000 } });
    const a = client(url);
    const b = client(url);
    const c = client(url);
    await a.register(generateIdentity(), NAME);
    const bId = (await b.register(generateIdentity(), NAME)).id as string;
    await c.register(generateIdentity(), NAME);
    for (let i = 0; i < SERVER_LIMITS.connectRequestsPerMinute + 3; i++) a.send({ t: 'relay', to: bId, sid: newSid(), msg: { t: 'connect-request' } });
    for (let i = 0; i < 20; i++) a.send({ t: 'relay', to: bId, sid: newSid(), msg: { t: 'ice' } });
    c.send({ t: 'relay', to: bId, sid: newSid(), msg: { t: 'connect-request' } });
    await a.sync();
    await c.sync();
    await b.sync();
    expect(a.inbox.filter((m) => m.t === 'relay-error').map((m) => m.code)).toEqual(['rate-limited', 'rate-limited', 'rate-limited']);
    expect(c.inbox.filter((m) => m.t === 'relay-error')).toEqual([]);
    const received = b.inbox.filter((m) => m.t === 'relay');
    expect(received.filter((m) => m.msg.t === 'connect-request')).toHaveLength(SERVER_LIMITS.connectRequestsPerMinute + 1);
    expect(received.filter((m) => m.msg.t === 'ice')).toHaveLength(20);
  });

  it('connect-request: the hourly budget applies on top of the minute budget', async () => {
    const { url } = await start({ connectRequestMinuteRate: { capacity: 100, refillPerSec: 100 }, connectRequestHourRate: { capacity: 4, refillPerSec: 0.0001 } });
    const a = client(url);
    const b = client(url);
    await a.register(generateIdentity(), NAME);
    const bId = (await b.register(generateIdentity(), NAME)).id as string;
    for (let i = 0; i < 6; i++) a.send({ t: 'relay', to: bId, sid: newSid(), msg: { t: 'connect-request' } });
    await a.sync();
    expect(a.inbox.filter((m) => m.t === 'relay-error').map((m) => m.code)).toEqual(['rate-limited', 'rate-limited']);
  });
});

describe('frames', () => {
  it('malformed frames: not JSON, binary, unknown type, extra fields, wrong field types -> bad-message; the connection closes after the tolerated number', async () => {
    const { url } = await start({ maxInvalidFrames: 5 });
    const c = client(url);
    const self = (await c.register(generateIdentity(), NAME)).id as string;
    const bad: (string | Buffer)[] = [
      '{not json',
      Buffer.from([1, 2, 3]),
      JSON.stringify({ t: 'shutdown' }),
      JSON.stringify({ t: 'ping', extra: 1 }),
      JSON.stringify({ t: 'relay', to: self, sid: 'short', msg: { t: 'x' } }),
    ];
    for (const frame of bad) c.ws.send(frame, { binary: typeof frame !== 'string' });
    await c.sync();
    expect(c.inbox.filter((m) => m.t === 'error')).toEqual(Array(5).fill({ t: 'error', code: 'bad-message' }));
    expect(c.ws.readyState).toBe(c.ws.OPEN);
    c.ws.send('[]');
    expect((await c.closed).code).toBe(1008);
  });

  it('oversized frame: 65 536 bytes pass the transport, one more byte closes with 1009', async () => {
    const { url } = await start();
    const c = client(url);
    await c.register(generateIdentity(), NAME);
    const frame = (bytes: number): string => {
      const head = JSON.stringify({ t: 'relay', to: '100000001', sid: newSid(), msg: { t: 'x', pad: '' } });
      return head.replace('"pad":""', `"pad":"${'a'.repeat(bytes - head.length)}"`);
    };
    c.ws.send(frame(65_536));
    // forwarded it would exceed the frame limit: reported, connection stays
    expect((await c.next((m) => m.t === 'relay-error')).code).toMatch(/^(offline|too-large)$/);
    c.ws.send(frame(65_537));
    expect((await c.closed).code).toBe(1009);
  });

  it('too-large: a frame that fits on the way in but not once `from` and `fromPub` are added is reported, not forwarded', async () => {
    const { url } = await start();
    const a = client(url);
    const b = client(url);
    await a.register(generateIdentity(), NAME);
    const bId = (await b.register(generateIdentity(), NAME)).id as string;
    const sid = newSid();
    const head = JSON.stringify({ t: 'relay', to: bId, sid, msg: { t: 'x', pad: '' } });
    a.ws.send(head.replace('"pad":""', `"pad":"${'a'.repeat(65_536 - head.length)}"`));
    expect(await a.next((m) => m.t === 'relay-error')).toEqual({ t: 'relay-error', sid, code: 'too-large' });
    // a frame of the size clients are told to respect (65 280) always fits
    const sid2 = newSid();
    const head2 = JSON.stringify({ t: 'relay', to: bId, sid: sid2, msg: { t: 'x', pad: '' } });
    a.ws.send(head2.replace('"pad":""', `"pad":"${'a'.repeat(65_280 - head2.length)}"`));
    expect((await b.next((m) => m.t === 'relay')).sid).toBe(sid2);
    expect(b.inbox.filter((m) => m.t === 'relay')).toEqual([]);
  });
});

describe('replaced connection', () => {
  it('the older socket gets `replaced` + close 4001; relays reach only the new one; closing the old one does not take the device offline', async () => {
    const { url, server: s } = await start();
    const identity = generateIdentity();
    const old = client(url);
    const id = (await old.register(identity, NAME)).id as string;
    const watcher = client(url);
    await watcher.register(generateIdentity(), NAME);
    watcher.send({ t: 'presence-sub', ids: [id] });
    expect(await watcher.next((m) => m.t === 'presence')).toEqual({ t: 'presence', id, online: true });

    const fresh = client(url);
    expect((await fresh.register(identity, NAME)).id).toBe(id);
    expect(await old.next((m) => m.t === 'replaced')).toEqual({ t: 'replaced' });
    expect((await old.closed).code).toBe(4001);

    const sid = newSid();
    watcher.send({ t: 'relay', to: id, sid, msg: { t: 'connect-request' } });
    expect(await fresh.next((m) => m.t === 'relay')).toMatchObject({ sid, fromPub: expect.any(String) });
    await watcher.sync();
    expect(watcher.inbox.filter((m) => m.t === 'presence')).toEqual([]); // no offline/online flicker
    expect(s.stats().online).toBe(2);
    expect(old.inbox.filter((m) => m.t === 'relay')).toEqual([]);
  });
});

describe('what reaches the log', () => {
  it('event names, ids, addresses, types and sizes -- never payloads, keys, signatures, nonces or TURN credentials', async () => {
    const lines: string[] = [];
    const { url } = await start({
      ice: { turnUrls: ['turn:turn.example.com:3478'], turnSecret: 'log-test-secret' },
      log: (level, msg, extra) => lines.push(JSON.stringify({ level, msg, ...extra })),
    });
    const identityA = generateIdentity();
    const a = client(url);
    const b = client(url);
    const registered = await a.register(identityA, NAME);
    const bRegistered = await b.register(generateIdentity(), NAME);
    const marker = 'PAYLOAD-MARKER-9f3c';
    a.send({ t: 'relay', to: bRegistered.id, sid: newSid(), msg: { t: 'offer', sdp: marker } });
    const relayed = await b.next((m) => m.t === 'relay');
    a.ws.send(`{"broken": "${marker}"`);
    a.send({ t: 'presence-sub', ids: [bRegistered.id] });
    a.send({ t: 'ice-refresh' });
    await a.sync();

    const text = lines.join('\n');
    expect(lines.length).toBeGreaterThan(3);
    expect(text).toContain('"msg":"relay"');
    expect(text).toContain('"type":"offer"');
    expect(text).toContain(`"from":"${registered.id}"`);
    for (const secret of [marker, b64u(identityA.publicKey), relayed.fromPub, registered.iceServers[0].credential, 'log-test-secret']) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/"(sig|pub|fromPub|serverNonce|credential|sdp|secret)"/);
  });
});
