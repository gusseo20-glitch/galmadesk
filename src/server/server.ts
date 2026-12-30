// GalmaDesk signaling server: HTTP (/health) + WebSocket (/ws) on one port, built on ws@8.
// Wire format: docs/PROTOCOL.md section 1, schemas in src/shared/protocol.ts.
//
// What it does: device registration (Ed25519 signature over a server nonce, bound to the server
// name), id <-> key registry, presence subscriptions, opaque relay between two ids, ephemeral TURN
// credentials. What it deliberately does NOT do: understand, sign or modify anything end-to-end
// (SDP, SRP, ICE) -- clients must treat everything it says as untrusted.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { clientIp, rateLimitKey } from './client-ip';
import { b64u, encodeFields, fromB64u } from '@core/encoding';
import { verify } from '@core/identity';
import { KeyedRateLimiter, TokenBucket, type BucketOptions } from './rate-limiter';
import type { RegistryStore } from './registry-store';
import { buildIceServers, iceConfigProblems, type IceConfig, type TurnConfig } from './turn-credentials';
import { SERVER_VERSION } from './version';
import {
  ICE_DEFAULT_TTL_SEC,
  PRESENCE_MAX_SUBSCRIPTIONS,
  PROTOCOL_VERSION,
  SERVER_LIMITS,
  SIGNALING_MAX_FRAME_BYTES,
  SIGNALING_PATH,
  HEALTH_PATH,
  SIGNALING_PING_INTERVAL_MS,
  SIGNALING_REGISTER_TIMEOUT_MS,
  WS_CLOSE,
} from '@shared/constants';
import { ClientToServerSchema, type ClientToServer, type IceServer, type RelayErrorCode, type ServerToClient, type SignalingErrorCode } from '@shared/protocol';

/** Reported in `hello` and `/health` unless the embedder passes its own: the build-time version of
 *  the standalone bundle, a development marker when run from sources (see ./version). */
export const DEFAULT_SERVER_VERSION: string = SERVER_VERSION;

export type ServerLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface SignalingServerOptions {
  store: RegistryStore;
  /** Public names clients may dial (`host[:port]`, lower case, e.g. "signal.example.org"). The name is
   *  part of the signed registration: a signature made for one server cannot be relayed to another.
   *  When neither `serverNames` nor `serverName` is given, the Host header of each connection is the
   *  only name accepted on it (LAN mode). */
  serverNames?: string[];
  /** Shorthand for one public name. */
  serverName?: string;
  /** `serverVersion` of the `hello` message. */
  serverVersion?: string;
  /** number of trusted reverse-proxy hops in front of this process (0 = direct) */
  trustedProxyHops?: number;
  /** maximum WebSocket message size in bytes (default 64 KiB; an SDP with candidates is < 16 KiB) */
  maxPayload?: number;
  /** ping interval; a peer that did not answer the previous ping is terminated (default 25 s) */
  heartbeatMs?: number;
  /** time allowed between TCP accept and a valid `register` (default 10 s) */
  registerTimeoutMs?: number;
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  /** new connections per IP */
  connectRate?: BucketOptions;
  /** new device registrations (new keys) per IP */
  newDeviceRate?: BucketOptions;
  /** `connect-request` relays per sender: short and long window */
  connectRequestMinuteRate?: BucketOptions;
  connectRequestHourRate?: BucketOptions;
  /** invalid frames tolerated on a registered connection before it is closed */
  maxInvalidFrames?: number;
  /** `presence-sub` frames per connection (default 6 per minute) */
  presenceSubRate?: BucketOptions;
  /** ids never subscribed before, per identity and per client address (default 2000 per hour) */
  presenceNewIdRate?: BucketOptions;
  /** messages per connection */
  messageRate?: BucketOptions;
  /** bytes queued towards a receiver before further relays to it are refused with `busy` (default 256 KiB).
   *  Per-connection send memory is therefore bounded by highWaterMark + maxPayload. */
  highWaterMark?: number;
  /** safety net: a connection whose send queue exceeds this is terminated (default 2 MiB) */
  hardWaterMark?: number;
  /** ICE servers handed to registered devices: STUN URLs (no credentials), TURN URLs (time-limited
   *  coturn REST credentials derived from `turnSecret`), or both. Omitted: an empty list. */
  ice?: IceConfig | undefined;
  /** Older spelling of `ice` (TURN secret mandatory). Ignored when `ice` is given. */
  turn?: TurnConfig | undefined;
  /** Wall clock in ms, only for the expiry of TURN credentials (tests). Everything else is monotonic. */
  wallClock?: () => number;
  /** Receives event names, ids, addresses, message types, sizes and counters -- never message contents or keys. */
  log?: (level: ServerLogLevel, msg: string, extra?: Record<string, unknown>) => void;
}

