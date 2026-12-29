// Configuration of the standalone signaling server: command line flags and environment variables.
// Pure (no I/O except reading the optional TURN secret file through the injected reader), so the
// whole surface is unit-tested in config.test.ts. Flags win over environment variables.
import { DEFAULT_SIGNALING_PORT, ICE_DEFAULT_TTL_SEC, SERVER_LIMITS, SERVER_NAME_MAX, SIGNALING_PING_INTERVAL_MS, SIGNALING_REGISTER_TIMEOUT_MS } from '@shared/constants';
import { ServerNameSchema, serverNameFromUrl } from '@shared/protocol';
import { LOG_THRESHOLDS, type LogThreshold } from './logger';
import { iceConfigProblems } from './turn-credentials';

export type RegistryBackend = 'auto' | 'sqlite' | 'json';

export interface ServerLimitsConfig {
  maxConnections: number;
  maxConnectionsPerIp: number;
  /** New connections per address: burst and sustained rate per second. */
  connectionBurst: number;
  connectionRatePerSec: number;
  newIdentitiesPerIpPerHour: number;
  messageBurst: number;
  messageRatePerSec: number;
  connectRequestsPerMinute: number;
  connectRequestsPerHour: number;
  relayBusyBufferedBytes: number;
  hardBufferedBytes: number;
  maxInvalidFrames: number;
  presenceSubsPerMinute: number;
  presenceNewIdsPerHour: number;
  pingIntervalMs: number;
  registerTimeoutMs: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  /** `host[:port]` names clients may dial. Empty: the Host header of each connection is accepted. */
  publicNames: string[];
  dataDir: string;
  /** Explicit registry file; null = `<dataDir>/registry.sqlite` or `<dataDir>/registry.json`. */
  registryPath: string | null;
  registryBackend: RegistryBackend;
  trustedProxyHops: number;
  stunUrls: string[];
  turnUrls: string[];
  turnSecret: string | null;
  turnTtlSec: number;
  limits: ServerLimitsConfig;
  logLevel: LogThreshold;
  /** 0 = no periodic `stats` log line. */
  statsIntervalMs: number;
  shutdownGraceMs: number;
}

export const DEFAULT_LIMITS: ServerLimitsConfig = {
  maxConnections: 50_000,
  maxConnectionsPerIp: SERVER_LIMITS.maxConnectionsPerIp,
  connectionBurst: 30,
  connectionRatePerSec: 1,
  newIdentitiesPerIpPerHour: SERVER_LIMITS.newIdentitiesPerIpPerHour,
  messageBurst: SERVER_LIMITS.messageBurst,
  messageRatePerSec: SERVER_LIMITS.messageRefillPerSec,
  connectRequestsPerMinute: SERVER_LIMITS.connectRequestsPerMinute,
  connectRequestsPerHour: SERVER_LIMITS.connectRequestsPerHour,
  relayBusyBufferedBytes: SERVER_LIMITS.relayBusyBufferedBytes,
  hardBufferedBytes: SERVER_LIMITS.hardBufferedBytes,
  maxInvalidFrames: SERVER_LIMITS.maxInvalidFrames,
  presenceSubsPerMinute: SERVER_LIMITS.presenceSubsPerMinute,
  presenceNewIdsPerHour: SERVER_LIMITS.presenceNewIdsPerHour,
  pingIntervalMs: SIGNALING_PING_INTERVAL_MS,
  registerTimeoutMs: SIGNALING_REGISTER_TIMEOUT_MS,
};

export function defaultServerConfig(): ServerConfig {
  return {
    host: '0.0.0.0',
    port: DEFAULT_SIGNALING_PORT,
    publicNames: [],
    dataDir: './data',
    registryPath: null,
    registryBackend: 'auto',
    trustedProxyHops: 0,
    stunUrls: [],
    turnUrls: [],
    turnSecret: null,
    turnTtlSec: ICE_DEFAULT_TTL_SEC,
    limits: { ...DEFAULT_LIMITS },
    logLevel: 'info',
    statsIntervalMs: 0,
    shutdownGraceMs: 5000,
  };
}

