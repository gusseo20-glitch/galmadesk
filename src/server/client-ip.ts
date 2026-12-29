// Client address behind reverse proxies, and the key used for per-IP rate limiting.
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

function stripPort(entry: string): string {
  let s = entry.trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end > 0 ? s.slice(1, end) : s; // "[2001:db8::1]:443"
  }
  if (isIP(s)) return s;
  const colon = s.lastIndexOf(':');
  if (colon > 0 && s.indexOf(':') === colon) s = s.slice(0, colon); // "203.0.113.7:51234" (Azure style)
  return s;
}

export function normalizeIp(ip: string): string {
  let s = ip.trim().toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone); // fe80::1%eth0
  if (s.startsWith('::ffff:') && isIP(s.slice(7)) === 4) s = s.slice(7); // IPv4-mapped IPv6
  return s;
}

/**
 * trustedHops = number of reverse proxies YOU operate in front of the server (0 = none).
 * Each proxy appends the address it saw to X-Forwarded-For, so the real client is the
 * trustedHops-th entry counted from the RIGHT. Entries further left are client-controlled and
 * must never be used (classic rate-limit bypass / log spoofing).
 */
export function clientIp(req: IncomingMessage, trustedHops: number): string {
  const direct = normalizeIp(req.socket.remoteAddress ?? '');
  if (trustedHops <= 0) return direct;
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return direct;
  const parts = raw.split(',');
  const idx = parts.length - trustedHops;
  // Fewer entries than trusted hops: the request did not come through the whole proxy chain.
  if (idx < 0) return direct;
  const candidate = normalizeIp(stripPort(parts[idx]!));
  return isIP(candidate) ? candidate : direct;
}

/** IPv4: the address. IPv6: the /64 prefix (one subscriber normally owns at least a /64). */
export function rateLimitKey(ip: string): string {
  const s = normalizeIp(ip);
  if (isIP(s) !== 6) return s;
  const [head = '', tail] = s.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  // an embedded IPv4 tail ("64:ff9b::192.0.2.1") stands for two 16-bit groups
  const v4Extra = (tailParts.at(-1) ?? headParts.at(-1) ?? '').includes('.') ? 1 : 0;
  const groups =
    tail === undefined
      ? headParts
      : [...headParts, ...Array<string>(Math.max(0, 8 - headParts.length - tailParts.length - v4Extra)).fill('0'), ...tailParts];
  return groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}