interface Conn {
  readonly ws: WebSocket;
  readonly ip: string;
  readonly ipKey: string;
  /** Host header of the upgrade request, lower case ('' when absent). */
  readonly host: string;
  readonly nonce: Buffer;
  readonly bucket: TokenBucket;
  readonly presenceBucket: TokenBucket;
  id: string | null;
  /** base64url public key once registered */
  pub: string | null;
  /** ids whose presence this connection watches */
  subs: Set<string>;
  invalid: number;
  alive: boolean;
  violations: number;
  lastNoticeAt: number;
  registerTimer: NodeJS.Timeout | undefined;
}

export interface SignalingServer {
  readonly http: Server;
  listen(port: number, host?: string): Promise<{ port: number }>;
  /** Stop accepting, tell clients (1001), wait up to graceMs for close handshakes, then terminate. */
  close(graceMs?: number): Promise<void>;
  stats(): Record<string, number>;
}

/** Bytes a device signs to register: label + server name + server nonce + its own public key. */
export function registrationMessage(serverName: string, nonce: Uint8Array, publicKey: Uint8Array): Buffer {
  return encodeFields('GalmaDesk/v1/register', [serverName, nonce, publicKey]);
}

/** Upper bound of `error.retryAfterMs` in the wire schema. */
const MAX_RETRY_AFTER_MS = 86_400_000;
/** Memory bounds of the "subscribed before" sets (presence limits). */
const EVER_SUBSCRIBED_MAX_IDS = 4000;
const EVER_SUBSCRIBED_MAX_DEVICES = 100_000;
const EVER_SUBSCRIBED_IDLE_MS = 2 * 3_600_000;

const CLOSE_GOING_AWAY = WS_CLOSE.GOING_AWAY;
const CLOSE_POLICY = WS_CLOSE.POLICY;
const CLOSE_TRY_AGAIN = WS_CLOSE.TRY_AGAIN;
const CLOSE_REPLACED = WS_CLOSE.REPLACED;
const CLOSE_REGISTER_TIMEOUT = WS_CLOSE.REGISTER_TIMEOUT;