// ---------------------------------------------------------------------------------------------
// option table: one row per setting = one flag + one environment variable + one help line
// ---------------------------------------------------------------------------------------------

interface ParseState {
  config: ServerConfig;
  turnSecretFile: string | null;
  errors: string[];
  warnings: string[];
}

interface OptionSpec {
  flag: string;
  /** Canonical environment variable. */
  env: string;
  /** Older unprefixed name that is still read (the canonical one wins). */
  legacyEnv?: string;
  /** Placeholder of the value in --help. */
  arg: string;
  /** May be given several times; values may also be separated by commas or spaces. */
  list?: boolean;
  group: 'Network' | 'Registry' | 'ICE (STUN / TURN)' | 'Limits' | 'Logging';
  help: string;
  /** Default shown in --help. */
  def?: string;
  /** Never echoed by --print-config or error messages. */
  secret?: boolean;
  apply(state: ParseState, values: string[], source: string): void;
}

function intOption(source: string, raw: string, min: number, max: number, errors: string[]): number | null {
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) {
    errors.push(`${source}: expected a whole number, got ${JSON.stringify(raw)}`);
    return null;
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    errors.push(`${source}: must be between ${min} and ${max}`);
    return null;
  }
  return value;
}

function numberOption(source: string, raw: string, min: number, max: number, errors: string[]): number | null {
  const text = raw.trim();
  const value = Number(text);
  if (text === '' || !Number.isFinite(value) || value < min || value > max) {
    errors.push(`${source}: expected a number between ${min} and ${max}, got ${JSON.stringify(raw)}`);
    return null;
  }
  return value;
}

/** The single value of a non-list option (the last one given wins). */
const last = (values: string[]): string => values[values.length - 1] ?? '';

/**
 * A public name as the operator wrote it -> the name clients sign (`URL.host` of the ws:// or
 * wss:// URL they dial). Accepts a bare `host[:port]` or a ws/wss/http/https URL.
 */
export function normalizePublicName(input: string): { name: string } | { error: string } {
  const text = input.trim();
  if (text === '') return { error: 'empty name' };
  if (text.includes('://')) {
    const url = text.replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
    const name = serverNameFromUrl(url);
    return name && ServerNameSchema.safeParse(name).success ? { name } : { error: `not a valid server URL: ${JSON.stringify(input)}` };
  }
  const name = text.toLowerCase();
  if (name.length > SERVER_NAME_MAX || !ServerNameSchema.safeParse(name).success || serverNameFromUrl(`ws://${name}/`) === null) {
    return { error: `not a valid host[:port]: ${JSON.stringify(input)}` };
  }
  return { name };
}

const limitInt = (key: keyof ServerLimitsConfig, min: number, max: number) =>
  (state: ParseState, values: string[], source: string): void => {
    const value = intOption(source, last(values), min, max, state.errors);
    if (value !== null) state.config.limits[key] = value;
  };

const limitNumber = (key: keyof ServerLimitsConfig, min: number, max: number) =>
  (state: ParseState, values: string[], source: string): void => {
    const value = numberOption(source, last(values), min, max, state.errors);
    if (value !== null) state.config.limits[key] = value;
  };

