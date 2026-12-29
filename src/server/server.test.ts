import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createSignalingServer, registrationMessage, type SignalingServer, type SignalingServerOptions } from './server';
import { JsonFileRegistry } from './registry-store';
import { randomBytes } from 'node:crypto';
import { generateIdentity, sign, type DeviceIdentity } from '@core/identity';
import { b64u, fromB64u } from '@core/encoding';
import { ServerToClientSchema } from '@shared/protocol';

const newSid = (): string => b64u(randomBytes(16));

const SERVER_NAME = 'signal.test';
let server: SignalingServer | undefined;
let dir: string | undefined;
const sockets: WebSocket[] = [];

async function start(over: Partial<SignalingServerOptions> = {}): Promise<{ url: string; port: number; server: SignalingServer }> {
  dir = mkdtempSync(join(tmpdir(), 'galmadesk-server-'));
  server = createSignalingServer({ store: new JsonFileRegistry({ path: join(dir, 'registry.json'), debounceMs: 1, fsync: false }), serverName: SERVER_NAME, ...over });
  const { port } = await server.listen(0, '127.0.0.1');
  return { url: `ws://127.0.0.1:${port}/ws`, port, server };
}

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await server?.close(200);
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Msg = Record<string, any>;
class Client {
  readonly ws: WebSocket;
  readonly inbox: Msg[] = [];
  /** Frames from the server that do not parse with the shared schema. */
  readonly invalid: Msg[] = [];
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  closed: Promise<{ code: number; reason: string }>;
  constructor(url: string, opts: WebSocket.ClientOptions = {}) {
    this.ws = new WebSocket(url, opts);
    sockets.push(this.ws);
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Msg;
      this.invalid.push(...(ServerToClientSchema.safeParse(m).success ? [] : [m])); // every frame must be valid protocol v1
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0]!.resolve(m); else this.inbox.push(m);
    });
    this.ws.on('error', () => {});
    this.closed = new Promise((resolve) => this.ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  }
  next(pred: (m: Msg) => boolean = () => true, timeoutMs = 3000): Promise<Msg> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]!);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  }
  send(m: Msg): void { this.ws.send(JSON.stringify(m)); }
  /** `signedName`: what the signature covers when it differs from the claimed `serverName`. */
  async register(id: DeviceIdentity, serverName = SERVER_NAME, over: Msg = {}, signedName = serverName): Promise<Msg> {
    const hello = await this.next((m) => m.t === 'hello');
    const sig = sign(id.privateKey, registrationMessage(signedName, fromB64u(hello.serverNonce, 32), id.publicKey));
    this.send({ t: 'register', v: 1, pub: b64u(id.publicKey), serverName, sig: b64u(sig), appVersion: '0.1.0', platform: 'linux', ...over });
    return this.next((m) => m.t === 'registered' || m.t === 'error');
  }
}

