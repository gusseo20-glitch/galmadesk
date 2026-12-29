// Ephemeral TURN credentials for coturn's "TURN REST API" mode (use-auth-secret + static-auth-secret).
//
//   username   = "<unix time (seconds) at which the credential EXPIRES>:<user id>"
//   credential = base64( HMAC-SHA1( key = static-auth-secret (as text), message = username ) )
//
// Verified against coturn master src/apps/relay/userdb.c (get_user_key / get_rest_api_timestamp):
// the part before ':' is parsed as the timestamp when it is all digits, the request is refused
// when timestamp < now, and the HMAC is SHATYPE_DEFAULT = SHA-1 over the whole username, keyed with
// strlen(secret) bytes of the configured secret.
import { createHmac } from 'node:crypto';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface TurnConfig {
  /** the value of coturn's static-auth-secret (text; must not contain NUL or newlines) */
  secret: string;
  /** e.g. ["turn:turn.example.org:3478?transport=udp", "turn:turn.example.org:3478?transport=tcp", "turns:turn.example.org:5349?transport=tcp"] */
  turnUrls: string[];
  /** e.g. ["stun:turn.example.org:3478"] */
  stunUrls?: string[];
  /** credential lifetime in seconds (default 1 h). Allocations made before expiry keep working. */
  ttlSec?: number;
}

export function turnCredentials(secret: string, userId: string, ttlSec = 3600, nowMs: number = Date.now()): { username: string; credential: string; expiresAt: number } {
  if (!secret || /[\0\r\n]/.test(secret)) throw new Error('bad TURN secret');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(userId)) throw new Error('bad TURN user id'); // no ':' -> no separator confusion
  const expiresAt = Math.floor(nowMs / 1000) + ttlSec;
  const username = `${expiresAt}:${userId}`;
  const credential = createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential, expiresAt };
}

/** The `iceServers` array handed to clients and passed verbatim to `new RTCPeerConnection({ iceServers })`. */
export function iceServersFor(cfg: TurnConfig, userId: string, nowMs: number = Date.now()): { iceServers: IceServer[]; ttlSec: number; expiresAt: number } {
  const ttlSec = cfg.ttlSec ?? 3600;
  const { username, credential, expiresAt } = turnCredentials(cfg.secret, userId, ttlSec, nowMs);
  const iceServers: IceServer[] = [];
  if (cfg.stunUrls?.length) iceServers.push({ urls: [...cfg.stunUrls] });
  if (cfg.turnUrls.length) iceServers.push({ urls: [...cfg.turnUrls], username, credential });
  return { iceServers, ttlSec, expiresAt };
}

// ---------------------------------------------------------------------------------------------
// ICE configuration of the signaling server: STUN only, TURN only, or both.
// ---------------------------------------------------------------------------------------------

/** Limits of `IceServersSchema` (src/shared/protocol.ts): 8 servers, 4 URLs each, 255 characters per URL. */
const MAX_SERVERS = 8;
const MAX_URLS_PER_SERVER = 4;
const MAX_URL_CHARS = 255;

export interface IceConfig {
  /** `stun:` / `stuns:` URLs. Need no credentials. */
  stunUrls?: readonly string[];
  /** `turn:` / `turns:` URLs. Require `turnSecret`. */
  turnUrls?: readonly string[];
  /** coturn `static-auth-secret`. Only needed (and only used) when `turnUrls` is not empty. */
  turnSecret?: string | undefined;
  /** Lifetime of the TURN credentials in seconds (default 3600, 60 .. 7 days). */
  ttlSec?: number;
}

/** Empty array when the configuration is usable, otherwise one message per problem. */
export function iceConfigProblems(cfg: IceConfig): string[] {
  const problems: string[] = [];
  const stun = cfg.stunUrls ?? [];
  const turn = cfg.turnUrls ?? [];
  for (const url of stun) {
    if (!/^stuns?:[^\s]+$/.test(url) || url.length > MAX_URL_CHARS) problems.push(`not a STUN URL (expected stun:host:port): ${JSON.stringify(url)}`);
  }
  for (const url of turn) {
    if (!/^turns?:[^\s]+$/.test(url) || url.length > MAX_URL_CHARS) problems.push(`not a TURN URL (expected turn:host:port?transport=udp): ${JSON.stringify(url)}`);
  }
  if (turn.length > 0) {
    if (!cfg.turnSecret) problems.push('TURN URLs need the shared secret of the TURN server (coturn static-auth-secret)');
    else if (/[\0\r\n]/.test(cfg.turnSecret)) problems.push('the TURN secret must not contain line breaks or NUL');
  }
  const servers = Math.ceil(stun.length / MAX_URLS_PER_SERVER) + Math.ceil(turn.length / MAX_URLS_PER_SERVER);
  if (servers > MAX_SERVERS) problems.push(`too many ICE URLs (at most ${MAX_SERVERS * MAX_URLS_PER_SERVER} in groups of ${MAX_URLS_PER_SERVER})`);
  const ttl = cfg.ttlSec ?? 3600;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 7 * 86_400) problems.push('the TURN credential lifetime must be between 60 seconds and 7 days');
  return problems;
}

function chunks(urls: readonly string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < urls.length; i += MAX_URLS_PER_SERVER) out.push(urls.slice(i, i + MAX_URLS_PER_SERVER));
  return out;
}

/**
 * The ICE servers handed to the device `userId` now. STUN entries carry no credentials; TURN entries
 * carry credentials valid for `iceTtlSec` seconds. `iceTtlSec` is 0 when nothing in the list expires.
 */
export function buildIceServers(cfg: IceConfig, userId: string, nowMs: number = Date.now()): { iceServers: IceServer[]; iceTtlSec: number } {
  const iceServers: IceServer[] = chunks(cfg.stunUrls ?? []).map((urls) => ({ urls }));
  const turnUrls = cfg.turnUrls ?? [];
  if (turnUrls.length === 0) return { iceServers, iceTtlSec: 0 };
  if (!cfg.turnSecret) throw new Error('TURN URLs configured without a secret');
  const ttlSec = cfg.ttlSec ?? 3600;
  const { username, credential } = turnCredentials(cfg.turnSecret, userId, ttlSec, nowMs);
  for (const urls of chunks(turnUrls)) iceServers.push({ urls, username, credential });
  return { iceServers, iceTtlSec: ttlSec };
}