export const OPTIONS: readonly OptionSpec[] = [
  {
    flag: '--host', env: 'GALMADESK_HOST', legacyEnv: 'HOST', arg: '<address>', group: 'Network', def: '0.0.0.0',
    help: 'Address to listen on. Use 127.0.0.1 when a reverse proxy on the same machine terminates TLS.',
    apply: (s, v, source) => {
      const host = last(v).trim();
      if (host === '' || /\s/.test(host)) s.errors.push(`${source}: not an address`);
      else s.config.host = host;
    },
  },
  {
    flag: '--port', env: 'GALMADESK_PORT', legacyEnv: 'PORT', arg: '<port>', group: 'Network', def: String(DEFAULT_SIGNALING_PORT),
    help: 'TCP port (0 = any free port; the chosen port is in the "listening" log line).',
    apply: (s, v, source) => {
      const port = intOption(source, last(v), 0, 65535, s.errors);
      if (port !== null) s.config.port = port;
    },
  },
  {
    flag: '--public-name', env: 'GALMADESK_PUBLIC_NAMES', legacyEnv: 'SERVER_NAME', arg: '<host[:port]>', list: true, group: 'Network',
    help: 'Name clients dial, exactly as in their server URL (wss://signal.example.com/ws -> signal.example.com; ws://203.0.113.10:42562/ws -> 203.0.113.10:42562). Repeatable. The name is part of every signed registration. Without it the Host header of each connection is accepted: fine on a LAN, not on an Internet-facing server.',
    apply: (s, v, source) => {
      const names: string[] = [];
      for (const raw of v) {
        const result = normalizePublicName(raw);
        if ('error' in result) { s.errors.push(`${source}: ${result.error}`); continue; }
        if (/:(80|443)$/.test(result.name)) s.warnings.push(`${source}: "${result.name}" ends in a default port; a client that dials wss://host/ws (or ws://host/ws) signs the name WITHOUT the port, so you probably want the name without it`);
        if (!names.includes(result.name)) names.push(result.name);
      }
      if (names.length > 32) s.errors.push(`${source}: at most 32 names`);
      else s.config.publicNames = names;
    },
  },
  {
    flag: '--trusted-proxy-hops', env: 'GALMADESK_TRUSTED_PROXY_HOPS', legacyEnv: 'TRUST_PROXY_HOPS', arg: '<n>', group: 'Network', def: '0',
    help: 'Number of reverse proxies YOU run in front of the server (Caddy or nginx = 1). The client address is then read from X-Forwarded-For, counted from the right. 0 = use the socket address. A wrong value lets clients fake their address (too high) or makes all clients share the per-address limits (too low).',
    apply: (s, v, source) => {
      const hops = intOption(source, last(v), 0, 8, s.errors);
      if (hops !== null) s.config.trustedProxyHops = hops;
    },
  },
  {
    flag: '--data-dir', env: 'GALMADESK_DATA_DIR', legacyEnv: 'DATA_DIR', arg: '<dir>', group: 'Registry', def: './data',
    help: 'Directory of the registry (device id <-> public key). Back this up: it is the only state.',
    apply: (s, v, source) => {
      if (last(v).trim() === '') s.errors.push(`${source}: empty path`);
      else s.config.dataDir = last(v);
    },
  },
  {
    flag: '--registry', env: 'GALMADESK_REGISTRY', arg: '<file>', group: 'Registry', def: '<data-dir>/registry.sqlite or registry.json',
    help: 'Registry file, when it should not live in the data directory.',
    apply: (s, v, source) => {
      if (last(v).trim() === '') s.errors.push(`${source}: empty path`);
      else s.config.registryPath = last(v);
    },
  },
  {
    flag: '--registry-backend', env: 'GALMADESK_REGISTRY_BACKEND', legacyEnv: 'STORE', arg: '<auto|sqlite|json>', group: 'Registry', def: 'auto',
    help: 'sqlite = node:sqlite in WAL mode; json = one atomically replaced JSON file; auto = keep whichever file already exists, otherwise sqlite when this Node has it, otherwise json.',
    apply: (s, v, source) => {
      const backend = last(v).trim().toLowerCase();
      if (backend === 'auto' || backend === 'sqlite' || backend === 'json') s.config.registryBackend = backend;
      else s.errors.push(`${source}: expected auto, sqlite or json`);
    },
  },
  {
    flag: '--stun', env: 'GALMADESK_STUN_URLS', legacyEnv: 'STUN_URLS', arg: '<stun:host:port>', list: true, group: 'ICE (STUN / TURN)',
    help: 'STUN URL handed to clients. Repeatable. Needs no secret. There is no default: no third-party server is ever contacted unless you list it.',
    apply: (s, v) => { s.config.stunUrls = [...new Set(v)]; },
  },
  {
    flag: '--turn', env: 'GALMADESK_TURN_URLS', legacyEnv: 'TURN_URLS', arg: '<turn:host:port?transport=udp>', list: true, group: 'ICE (STUN / TURN)',
    help: 'TURN URL handed to clients (turn: or turns:). Repeatable. Requires the shared secret.',
    apply: (s, v) => { s.config.turnUrls = [...new Set(v)]; },
  },
  {
    flag: '--turn-secret', env: 'GALMADESK_TURN_SECRET', legacyEnv: 'TURN_SECRET', arg: '<secret>', group: 'ICE (STUN / TURN)', secret: true,
    help: 'Shared secret of the TURN server (coturn "static-auth-secret"). Prefer the environment variable or --turn-secret-file: a flag is visible in the process list.',
    apply: (s, v, source) => {
      if (last(v) === '') s.errors.push(`${source}: empty secret`);
      else s.config.turnSecret = last(v);
    },
  },
  {
    flag: '--turn-secret-file', env: 'GALMADESK_TURN_SECRET_FILE', arg: '<file>', group: 'ICE (STUN / TURN)',
    help: 'File containing the shared secret (first line). For Docker/Kubernetes secrets.',
    apply: (s, v, source) => {
      if (last(v).trim() === '') s.errors.push(`${source}: empty path`);
      else s.turnSecretFile = last(v);
    },
  },
  {
    flag: '--turn-ttl', env: 'GALMADESK_TURN_TTL_SEC', arg: '<seconds>', group: 'ICE (STUN / TURN)', def: String(ICE_DEFAULT_TTL_SEC),
    help: 'Lifetime of the TURN credentials (60 .. 604800). Relays already allocated keep working after expiry.',
    apply: (s, v, source) => {
      const ttl = intOption(source, last(v), 60, 7 * 86_400, s.errors);
      if (ttl !== null) s.config.turnTtlSec = ttl;
    },
  },
  { flag: '--max-connections', env: 'GALMADESK_MAX_CONNECTIONS', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.maxConnections), help: 'Simultaneous connections in total.', apply: limitInt('maxConnections', 1, 1_000_000) },
  { flag: '--max-connections-per-ip', env: 'GALMADESK_MAX_CONNECTIONS_PER_IP', legacyEnv: 'MAX_CONNECTIONS_PER_IP', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.maxConnectionsPerIp), help: 'Simultaneous connections per client address (IPv6: per /64).', apply: limitInt('maxConnectionsPerIp', 1, 1_000_000) },
  { flag: '--connection-burst', env: 'GALMADESK_CONNECTION_BURST', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.connectionBurst), help: 'New connections one address may open in a burst.', apply: limitInt('connectionBurst', 1, 1_000_000) },
  { flag: '--connection-rate', env: 'GALMADESK_CONNECTION_RATE', arg: '<per-second>', group: 'Limits', def: String(DEFAULT_LIMITS.connectionRatePerSec), help: 'New connections per second and address once the burst is used up.', apply: limitNumber('connectionRatePerSec', 0.001, 1_000_000) },
  { flag: '--new-identities-per-hour', env: 'GALMADESK_NEW_IDENTITIES_PER_HOUR', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.newIdentitiesPerIpPerHour), help: 'Never-seen device keys one address may register per hour (each one takes an id for good).', apply: limitInt('newIdentitiesPerIpPerHour', 1, 1_000_000) },
  { flag: '--message-burst', env: 'GALMADESK_MESSAGE_BURST', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.messageBurst), help: 'Frames one connection may send in a burst.', apply: limitInt('messageBurst', 1, 10_000_000) },
  { flag: '--message-rate', env: 'GALMADESK_MESSAGE_RATE', arg: '<per-second>', group: 'Limits', def: String(DEFAULT_LIMITS.messageRatePerSec), help: 'Frames per second and connection once the burst is used up; more are dropped and reported.', apply: limitNumber('messageRatePerSec', 0.001, 10_000_000) },
  { flag: '--connect-requests-per-minute', env: 'GALMADESK_CONNECT_REQUESTS_PER_MINUTE', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.connectRequestsPerMinute), help: 'Connection requests one device may send per minute.', apply: limitInt('connectRequestsPerMinute', 1, 1_000_000) },
  { flag: '--connect-requests-per-hour', env: 'GALMADESK_CONNECT_REQUESTS_PER_HOUR', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.connectRequestsPerHour), help: 'Connection requests one device may send per hour.', apply: limitInt('connectRequestsPerHour', 1, 1_000_000) },
  { flag: '--busy-buffer-bytes', env: 'GALMADESK_BUSY_BUFFER_BYTES', arg: '<bytes>', group: 'Limits', def: String(DEFAULT_LIMITS.relayBusyBufferedBytes), help: 'A relay towards a device with more than this queued is refused with "busy".', apply: limitInt('relayBusyBufferedBytes', 1024, 1 << 30) },
  { flag: '--hard-buffer-bytes', env: 'GALMADESK_HARD_BUFFER_BYTES', arg: '<bytes>', group: 'Limits', def: String(DEFAULT_LIMITS.hardBufferedBytes), help: 'A connection with more than this queued is closed.', apply: limitInt('hardBufferedBytes', 1024, 1 << 30) },
  { flag: '--max-invalid-frames', env: 'GALMADESK_MAX_INVALID_FRAMES', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.maxInvalidFrames), help: 'Invalid frames tolerated on a registered connection before it is closed.', apply: limitInt('maxInvalidFrames', 0, 1_000_000) },
  { flag: '--presence-subs-per-minute', env: 'GALMADESK_PRESENCE_SUBS_PER_MINUTE', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.presenceSubsPerMinute), help: 'Presence subscription lists one connection may send per minute.', apply: limitInt('presenceSubsPerMinute', 1, 1_000_000) },
  { flag: '--presence-new-ids-per-hour', env: 'GALMADESK_PRESENCE_NEW_IDS_PER_HOUR', arg: '<n>', group: 'Limits', def: String(DEFAULT_LIMITS.presenceNewIdsPerHour), help: 'Device ids one device, and one client address, may start watching per hour (ids it watched before are free). Keeps the server from being used to find out which ids exist.', apply: limitInt('presenceNewIdsPerHour', 1, 100_000_000) },
  { flag: '--ping-interval-ms', env: 'GALMADESK_PING_INTERVAL_MS', legacyEnv: 'HEARTBEAT_MS', arg: '<ms>', group: 'Limits', def: String(DEFAULT_LIMITS.pingIntervalMs), help: 'WebSocket ping period; a peer that missed the previous ping is dropped. Keep it below the idle timeout of every proxy in front.', apply: limitInt('pingIntervalMs', 100, 600_000) },
  { flag: '--register-timeout-ms', env: 'GALMADESK_REGISTER_TIMEOUT_MS', arg: '<ms>', group: 'Limits', def: String(DEFAULT_LIMITS.registerTimeoutMs), help: 'Time a new connection has to register.', apply: limitInt('registerTimeoutMs', 100, 600_000) },
  {
    flag: '--shutdown-grace-ms', env: 'GALMADESK_SHUTDOWN_GRACE_MS', arg: '<ms>', group: 'Limits', def: '5000',
    help: 'On SIGTERM/SIGINT: time given to clients to close (they get close code 1001) before sockets are cut.',
    apply: (s, v, source) => {
      const ms = intOption(source, last(v), 0, 600_000, s.errors);
      if (ms !== null) s.config.shutdownGraceMs = ms;
    },
  },
  {
    flag: '--log-level', env: 'GALMADESK_LOG_LEVEL', legacyEnv: 'LOG_LEVEL', arg: '<level>', group: 'Logging', def: 'info',
    help: `One of ${LOG_THRESHOLDS.join(', ')}. Logs are JSON lines on stdout and never contain message contents or keys; "debug" adds one line per registration and per relayed message (ids, type, size).`,
    apply: (s, v, source) => {
      const level = last(v).trim().toLowerCase() as LogThreshold;
      if (LOG_THRESHOLDS.includes(level)) s.config.logLevel = level;
      else s.errors.push(`${source}: expected one of ${LOG_THRESHOLDS.join(', ')}`);
    },
  },
  {
    flag: '--stats-interval-ms', env: 'GALMADESK_STATS_INTERVAL_MS', legacyEnv: 'STATS_INTERVAL_MS', arg: '<ms>', group: 'Logging', def: '0 (off)',
    help: 'Period of a "stats" log line with counters (connections, relayed messages, memory).',
    apply: (s, v, source) => {
      const ms = intOption(source, last(v), 0, 86_400_000, s.errors);
      if (ms !== null) s.config.statsIntervalMs = ms;
    },
  },
];