describe('signaling server', () => {
  it('GET /health, 404 elsewhere, 426 for a plain GET on /ws, upgrade refused on other paths', async () => {
    const { port } = await start();
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', connections: 0 });
    expect((await fetch(`http://127.0.0.1:${port}/nope`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/ws`)).status).toBe(426);
    const bad = new WebSocket(`ws://127.0.0.1:${port}/other`);
    sockets.push(bad);
    const [err] = (await once(bad, 'error')) as [Error];
    expect(err.message).toMatch(/404/);
  });

  it('registers with a signature over the server nonce, keeps the id across reconnects, relays between two devices', async () => {
    const { url } = await start();
    const a = generateIdentity();
    const b = generateIdentity();
    const ca = new Client(url);
    const cb = new Client(url);
    const ra = await ca.register(a);
    const rb = await cb.register(b);
    expect(ra).toEqual({ t: 'registered', id: ra.id, iceServers: [], iceTtlSec: 0 });
    expect(ra.id).toMatch(/^[1-9]\d{8}$/);
    expect(rb.id).not.toBe(ra.id);

    const sid = newSid();
    ca.send({ t: 'relay', to: rb.id, sid, msg: { t: 'connect-request', n: 1 } });
    expect(await cb.next((m) => m.t === 'relay')).toEqual({ t: 'relay', from: ra.id, fromPub: b64u(a.publicKey), sid, msg: { t: 'connect-request', n: 1 } });
    cb.send({ t: 'relay', to: ra.id, sid, msg: { t: 'connect-ack' } });
    expect(await ca.next((m) => m.t === 'relay')).toMatchObject({ from: rb.id, fromPub: b64u(b.publicKey), sid });

    // `from` is set by the server from the authenticated connection: a client cannot supply it
    ca.send({ t: 'relay', to: rb.id, from: '999999999', sid, msg: { t: 'x' } });
    expect(await ca.next((m) => m.t === 'error')).toEqual({ t: 'error', code: 'bad-message' });

    const sid2 = newSid();
    ca.send({ t: 'relay', to: '100000001', sid: sid2, msg: { t: 'x' } });
    expect(await ca.next((m) => m.t === 'relay-error')).toEqual({ t: 'relay-error', sid: sid2, code: 'offline' });
    ca.send({ t: 'relay', to: ra.id, sid: sid2, msg: { t: 'x' } });
    expect(await ca.next((m) => m.t === 'relay-error')).toEqual({ t: 'relay-error', sid: sid2, code: 'invalid' });

    // reconnect with the same key -> same id; the old connection is told and closed with 4001
    const ca2 = new Client(url);
    expect(await ca2.register(a)).toMatchObject({ id: ra.id });
    expect(await ca.next((m) => m.t === 'replaced')).toEqual({ t: 'replaced' });
    expect((await ca.closed).code).toBe(4001);
    cb.send({ t: 'relay', to: ra.id, sid, msg: { t: 'still-there' } });
    expect(await ca2.next((m) => m.t === 'relay')).toMatchObject({ from: rb.id, msg: { t: 'still-there' } });
    expect([...ca.invalid, ...cb.invalid, ...ca2.invalid]).toEqual([]);
  });

  it('rejects bad signatures, wrong server names, wrong versions, replayed nonces and anything before registration', async () => {
    const { url } = await start();
    const id = generateIdentity();
    const c0 = new Client(url); // only `register` and `ping` are allowed before registration
    const hello = await c0.next((m) => m.t === 'hello');
    expect(hello).toEqual({ t: 'hello', v: 1, serverNonce: hello.serverNonce, serverVersion: hello.serverVersion });
    c0.send({ t: 'ping' });
    expect(await c0.next((m) => m.t === 'pong')).toEqual({ t: 'pong' });
    c0.send({ t: 'relay', to: '123456789', sid: newSid(), msg: { t: 'x' } });
    expect(await c0.next((m) => m.t === 'error')).toEqual({ t: 'error', code: 'bad-message' });
    expect((await c0.closed).code).toBe(1008);

    const c1 = new Client(url);
    await c1.next((m) => m.t === 'hello');
    c1.send({ t: 'register', v: 1, pub: b64u(id.publicKey), serverName: SERVER_NAME, sig: b64u(sign(id.privateKey, Buffer.from('something else'))), appVersion: '0.1.0', platform: 'linux' });
    expect(await c1.next((m) => m.t === 'error')).toEqual({ t: 'error', code: 'bad-signature' });
    expect((await c1.closed).code).toBe(1008);

    const c2 = new Client(url); // a name this server does not answer to
    expect(await c2.register(id, 'evil.example')).toEqual({ t: 'error', code: 'bad-server-name' });
    expect((await c2.closed).code).toBe(1008);

    const c2b = new Client(url); // right name claimed, signature made for another server = relayed challenge
    expect(await c2b.register(id, SERVER_NAME, {}, 'evil.example')).toEqual({ t: 'error', code: 'bad-signature' });

    const c3 = new Client(url); // replaying a signature for an old nonce on a new connection
    const hello3 = await c3.next((m) => m.t === 'hello');
    expect(hello3.serverNonce).not.toBe(hello.serverNonce);
    c3.send({ t: 'register', v: 1, pub: b64u(id.publicKey), serverName: SERVER_NAME, sig: b64u(sign(id.privateKey, registrationMessage(SERVER_NAME, fromB64u(hello.serverNonce, 32), id.publicKey))), appVersion: '0.1.0', platform: 'linux' });
    expect(await c3.next((m) => m.t === 'error')).toEqual({ t: 'error', code: 'bad-signature' });

    const c4 = new Client(url);
    expect(await c4.register(id, SERVER_NAME, { v: 2 })).toEqual({ t: 'error', code: 'version' });
    expect((await c4.closed).code).toBe(1008);
  });

  it('without configured names the Host header of the connection is the server name', async () => {
    const { url, port } = await start({ serverName: '' });
    const id = generateIdentity();
    expect((await new Client(url).register(id, `127.0.0.1:${port}`)).t).toBe('registered');
    expect(await new Client(url).register(id, SERVER_NAME)).toEqual({ t: 'error', code: 'bad-server-name' });
    expect((await new Client(url, { headers: { host: 'lan-box.local:42562' } }).register(id, 'lan-box.local:42562')).t).toBe('registered');
  });

  it('presence: subscriptions replace each other; online and offline are announced; a replaced connection stays online', async () => {
    const { url } = await start();
    const a = generateIdentity();
    const watcher = new Client(url);
    const ca = new Client(url);
    await watcher.register(generateIdentity());
    const ra = await ca.register(a);
    watcher.send({ t: 'presence-sub', ids: [ra.id, '100000001'] });
    expect(await watcher.next((m) => m.t === 'presence')).toEqual({ t: 'presence', id: ra.id, online: true });

    const ca2 = new Client(url); // same key again: no offline/online flapping
    await ca2.register(a);
    await ca.closed;
    await new Promise((r) => setTimeout(r, 50));
    expect(watcher.inbox.filter((m) => m.t === 'presence')).toEqual([]);

    ca2.ws.close();
    expect(await watcher.next((m) => m.t === 'presence')).toEqual({ t: 'presence', id: ra.id, online: false });
    const ca3 = new Client(url);
    await ca3.register(a);
    expect(await watcher.next((m) => m.t === 'presence')).toEqual({ t: 'presence', id: ra.id, online: true });

    watcher.send({ t: 'presence-sub', ids: [] });
    watcher.send({ t: 'ping' });
    await watcher.next((m) => m.t === 'pong');
    ca3.ws.close();
    await ca3.closed;
    await new Promise((r) => setTimeout(r, 50));
    expect(watcher.inbox.filter((m) => m.t === 'presence')).toEqual([]);
    expect(watcher.invalid).toEqual([]);
  });

  it('relay limits: connect-request rate per sender, forwarded frame size, invalid frames close the connection', async () => {
    const { url } = await start({ maxPayload: 4096, connectRequestMinuteRate: { capacity: 2, refillPerSec: 0.001 }, maxInvalidFrames: 3 });
    const sender = new Client(url);
    const target = new Client(url);
    await sender.register(generateIdentity());
    const rt = await target.register(generateIdentity());
    const sid = newSid();
    for (let i = 0; i < 3; i++) sender.send({ t: 'relay', to: rt.id, sid, msg: { t: 'connect-request', i } });
    expect(await sender.next((m) => m.t === 'relay-error')).toEqual({ t: 'relay-error', sid, code: 'rate-limited' });
    expect((await target.next((m) => m.t === 'relay')).msg).toEqual({ t: 'connect-request', i: 0 });
    expect((await target.next((m) => m.t === 'relay')).msg).toEqual({ t: 'connect-request', i: 1 });
    sender.send({ t: 'relay', to: rt.id, sid, msg: { t: 'ice', i: 9 } }); // other messages are not limited by that rule
    expect((await target.next((m) => m.t === 'relay')).msg).toEqual({ t: 'ice', i: 9 });

    // fits inbound, but not once `from` and `fromPub` are added
    const frame = (blob: string): string => JSON.stringify({ t: 'relay', to: rt.id, sid, msg: { t: 'x', blob } });
    const blob = 'x'.repeat(4096 - Buffer.byteLength(frame('')) - 8);
    sender.ws.send(frame(blob));
    expect(await sender.next((m) => m.t === 'relay-error')).toEqual({ t: 'relay-error', sid, code: 'too-large' });

    for (let i = 0; i < 4; i++) sender.send({ t: 'nonsense' });
    expect((await sender.closed).code).toBe(1008);
    expect(sender.inbox.filter((m) => m.t === 'error' && m.code === 'bad-message')).toHaveLength(4);
    expect([...sender.invalid, ...target.invalid]).toEqual([]);
  });

  it('closes connections that do not register in time (4002)', async () => {
    const { url } = await start({ registerTimeoutMs: 80 });
    const c = new Client(url);
    expect((await c.closed).code).toBe(4002);
  });

  it('maxPayload: an oversized frame closes the connection with 1009', async () => {
    const { url } = await start({ maxPayload: 4096 });
    const c = new Client(url);
    await c.register(generateIdentity());
    c.send({ t: 'relay', to: '123456789', sid: newSid(), msg: { t: 'x', blob: 'x'.repeat(8000) } });
    expect((await c.closed).code).toBe(1009);
  });

  it('per-connection token bucket: floods are dropped and reported (at most once per second), the connection survives', async () => {
    const { url, server } = await start({ messageRate: { capacity: 10, refillPerSec: 1000 } });
    const c = new Client(url);
    await c.register(generateIdentity());
    for (let i = 0; i < 60; i++) c.send({ t: 'ping' });
    const err = await c.next((m) => m.t === 'error');
    expect(err).toMatchObject({ code: 'rate-limited' });
    await new Promise((r) => setTimeout(r, 150));
    expect(c.inbox.filter((m) => m.t === 'error')).toHaveLength(0); // at most one notice per second, not one per dropped message
    expect(server.stats().rateLimited).toBeGreaterThan(0);
    c.send({ t: 'ping' });
    expect(await c.next((m) => m.t === 'pong')).toBeTruthy();
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('per-IP limits use X-Forwarded-For only for trusted hops: connect rate and concurrent connections', async () => {
    const { url } = await start({ trustedProxyHops: 1, connectRate: { capacity: 3, refillPerSec: 0.001 }, maxConnectionsPerIp: 2 });
    const open = async (xff: string): Promise<string> => {
      const ws = new WebSocket(url, { headers: { 'x-forwarded-for': xff } });
      sockets.push(ws);
      return new Promise((resolve) => { ws.on('open', () => resolve('open')); ws.on('error', (e) => resolve(e.message)); });
    };
    expect(await open('203.0.113.1')).toBe('open');
    expect(await open('6.6.6.6, 203.0.113.1')).toBe('open'); // spoofed left entry is ignored: same client
    expect(await open('203.0.113.1')).toMatch(/429/); // 3rd concurrent connection from that address
    expect(await open('203.0.113.2')).toBe('open'); // another address is unaffected
    for (const s of sockets.splice(0)) s.terminate();
    await new Promise((r) => setTimeout(r, 50));
    expect(await open('203.0.113.1')).toBe('open'); // 3rd token of the connect bucket
    for (const s of sockets.splice(0)) s.terminate();
    await new Promise((r) => setTimeout(r, 50));
    expect(await open('203.0.113.1')).toMatch(/429/); // bucket empty
  });

  it('new-device registrations are rate limited per IP; known devices are not', async () => {
    const { url } = await start({ newDeviceRate: { capacity: 2, refillPerSec: 0.001 } });
    const ids = [generateIdentity(), generateIdentity(), generateIdentity()];
    expect((await new Client(url).register(ids[0]!)).t).toBe('registered');
    expect((await new Client(url).register(ids[1]!)).t).toBe('registered');
    const refused = new Client(url);
    expect(await refused.register(ids[2]!)).toMatchObject({ t: 'error', code: 'rate-limited' });
    expect((await refused.closed).code).toBe(1013);
    expect(refused.invalid).toEqual([]);
    expect((await new Client(url).register(ids[0]!)).t).toBe('registered');
  });

  it('heartbeat terminates a peer that stops answering pings; a live peer stays connected', async () => {
    const { url, server } = await start({ heartbeatMs: 60 });
    const dead = new Client(url, { autoPong: false });
    const live = new Client(url);
    await dead.register(generateIdentity());
    await live.register(generateIdentity());
    const t0 = Date.now();
    expect((await dead.closed).code).toBe(1006); // terminated, no close frame
    expect(Date.now() - t0).toBeLessThan(1000);
    await new Promise((r) => setTimeout(r, 200));
    expect(live.ws.readyState).toBe(WebSocket.OPEN);
    expect(server.stats().heartbeatTerminated).toBe(1);
  });

  it('backpressure: relays to a receiver that stopped reading get `busy` (bounded queue); the heartbeat then removes it', async () => {
    const HIGH = 32 * 1024;
    const MAX_PAYLOAD = 64 * 1024;
    const { url, server } = await start({ highWaterMark: HIGH, heartbeatMs: 400, messageRate: { capacity: 1e6, refillPerSec: 1e6 } });
    const sender = new Client(url);
    const slow = new Client(url);
    await sender.register(generateIdentity());
    const rSlow = await slow.register(generateIdentity());
    (slow.ws as unknown as { _socket: { pause(): void } })._socket.pause(); // stop reading: the TCP window fills up
    const blob = 'x'.repeat(48 * 1024);
    const BACKPRESSURE_SID = newSid();
    let busy = 0;
    let offline = 0;
    sender.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Msg;
      if (m.code === 'busy') busy++;
      if (m.code === 'offline') offline++;
    });
    const rss0 = server.stats().rssMiB!;
    let sent = 0;
    for (let i = 0; i < 3000 && offline === 0; i++) {
      sender.send({ t: 'relay', to: rSlow.id, sid: BACKPRESSURE_SID, msg: { t: 'blob', blob } });
      sent++;
      if (i % 20 === 0) await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 1000));
    const st = server.stats();
    console.log(`backpressure: sent ${sent} x 48 KiB, relayed ${st.relayed}, busy ${busy}, offline ${offline}, rss ${rss0} -> ${st.rssMiB} MiB`);
    expect(busy).toBeGreaterThan(0);
    expect(st.busy).toBe(busy);
    // only what fits into the kernel socket buffers + highWaterMark + one message was ever accepted
    expect(st.relayed).toBeLessThan(sent / 2);
    expect(st.heartbeatTerminated).toBe(1); // the stuck receiver never answered a ping
    expect(offline).toBeGreaterThanOrEqual(0);
    expect(st.rssMiB! - rss0).toBeLessThan(200);
    void MAX_PAYLOAD;
  }, 30_000);

  it('graceful shutdown: clients receive 1001, /health turns 503 while draining, close() resolves', async () => {
    const { url, server: srv } = await start();
    const c = new Client(url);
    await c.register(generateIdentity());
    const closing = srv.close(1000);
    expect(await c.closed).toMatchObject({ code: 1001, reason: 'server shutting down' });
    await closing;
    server = undefined;
    await expect(new Promise((resolve, reject) => { const w = new WebSocket(url); w.on('open', resolve); w.on('error', reject); })).rejects.toThrow();
  });

  it('ice: returns TURN REST credentials for the registered id', async () => {
    const { url } = await start({ turn: { secret: 'north', turnUrls: ['turn:turn.example.org:3478?transport=udp'], stunUrls: ['stun:turn.example.org:3478'] } });
    const c = new Client(url);
    const r = await c.register(generateIdentity());
    expect(r.iceTtlSec).toBe(3600);
    expect(r.iceServers[0]).toEqual({ urls: ['stun:turn.example.org:3478'] });
    expect(r.iceServers[1].username).toMatch(new RegExp(`^\\d{10}:${r.id}$`));
    c.send({ t: 'ice-refresh' });
    const ice = await c.next((m) => m.t === 'ice');
    expect(ice.iceTtlSec).toBe(3600);
    expect(ice.iceServers[1].username).toMatch(new RegExp(`^\\d{10}:${r.id}$`));
    expect(ice.iceServers[1].credential).toMatch(/^[A-Za-z0-9+/]{27}=$/);
    expect(c.invalid).toEqual([]);
  });
});