export function createSignalingServer(opts: SignalingServerOptions): SignalingServer {
  const o = {
    trustedProxyHops: opts.trustedProxyHops ?? 0,
    maxPayload: opts.maxPayload ?? SIGNALING_MAX_FRAME_BYTES,
    heartbeatMs: opts.heartbeatMs ?? SIGNALING_PING_INTERVAL_MS,
    registerTimeoutMs: opts.registerTimeoutMs ?? SIGNALING_REGISTER_TIMEOUT_MS,
    maxConnections: opts.maxConnections ?? 50_000,
    maxConnectionsPerIp: opts.maxConnectionsPerIp ?? SERVER_LIMITS.maxConnectionsPerIp,
    connectRate: opts.connectRate ?? { capacity: 30, refillPerSec: 1 },
    newDeviceRate: opts.newDeviceRate ?? { capacity: SERVER_LIMITS.newIdentitiesPerIpPerHour, refillPerSec: SERVER_LIMITS.newIdentitiesPerIpPerHour / 3600 },
    messageRate: opts.messageRate ?? { capacity: SERVER_LIMITS.messageBurst, refillPerSec: SERVER_LIMITS.messageRefillPerSec },
    connectRequestMinuteRate: opts.connectRequestMinuteRate ?? { capacity: SERVER_LIMITS.connectRequestsPerMinute, refillPerSec: SERVER_LIMITS.connectRequestsPerMinute / 60 },
    connectRequestHourRate: opts.connectRequestHourRate ?? { capacity: SERVER_LIMITS.connectRequestsPerHour, refillPerSec: SERVER_LIMITS.connectRequestsPerHour / 3600 },
    maxInvalidFrames: opts.maxInvalidFrames ?? SERVER_LIMITS.maxInvalidFrames,
    presenceSubRate: opts.presenceSubRate ?? { capacity: SERVER_LIMITS.presenceSubsPerMinute, refillPerSec: SERVER_LIMITS.presenceSubsPerMinute / 60 },
    presenceNewIdRate: opts.presenceNewIdRate ?? { capacity: SERVER_LIMITS.presenceNewIdsPerHour, refillPerSec: SERVER_LIMITS.presenceNewIdsPerHour / 3600 },
    highWaterMark: opts.highWaterMark ?? SERVER_LIMITS.relayBusyBufferedBytes,
    hardWaterMark: opts.hardWaterMark ?? SERVER_LIMITS.hardBufferedBytes,
  };
  const serverNames = new Set((opts.serverNames ?? (opts.serverName ? [opts.serverName] : [])).map((name) => name.toLowerCase()));
  const serverVersion = opts.serverVersion ?? DEFAULT_SERVER_VERSION;
  const log = opts.log ?? (() => {});
  const store = opts.store;
  const wallClock = opts.wallClock ?? Date.now;
  const ice: IceConfig = opts.ice
    ?? (opts.turn ? { stunUrls: opts.turn.stunUrls ?? [], turnUrls: opts.turn.turnUrls, turnSecret: opts.turn.secret, ttlSec: opts.turn.ttlSec ?? ICE_DEFAULT_TTL_SEC } : {});
  const iceProblems = iceConfigProblems({ ttlSec: ICE_DEFAULT_TTL_SEC, ...ice });
  if (iceProblems.length > 0) throw new Error(`invalid ICE configuration: ${iceProblems.join('; ')}`);
  const startedAt = performance.now(); // monotonic: uptime and deadlines must not jump with the wall clock

  const conns = new Set<Conn>();
  const byId = new Map<string, Conn>();
  const perIpCount = new Map<string, number>();
  const connectLimiter = new KeyedRateLimiter(o.connectRate);
  const newDeviceLimiter = new KeyedRateLimiter(o.newDeviceRate);
  const requestMinuteLimiter = new KeyedRateLimiter(o.connectRequestMinuteRate);
  const requestHourLimiter = new KeyedRateLimiter(o.connectRequestHourRate);
  // Presence enumeration guard (changelog A3): what counts is how many ids an identity (and an
  // address) starts watching for the first time, not how often it repeats a list it already had.
  const presenceIdLimiter = new KeyedRateLimiter(o.presenceNewIdRate);
  const presenceIpLimiter = new KeyedRateLimiter(o.presenceNewIdRate);
  /** device id -> ids it has subscribed to before (kept across reconnects, forgotten by the sweeper) */
  const everSubscribed = new Map<string, { ids: Set<string>; usedAt: number }>();
  /** id -> connections that subscribed to its presence */
  const watchers = new Map<string, Set<Conn>>();
  const counters = { accepted: 0, rejectedUpgrade: 0, registered: 0, relayed: 0, relayBytes: 0, rateLimited: 0, offline: 0, busy: 0, badMessages: 0, heartbeatTerminated: 0, slowTerminated: 0 };
  let shuttingDown = false;

  // ---- HTTP ---------------------------------------------------------------------------------------
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === HEALTH_PATH) {
      // Monitoring data only: nothing here identifies a device or a user.
      const body = JSON.stringify({
        status: shuttingDown ? 'draining' : 'ok', service: 'galmadesk-signaling', version: serverVersion, protocol: PROTOCOL_VERSION,
        uptimeSec: Math.round((performance.now() - startedAt) / 1000), connections: conns.size, online: byId.size,
      });
      res.writeHead(shuttingDown ? 503 : 200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    res.writeHead(path === SIGNALING_PATH ? 426 : 404, { 'content-type': 'text/plain', connection: 'close' });
    res.end(path === SIGNALING_PATH ? 'Upgrade Required' : 'Not Found');
  });
  // Plain HTTP sockets (health checks, refused upgrades) are bounded too, not only WebSockets.
  http.maxConnections = o.maxConnections + 256;
  http.headersTimeout = 10_000;
  http.requestTimeout = 15_000;
  http.keepAliveTimeout = 5_000;
  http.on('clientError', (_err, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });

  // ---- WebSocket ------------------------------------------------------------------------------------
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: o.maxPayload,
    perMessageDeflate: false, // compression = CPU + memory amplification for an attacker, nothing to gain on small JSON
    clientTracking: false, // we keep our own set
  });

  function rejectUpgrade(socket: Duplex, status: number, text: string, headers: Record<string, string> = {}, ip?: string): void {
    counters.rejectedUpgrade++;
    if (status !== 404) log('info', 'upgrade rejected', { status, ip });
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
  }

  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const path = (req.url ?? '/').split('?')[0];
    if (path !== SIGNALING_PATH) return rejectUpgrade(socket, 404, 'Not Found');
    // No browser may talk to this server (changelog A10): browsers always send Origin on a WebSocket
    // handshake, GalmaDesk clients never do. This keeps web pages from using a visitor's address
    // and network position to register, probe presence or relay.
    if (req.headers.origin !== undefined) return rejectUpgrade(socket, 403, 'Forbidden');
    if (shuttingDown) return rejectUpgrade(socket, 503, 'Service Unavailable', { 'Retry-After': '5' });
    if (conns.size >= o.maxConnections) return rejectUpgrade(socket, 503, 'Service Unavailable', { 'Retry-After': '30' });
    const ip = clientIp(req, o.trustedProxyHops);
    const ipKey = rateLimitKey(ip);
    if ((perIpCount.get(ipKey) ?? 0) >= o.maxConnectionsPerIp) return rejectUpgrade(socket, 429, 'Too Many Requests', { 'Retry-After': '60' }, ip);
    if (!connectLimiter.tryRemove(ipKey)) {
      return rejectUpgrade(socket, 429, 'Too Many Requests', { 'Retry-After': String(Math.ceil(connectLimiter.retryAfterMs(ipKey) / 1000)) }, ip);
    }
    const host = String(req.headers.host ?? '').toLowerCase();
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, ip, ipKey, host));
  });

  function send(c: Conn, msg: ServerToClient): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > o.hardWaterMark) {
      counters.slowTerminated++;
      log('warn', 'slow consumer terminated', { id: c.id, ip: c.ip, bufferedBytes: c.ws.bufferedAmount });
      c.ws.terminate();
      return;
    }
    c.ws.send(JSON.stringify(msg));
  }

  function onConnection(ws: WebSocket, ip: string, ipKey: string, host: string): void {
    counters.accepted++;
    const c: Conn = {
      ws, ip, ipKey, host, nonce: randomBytes(32), bucket: new TokenBucket(o.messageRate), presenceBucket: new TokenBucket(o.presenceSubRate),
      id: null, pub: null, subs: new Set(), invalid: 0, alive: true, violations: 0, lastNoticeAt: -Infinity, registerTimer: undefined,
    };
    conns.add(c);
    perIpCount.set(ipKey, (perIpCount.get(ipKey) ?? 0) + 1);
    c.registerTimer = setTimeout(() => ws.close(CLOSE_REGISTER_TIMEOUT, 'register timeout'), o.registerTimeoutMs);
    c.registerTimer.unref();

    ws.on('pong', () => { c.alive = true; });
    ws.on('error', (err) => { log('warn', 'ws error', { ip, id: c.id, err: err.message }); }); // e.g. maxPayload exceeded -> ws closes with 1009 itself
    ws.on('close', (code: number) => {
      log('debug', 'disconnected', { id: c.id, ip, code });
      clearTimeout(c.registerTimer);
      conns.delete(c);
      const n = (perIpCount.get(ipKey) ?? 1) - 1;
      if (n <= 0) perIpCount.delete(ipKey); else perIpCount.set(ipKey, n);
      setSubscriptions(c, []);
      if (c.id && byId.get(c.id) === c) {
        byId.delete(c.id);
        announce(c.id, false);
      }
    });
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!c.bucket.tryRemove()) {
        counters.rateLimited++;
        // Dropped, not queued. Tell the client at most once per second; cut it off if it keeps flooding.
        const now = performance.now();
        if (now - c.lastNoticeAt > 1000) {
          c.lastNoticeAt = now;
          send(c, { t: 'error', code: 'rate-limited', retryAfterMs: Math.min(MAX_RETRY_AFTER_MS, c.bucket.retryAfterMs()) });
        }
        if (++c.violations > 200) ws.close(CLOSE_POLICY, 'rate limit');
        return;
      }
      if (c.violations > 0) c.violations--;
      if (isBinary) return bad(c, 'binary frame');
      let raw: unknown;
      try { raw = JSON.parse((data as Buffer).toString('utf8')); } catch { return bad(c, 'invalid JSON'); }
      const parsed = ClientToServerSchema.safeParse(raw);
      if (!parsed.success) return bad(c, 'schema');
      const m = parsed.data;
      try {
        if (m.t === 'ping') send(c, { t: 'pong' });
        else if (m.t === 'register') void onRegister(c, m).catch((err: unknown) => failed(c, err));
        else if (c.id === null) bad(c, 'not registered');
        else if (m.t === 'relay') onRelay(c, m);
        else if (m.t === 'presence-sub') onPresenceSub(c, m.ids);
        else onIceRefresh(c);
      } catch (err) {
        failed(c, err);
      }
    });

    send(c, { t: 'hello', v: PROTOCOL_VERSION, serverNonce: b64u(c.nonce), serverVersion });
  }

  /** The reason is for the log only; message contents are never logged. */
  function bad(c: Conn, reason: string): void {
    counters.badMessages++;
    log('info', 'bad message', { id: c.id, reason });
    send(c, { t: 'error', code: 'bad-message' });
    // Before registration nothing but `register` and `ping` is acceptable: no second chance.
    if (c.id === null || ++c.invalid > o.maxInvalidFrames) c.ws.close(CLOSE_POLICY, 'bad message');
  }

  function failed(c: Conn, err: unknown): void {
    log('error', 'handler failed', { id: c.id, err: err instanceof Error ? err.message : String(err) });
    send(c, { t: 'error', code: 'internal' });
  }

  function refuse(c: Conn, code: SignalingErrorCode, closeCode: number): void {
    log('info', 'registration refused', { ip: c.ip, code });
    send(c, { t: 'error', code });
    c.ws.close(closeCode, code);
  }

  function currentIce(id: string): { iceServers: IceServer[]; iceTtlSec: number } {
    // The expiry inside a TURN username is compared by the TURN server with ITS wall clock: this is
    // the one place where the wall clock is the right clock.
    return buildIceServers({ ttlSec: ICE_DEFAULT_TTL_SEC, ...ice }, id, wallClock());
  }

  // ---- presence --------------------------------------------------------------------------------------
  function setSubscriptions(c: Conn, ids: readonly string[]): void {
    for (const id of c.subs) {
      const set = watchers.get(id);
      if (!set) continue;
      set.delete(c);
      if (set.size === 0) watchers.delete(id);
    }
    c.subs = new Set(ids.slice(0, PRESENCE_MAX_SUBSCRIPTIONS));
    for (const id of c.subs) {
      let set = watchers.get(id);
      if (!set) watchers.set(id, (set = new Set()));
      set.add(c);
    }
  }

  function presenceRefused(c: Conn, reason: string, retryAfterMs: number): void {
    counters.rateLimited++;
    log('info', 'presence-sub refused', { id: c.id, ip: c.ip, reason });
    // The previous subscription set stays in force.
    send(c, { t: 'error', code: 'rate-limited', retryAfterMs: Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(retryAfterMs))) });
  }

  function onPresenceSub(c: Conn, ids: readonly string[]): void {
    const self = c.id!;
    if (!c.presenceBucket.tryRemove()) return presenceRefused(c, 'frames', c.presenceBucket.retryAfterMs());
    const now = performance.now();
    let seen = everSubscribed.get(self);
    const fresh = [...new Set(ids)].filter((id) => !seen?.ids.has(id));
    if (fresh.length > 0) {
      const wait = Math.max(presenceIdLimiter.retryAfterMs(self, fresh.length), presenceIpLimiter.retryAfterMs(c.ipKey, fresh.length));
      // Checked first, taken second: a refusal must not use up either budget.
      if (wait > 0 || !presenceIdLimiter.tryRemove(self, fresh.length)) return presenceRefused(c, 'new-ids', wait);
      if (!presenceIpLimiter.tryRemove(c.ipKey, fresh.length)) return presenceRefused(c, 'new-ids', presenceIpLimiter.retryAfterMs(c.ipKey, fresh.length));
      if (!seen) {
        if (everSubscribed.size >= EVER_SUBSCRIBED_MAX_DEVICES) everSubscribed.delete(everSubscribed.keys().next().value!);
        everSubscribed.set(self, (seen = { ids: new Set(), usedAt: now }));
      }
      for (const id of fresh) seen.ids.add(id);
      // Bounded memory per device: forgetting the oldest entries only makes them cost budget again.
      for (const id of seen.ids) {
        if (seen.ids.size <= EVER_SUBSCRIBED_MAX_IDS) break;
        seen.ids.delete(id);
      }
    }
    if (seen) seen.usedAt = now;
    setSubscriptions(c, ids);
    for (const id of c.subs) if (byId.has(id)) send(c, { t: 'presence', id, online: true });
  }

  function announce(id: string, online: boolean): void {
    const set = watchers.get(id);
    if (!set) return;
    for (const watcher of set) send(watcher, { t: 'presence', id, online });
  }

  async function onRegister(c: Conn, m: Extract<ClientToServer, { t: 'register' }>): Promise<void> {
    if (c.id !== null) return bad(c, 'already registered');
    if (m.v !== PROTOCOL_VERSION) return refuse(c, 'version', CLOSE_POLICY);
    const nameOk = serverNames.size > 0 ? serverNames.has(m.serverName) : c.host !== '' && m.serverName === c.host;
    if (!nameOk) return refuse(c, 'bad-server-name', CLOSE_POLICY);
    const pub = fromB64u(m.pub, 32);
    const sig = fromB64u(m.sig, 64);
    if (!verify(pub, registrationMessage(m.serverName, c.nonce, pub), sig)) return refuse(c, 'bad-signature', CLOSE_POLICY);
    const known = store.getByPublicKey(m.pub);
    if (!known && !newDeviceLimiter.tryRemove(c.ipKey)) {
      counters.rateLimited++;
      log('warn', 'new identity refused', { ip: c.ip, reason: 'rate-limited' });
      send(c, { t: 'error', code: 'rate-limited', retryAfterMs: Math.min(MAX_RETRY_AFTER_MS, Math.ceil(newDeviceLimiter.retryAfterMs(c.ipKey))) });
      return c.ws.close(CLOSE_TRY_AGAIN, 'too many new devices');
    }
    const { record, created } = store.register(m.pub);
    if (created) await store.flush(); // the id is only announced once the mapping is durable
    if (c.ws.readyState !== WebSocket.OPEN || c.id !== null) return;
    const previous = byId.get(record.id);
    if (previous && previous !== c) {
      send(previous, { t: 'replaced' });
      previous.ws.close(CLOSE_REPLACED, 'replaced by a newer connection');
    }
    // `lastSeenAt` is informational (pruning of long-unused ids); an hour of granularity is plenty
    // and keeps reconnect storms from turning into one disk write each.
    if (!created && wallClock() - record.lastSeenAt > 3_600_000) store.touch(record.id, wallClock());
    c.id = record.id;
    c.pub = m.pub;
    byId.set(record.id, c);
    clearTimeout(c.registerTimer);
    counters.registered++;
    log('debug', 'registered', { id: record.id, ip: c.ip, created, replaced: Boolean(previous) });
    send(c, { t: 'registered', id: record.id, ...currentIce(record.id) });
    if (!previous) announce(record.id, true);
  }

  function relayError(c: Conn, to: string, sid: string, code: RelayErrorCode): void {
    log('debug', 'relay refused', { from: c.id, to, code });
    send(c, { t: 'relay-error', sid, code });
  }

  function onRelay(c: Conn, m: Extract<ClientToServer, { t: 'relay' }>): void {
    const from = c.id!;
    if (m.to === from) return relayError(c, m.to, m.sid, 'invalid');
    if (m.msg.t === 'connect-request' && !(requestMinuteLimiter.tryRemove(from) && requestHourLimiter.tryRemove(from))) {
      counters.rateLimited++;
      return relayError(c, m.to, m.sid, 'rate-limited');
    }
    // An answer to a relay says whether its target is online, exactly like a presence subscription:
    // a target this device has not dealt with yet costs the same budget (and an exhausted budget
    // answers the same for online and offline targets).
    if (!knownIds(from).has(m.to)) {
      if (!(presenceIdLimiter.tryRemove(from, 1) && presenceIpLimiter.tryRemove(c.ipKey, 1))) {
        counters.rateLimited++;
        return relayError(c, m.to, m.sid, 'rate-limited');
      }
      knownIds(from).add(m.to);
    }
    const target = byId.get(m.to);
    if (!target || target.ws.readyState !== WebSocket.OPEN) {
      counters.offline++;
      return relayError(c, m.to, m.sid, 'offline');
    }
    // Backpressure: never queue unbounded data towards a receiver that is not reading. A receiver
    // that stays stuck also stops answering pings and is removed by the heartbeat.
    if (target.ws.bufferedAmount > o.highWaterMark) {
      counters.busy++;
      return relayError(c, m.to, m.sid, 'busy');
    }
    const out = JSON.stringify({ t: 'relay', from, fromPub: c.pub!, sid: m.sid, msg: m.msg } satisfies ServerToClient);
    const bytes = Buffer.byteLength(out);
    if (bytes > o.maxPayload) return relayError(c, m.to, m.sid, 'too-large');
    counters.relayed++;
    counters.relayBytes += bytes;
    log('debug', 'relay', { from, to: m.to, type: m.msg.t, bytes });
    target.ws.send(out);
    // The receiver has now been told about the sender: answering it is free.
    knownIds(m.to).add(from);
  }

  /** The ids a device already learned about (presence subscriptions and relays), created on demand. */
  function knownIds(self: string): Set<string> {
    let seen = everSubscribed.get(self);
    if (!seen) {
      if (everSubscribed.size >= EVER_SUBSCRIBED_MAX_DEVICES) everSubscribed.delete(everSubscribed.keys().next().value!);
      everSubscribed.set(self, (seen = { ids: new Set(), usedAt: performance.now() }));
    }
    seen.usedAt = performance.now();
    if (seen.ids.size > EVER_SUBSCRIBED_MAX_IDS) seen.ids.delete(seen.ids.keys().next().value!);
    return seen.ids;
  }

  function onIceRefresh(c: Conn): void {
    send(c, { t: 'ice', ...currentIce(c.id!) });
  }

  // ---- heartbeat + housekeeping -------------------------------------------------------------------------
  const heartbeat = setInterval(() => {
    for (const c of conns) {
      if (!c.alive) {
        counters.heartbeatTerminated++;
        c.ws.terminate(); // no close handshake with a dead peer: free the socket now
        continue;
      }
      c.alive = false;
      if (c.ws.readyState === WebSocket.OPEN) c.ws.ping();
    }
  }, o.heartbeatMs);
  heartbeat.unref();
  const sweeper = setInterval(() => {
    for (const limiter of [connectLimiter, newDeviceLimiter, requestMinuteLimiter, requestHourLimiter, presenceIdLimiter, presenceIpLimiter]) limiter.sweep();
    // A device that is gone for two hours has earned back a whole list of 500 ids anyway.
    const now = performance.now();
    for (const [id, entry] of everSubscribed) if (!byId.has(id) && now - entry.usedAt > EVER_SUBSCRIBED_IDLE_MS) everSubscribed.delete(id);
  }, 60_000);
  sweeper.unref();

  return {
    http,
    listen(port: number, host = '0.0.0.0'): Promise<{ port: number }> {
      return new Promise((resolve, reject) => {
        http.once('error', reject);
        http.listen({ port, host, backlog: 1024 }, () => {
          http.off('error', reject);
          const addr = http.address();
          resolve({ port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    async close(graceMs = 5000): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(heartbeat);
      clearInterval(sweeper);
      const httpClosed = new Promise<void>((resolve) => http.close(() => resolve()));
      http.closeIdleConnections();
      for (const c of conns) c.ws.close(CLOSE_GOING_AWAY, 'server shutting down');
      const deadline = performance.now() + graceMs;
      while (conns.size > 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      for (const c of conns) c.ws.terminate();
      http.closeAllConnections();
      await httpClosed;
      await store.close();
    },
    stats(): Record<string, number> {
      const mem = process.memoryUsage();
      const cpu = process.cpuUsage();
      return {
        ...counters, connections: conns.size, online: byId.size, ipKeys: perIpCount.size,
        rssMiB: Math.round(mem.rss / 2 ** 20), heapUsedMiB: Math.round(mem.heapUsed / 2 ** 20), externalMiB: Math.round(mem.external / 2 ** 20),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      };
    },
  };
}