const BY_FLAG = new Map(OPTIONS.map((option) => [option.flag, option]));

export type CliRequest =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'error'; errors: string[] }
  | { kind: 'run'; config: ServerConfig; warnings: string[]; printConfig: boolean };

export interface ParseDeps {
  /** Reads the TURN secret file (throws when unreadable). */
  readFile?: (path: string) => string;
}

const splitList = (value: string): string[] => value.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);

/** `argv` without the node binary and the script (i.e. `process.argv.slice(2)`). */
export function parseServerConfig(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, deps: ParseDeps = {}): CliRequest {
  const state: ParseState = { config: defaultServerConfig(), turnSecretFile: null, errors: [], warnings: [] };
  let printConfig = false;

  // 1. environment (an empty variable counts as unset, so compose files can pass ${VAR:-} through)
  for (const option of OPTIONS) {
    const name = env[option.env] !== undefined && env[option.env] !== '' ? option.env : option.legacyEnv;
    const raw = name === undefined ? undefined : env[name];
    if (name === undefined || raw === undefined || raw === '') continue;
    option.apply(state, option.list ? splitList(raw) : [raw], name);
  }

  // 2. flags
  const fromFlags = new Map<OptionSpec, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--help' || token === '-h') return { kind: 'help' };
    if (token === '--version' || token === '-V') return { kind: 'version' };
    if (token === '--print-config') { printConfig = true; continue; }
    if (!token.startsWith('--')) {
      state.errors.push(`unexpected argument ${JSON.stringify(token)}`);
      continue;
    }
    const eq = token.indexOf('=');
    const flag = eq < 0 ? token : token.slice(0, eq);
    const option = BY_FLAG.get(flag);
    if (!option) {
      state.errors.push(`unknown option ${flag}`);
      continue;
    }
    let value: string;
    if (eq >= 0) value = token.slice(eq + 1);
    else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        state.errors.push(`${flag}: missing value`);
        continue;
      }
      value = next;
      i++;
    }
    const values = fromFlags.get(option) ?? [];
    values.push(...(option.list ? value.split(',').map((part) => part.trim()).filter(Boolean) : [value]));
    fromFlags.set(option, values);
  }
  for (const [option, values] of fromFlags) option.apply(state, values, option.flag);

  // 3. cross-checks
  const { config } = state;
  if (config.turnSecret === null && state.turnSecretFile !== null) {
    try {
      const secret = (deps.readFile ?? (() => { throw new Error('no file reader'); }))(state.turnSecretFile).split(/\r?\n/)[0]!.trim();
      if (secret === '') state.errors.push('--turn-secret-file: the file is empty');
      else config.turnSecret = secret;
    } catch {
      state.errors.push(`--turn-secret-file: cannot read ${JSON.stringify(state.turnSecretFile)}`);
    }
  }
  for (const problem of iceConfigProblems({ stunUrls: config.stunUrls, turnUrls: config.turnUrls, turnSecret: config.turnSecret ?? undefined, ttlSec: config.turnTtlSec })) {
    state.errors.push(`ICE servers: ${problem}`);
  }
  if (config.turnSecret !== null && config.turnUrls.length === 0) {
    state.warnings.push('a TURN secret is set but no TURN URL (--turn / GALMADESK_TURN_URLS): clients will get no TURN server');
  }
  if (config.limits.hardBufferedBytes < config.limits.relayBusyBufferedBytes) {
    state.errors.push('--hard-buffer-bytes must not be smaller than --busy-buffer-bytes');
  }
  if (config.publicNames.length === 0) {
    state.warnings.push('no public name configured: the Host header of each connection is accepted as the server name (fine on a LAN; set --public-name on an Internet-facing server)');
  }
  if (state.errors.length > 0) return { kind: 'error', errors: state.errors };
  return { kind: 'run', config, warnings: state.warnings, printConfig };
}

/** The effective configuration for logs and --print-config: the TURN secret is never included. */
export function redactedConfig(config: ServerConfig): Record<string, unknown> {
  const { turnSecret, ...rest } = config;
  return { ...rest, turnSecret: turnSecret === null ? null : '[set]' };
}

function wrap(text: string, width: number, indent: string): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line === '' ? word : `${line} ${word}`;
  }
  if (line !== '') lines.push(line);
  return lines.map((l) => indent + l).join('\n');
}

export function helpText(version: string): string {
  const out: string[] = [
    `GalmaDesk signaling server ${version}`,
    '',
    'Usage: node galmadesk-server.mjs [options]',
    '',
    'Introduces GalmaDesk devices to each other: registers device keys, tells who is online and passes',
    'the connection handshake between two devices. It never sees screens, keystrokes, files or',
    'passwords: those travel end to end between the devices.',
    '',
    'Every option is a flag or an environment variable; a flag wins. List options may be repeated or',
    'given as one comma-separated value.',
  ];
  let group = '';
  for (const option of OPTIONS) {
    if (option.group !== group) {
      group = option.group;
      out.push('', `${group}:`);
    }
    out.push(`  ${option.flag} ${option.arg}`);
    const env = option.legacyEnv ? `${option.env} (also ${option.legacyEnv})` : option.env;
    out.push(wrap(`${option.help}`, 88, '      '));
    const envLine = `      env: ${env}`;
    if (option.def === undefined) out.push(envLine);
    else if (envLine.length + 12 + option.def.length <= 100) out.push(`${envLine}   default: ${option.def}`);
    else out.push(envLine, `      default: ${option.def}`);
  }
  out.push(
    '',
    'Other:',
    '  --print-config    Print the effective configuration (without the secret) and exit.',
    '  --version, -V     Print the version and exit.',
    '  --help, -h        Print this text and exit.',
    '',
    'Endpoints: WebSocket /ws (signaling), GET /health (JSON, 200 "ok" or 503 "draining").',
    'Signals: SIGTERM or SIGINT closes every client with code 1001 and exits 0; a second signal exits',
    'at once.',
    '',
    'Examples:',
    '  node galmadesk-server.mjs --public-name signal.example.com --trusted-proxy-hops 1 \\',
    '      --stun stun:turn.example.com:3478 --turn "turn:turn.example.com:3478?transport=udp" \\',
    '      --turn-secret-file /run/secrets/turn_secret',
    '  GALMADESK_PORT=42562 GALMADESK_DATA_DIR=/var/lib/galmadesk node galmadesk-server.mjs',
  );
  return out.join('\n');
}
