import { describe, expect, it } from 'vitest';
import { DEFAULT_SIGNALING_PORT, ICE_DEFAULT_TTL_SEC, SERVER_LIMITS, SIGNALING_PING_INTERVAL_MS, SIGNALING_REGISTER_TIMEOUT_MS } from '@shared/constants';
import { OPTIONS, defaultServerConfig, helpText, normalizePublicName, parseServerConfig, redactedConfig, type CliRequest, type ServerConfig } from './config';

function run(argv: string[], env: Record<string, string> = {}, files: Record<string, string> = {}): ServerConfig {
  const result = parse(argv, env, files);
  if (result.kind !== 'run') throw new Error(`expected a configuration, got ${JSON.stringify(result)}`);
  return result.config;
}

function parse(argv: string[], env: Record<string, string> = {}, files: Record<string, string> = {}): CliRequest {
  return parseServerConfig(argv, env, { readFile: (path) => { if (path in files) return files[path]!; throw new Error('ENOENT'); } });
}

function errors(argv: string[], env: Record<string, string> = {}): string[] {
  const result = parse(argv, env);
  if (result.kind !== 'error') throw new Error(`expected errors, got ${result.kind}`);
  return result.errors;
}

describe('server configuration: defaults', () => {
  it('come from the shared constants', () => {
    const config = run([]);
    expect(config).toEqual(defaultServerConfig());
    expect(config.port).toBe(DEFAULT_SIGNALING_PORT);
    expect(config.port).toBe(42562);
    expect(config.host).toBe('0.0.0.0');
    expect(config.turnTtlSec).toBe(ICE_DEFAULT_TTL_SEC);
    expect(config.limits).toMatchObject({
      maxConnectionsPerIp: SERVER_LIMITS.maxConnectionsPerIp,
      newIdentitiesPerIpPerHour: SERVER_LIMITS.newIdentitiesPerIpPerHour,
      messageBurst: SERVER_LIMITS.messageBurst,
      messageRatePerSec: SERVER_LIMITS.messageRefillPerSec,
      connectRequestsPerMinute: SERVER_LIMITS.connectRequestsPerMinute,
      connectRequestsPerHour: SERVER_LIMITS.connectRequestsPerHour,
      relayBusyBufferedBytes: SERVER_LIMITS.relayBusyBufferedBytes,
      hardBufferedBytes: SERVER_LIMITS.hardBufferedBytes,
      maxInvalidFrames: SERVER_LIMITS.maxInvalidFrames,
      pingIntervalMs: SIGNALING_PING_INTERVAL_MS,
      registerTimeoutMs: SIGNALING_REGISTER_TIMEOUT_MS,
    });
    expect(config).toMatchObject({ publicNames: [], stunUrls: [], turnUrls: [], turnSecret: null, registryBackend: 'auto', registryPath: null, trustedProxyHops: 0, logLevel: 'info' });
  });

  it('without a public name the result carries a warning about the Host header fallback', () => {
    const result = parse([]);
    expect(result.kind === 'run' && result.warnings.some((w) => w.includes('Host header'))).toBe(true);
    const named = parse(['--public-name', 'signal.example.com']);
    expect(named.kind === 'run' && named.warnings).toEqual([]);
  });
});

describe('server configuration: flags', () => {
  it('accepts "--flag value" and "--flag=value" for every kind of option', () => {
    const config = run([
      '--host', '127.0.0.1', '--port=8443', '--public-name', 'signal.example.com', '--public-name=other.example.com:8443',
      '--data-dir', '/var/lib/galmadesk', '--registry', '/srv/reg.sqlite', '--registry-backend', 'sqlite', '--trusted-proxy-hops', '1',
      '--stun', 'stun:turn.example.com:3478', '--turn', 'turn:turn.example.com:3478?transport=udp', '--turn=turns:turn.example.com:5349?transport=tcp',
      '--turn-secret', 'north', '--turn-ttl', '600', '--log-level', 'debug', '--stats-interval-ms', '1000', '--shutdown-grace-ms', '250',
    ]);
    expect(config).toMatchObject({
      host: '127.0.0.1', port: 8443, publicNames: ['signal.example.com', 'other.example.com:8443'],
      dataDir: '/var/lib/galmadesk', registryPath: '/srv/reg.sqlite', registryBackend: 'sqlite', trustedProxyHops: 1,
      stunUrls: ['stun:turn.example.com:3478'],
      turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349?transport=tcp'],
      turnSecret: 'north', turnTtlSec: 600, logLevel: 'debug', statsIntervalMs: 1000, shutdownGraceMs: 250,
    });
  });

  it('every limit has a flag', () => {
    const config = run([
      '--max-connections', '100', '--max-connections-per-ip', '5', '--connection-burst', '7', '--connection-rate', '0.5',
      '--new-identities-per-hour', '3', '--message-burst', '11', '--message-rate', '2.5', '--connect-requests-per-minute', '4',
      '--connect-requests-per-hour', '9', '--busy-buffer-bytes', '4096', '--hard-buffer-bytes', '8192', '--max-invalid-frames', '2',
      '--ping-interval-ms', '1000', '--register-timeout-ms', '2000', '--presence-subs-per-minute', '12', '--presence-new-ids-per-hour', '50',
    ]);
    expect(config.limits).toEqual({
      maxConnections: 100, maxConnectionsPerIp: 5, connectionBurst: 7, connectionRatePerSec: 0.5, newIdentitiesPerIpPerHour: 3,
      messageBurst: 11, messageRatePerSec: 2.5, connectRequestsPerMinute: 4, connectRequestsPerHour: 9, relayBusyBufferedBytes: 4096,
      hardBufferedBytes: 8192, maxInvalidFrames: 2, pingIntervalMs: 1000, registerTimeoutMs: 2000,
      presenceSubsPerMinute: 12, presenceNewIdsPerHour: 50,
    });
  });

  it('list options: repeated, comma-separated, de-duplicated', () => {
    const config = run(['--stun', 'stun:a.example.com:3478,stun:b.example.com:3478', '--stun', 'stun:a.example.com:3478', '--public-name', 'a.example.com, b.example.com']);
    expect(config.stunUrls).toEqual(['stun:a.example.com:3478', 'stun:b.example.com:3478']);
    expect(config.publicNames).toEqual(['a.example.com', 'b.example.com']);
  });

  it('--help, -h, --version, -V and --print-config', () => {
    expect(parse(['--help'])).toEqual({ kind: 'help' });
    expect(parse(['--port', 'nonsense', '-h'])).toEqual({ kind: 'help' });
    expect(parse(['--version'])).toEqual({ kind: 'version' });
    expect(parse(['-V'])).toEqual({ kind: 'version' });
    expect(parse(['--print-config', '--public-name', 'a.example.com'])).toMatchObject({ kind: 'run', printConfig: true });
    expect(parse(['--public-name', 'a.example.com'])).toMatchObject({ kind: 'run', printConfig: false });
  });

  it('reports every problem at once: unknown options, missing and malformed values, stray arguments', () => {
    expect(errors(['--bogus', '--port', 'abc', 'stray', '--host'])).toEqual([
      'unknown option --bogus',
      'unexpected argument "stray"',
      '--host: missing value',
      '--port: expected a whole number, got "abc"',
    ]);
    expect(errors(['--port', '70000'])).toEqual(['--port: must be between 0 and 65535']);
    expect(errors(['--port', '--host', 'x'])).toEqual(['--port: missing value']);
    expect(errors(['--registry-backend', 'postgres'])[0]).toContain('expected auto, sqlite or json');
    expect(errors(['--log-level', 'chatty'])[0]).toContain('expected one of');
    expect(errors(['--trusted-proxy-hops', '-1'])[0]).toContain('between 0 and 8');
    expect(errors(['--message-rate', 'fast'])[0]).toContain('expected a number');
    expect(errors(['--busy-buffer-bytes', '8192', '--hard-buffer-bytes', '4096'])).toEqual(['--hard-buffer-bytes must not be smaller than --busy-buffer-bytes']);
    expect(errors(['--public-name', 'not a name'])[0]).toContain('--public-name');
  });
});

describe('server configuration: environment', () => {
  it('every option has an environment variable; flags win over the environment', () => {
    const env = {
      GALMADESK_HOST: '127.0.0.1', GALMADESK_PORT: '9000', GALMADESK_PUBLIC_NAMES: 'signal.example.com,alt.example.com', GALMADESK_DATA_DIR: '/data',
      GALMADESK_REGISTRY_BACKEND: 'json', GALMADESK_TRUSTED_PROXY_HOPS: '2', GALMADESK_STUN_URLS: 'stun:turn.example.com:3478',
      GALMADESK_TURN_URLS: 'turn:turn.example.com:3478?transport=udp turn:turn.example.com:3478?transport=tcp', GALMADESK_TURN_SECRET: 'north',
      GALMADESK_TURN_TTL_SEC: '120', GALMADESK_LOG_LEVEL: 'warn', GALMADESK_MAX_CONNECTIONS_PER_IP: '3', GALMADESK_MESSAGE_RATE: '5',
    };
    expect(run([], env)).toMatchObject({
      host: '127.0.0.1', port: 9000, publicNames: ['signal.example.com', 'alt.example.com'], dataDir: '/data', registryBackend: 'json',
      trustedProxyHops: 2, stunUrls: ['stun:turn.example.com:3478'],
      turnUrls: ['turn:turn.example.com:3478?transport=udp', 'turn:turn.example.com:3478?transport=tcp'], turnSecret: 'north', turnTtlSec: 120,
      logLevel: 'warn', limits: { maxConnectionsPerIp: 3, messageRatePerSec: 5 },
    });
    const overridden = run(['--port', '9001', '--public-name', 'flag.example.com', '--log-level=error'], env);
    expect(overridden).toMatchObject({ port: 9001, publicNames: ['flag.example.com'], logLevel: 'error', host: '127.0.0.1' });
    for (const option of OPTIONS) expect(option.env).toMatch(/^GALMADESK_[A-Z_]+$/);
    expect(new Set(OPTIONS.map((o) => o.env)).size).toBe(OPTIONS.length);
    expect(new Set(OPTIONS.map((o) => o.flag)).size).toBe(OPTIONS.length);
  });

  it('still reads the older unprefixed names; the prefixed name wins; an empty variable counts as unset', () => {
    const legacy = { PORT: '8080', HOST: '127.0.0.1', DATA_DIR: '/old', STORE: 'sqlite', SERVER_NAME: 'signal.example.com', TRUST_PROXY_HOPS: '1', TURN_SECRET: 'north', TURN_URLS: 'turn:turn.example.com:3478', STUN_URLS: 'stun:turn.example.com:3478', LOG_LEVEL: 'debug' };
    expect(run([], legacy)).toMatchObject({ port: 8080, host: '127.0.0.1', dataDir: '/old', registryBackend: 'sqlite', publicNames: ['signal.example.com'], trustedProxyHops: 1, turnSecret: 'north', turnUrls: ['turn:turn.example.com:3478'], stunUrls: ['stun:turn.example.com:3478'], logLevel: 'debug' });
    expect(run([], { PORT: '8080', GALMADESK_PORT: '9000' }).port).toBe(9000);
    expect(run([], { PORT: '8080', GALMADESK_PORT: '' }).port).toBe(8080);
    expect(run([], { GALMADESK_TURN_URLS: '', GALMADESK_TURN_SECRET: '', GALMADESK_STUN_URLS: '' })).toMatchObject({ turnUrls: [], turnSecret: null, stunUrls: [] });
    expect(errors([], { GALMADESK_PORT: 'x' })).toEqual(['GALMADESK_PORT: expected a whole number, got "x"']);
  });
});

describe('server configuration: ICE servers', () => {
  it('STUN only needs no secret', () => {
    const config = run(['--stun', 'stun:turn.example.com:3478']);
    expect(config).toMatchObject({ stunUrls: ['stun:turn.example.com:3478'], turnUrls: [], turnSecret: null });
  });

  it('TURN needs the secret; the secret can come from a file (first line)', () => {
    expect(errors(['--turn', 'turn:turn.example.com:3478'])).toEqual(['ICE servers: TURN URLs need the shared secret of the TURN server (coturn static-auth-secret)']);
    expect(run(['--turn', 'turn:turn.example.com:3478', '--turn-secret-file', '/run/secrets/turn'], {}, { '/run/secrets/turn': 'from-file\n' }).turnSecret).toBe('from-file');
    expect(run(['--turn', 'turn:turn.example.com:3478'], { GALMADESK_TURN_SECRET_FILE: '/s' }, { '/s': '  spaced  \nsecond line' }).turnSecret).toBe('spaced');
    expect(errors(['--turn', 'turn:turn.example.com:3478', '--turn-secret-file', '/missing'])[0]).toBe('--turn-secret-file: cannot read "/missing"');
    // an explicit secret wins over the file
    expect(run(['--turn', 'turn:turn.example.com:3478', '--turn-secret', 'explicit', '--turn-secret-file', '/missing']).turnSecret).toBe('explicit');
  });

  it('rejects URLs of the wrong kind, too many URLs and out-of-range lifetimes', () => {
    expect(errors(['--stun', 'turn:turn.example.com:3478'])[0]).toContain('not a STUN URL');
    expect(errors(['--stun', 'https://example.com'])[0]).toContain('not a STUN URL');
    expect(errors(['--turn', 'stun:turn.example.com:3478', '--turn-secret', 's'])[0]).toContain('not a TURN URL');
    expect(errors(['--turn-ttl', '10'])[0]).toContain('between 60 and 604800');
    const many = Array.from({ length: 33 }, (_, i) => `stun:s${i}.example.com:3478`).join(',');
    expect(errors(['--stun', many])[0]).toContain('too many ICE URLs');
  });

  it('a secret without TURN URLs is only a warning', () => {
    const result = parse(['--turn-secret', 'north', '--public-name', 'a.example.com']);
    expect(result.kind === 'run' && result.warnings).toEqual([expect.stringContaining('no TURN URL')]);
  });

  it('the secret never appears in the printable configuration', () => {
    const config = run(['--turn', 'turn:turn.example.com:3478', '--turn-secret', 'do-not-print-me']);
    const printed = JSON.stringify(redactedConfig(config));
    expect(printed).not.toContain('do-not-print-me');
    expect(JSON.parse(printed)).toMatchObject({ turnSecret: '[set]', turnUrls: ['turn:turn.example.com:3478'] });
    expect(redactedConfig(run([])).turnSecret).toBeNull();
  });
});

describe('public names', () => {
  it('are normalised to what a client signs: host[:port] of the URL it dials, lower case, default port dropped', () => {
    expect(normalizePublicName('Signal.Example.com')).toEqual({ name: 'signal.example.com' });
    expect(normalizePublicName('wss://Signal.Example.com/ws')).toEqual({ name: 'signal.example.com' });
    expect(normalizePublicName('wss://signal.example.com:443/ws')).toEqual({ name: 'signal.example.com' });
    expect(normalizePublicName('https://signal.example.com')).toEqual({ name: 'signal.example.com' });
    expect(normalizePublicName('ws://192.168.1.20:42562/ws')).toEqual({ name: '192.168.1.20:42562' });
    expect(normalizePublicName('192.168.1.20:42562')).toEqual({ name: '192.168.1.20:42562' });
    expect(normalizePublicName('[2001:db8::1]:42562')).toEqual({ name: '[2001:db8::1]:42562' });
    for (const bad of ['', '   ', 'has space', 'ftp://signal.example.com', 'user@signal.example.com', 'signal.example.com/ws', 'a'.repeat(300)]) {
      expect('error' in normalizePublicName(bad), bad).toBe(true);
    }
  });

  it('a name that ends in a default port produces a warning', () => {
    const result = parse(['--public-name', 'signal.example.com:443']);
    expect(result.kind === 'run' && result.warnings.some((w) => w.includes('default port'))).toBe(true);
  });
});

describe('--help', () => {
  it('documents every flag with its environment variable and stays within 100 columns', () => {
    const text = helpText('9.9.9');
    expect(text).toContain('GalmaDesk signaling server 9.9.9');
    for (const option of OPTIONS) {
      expect(text, option.flag).toContain(`  ${option.flag} `);
      expect(text, option.env).toContain(option.env);
      if (option.legacyEnv) expect(text).toContain(`(also ${option.legacyEnv})`);
    }
    for (const word of ['--help', '--version', '--print-config', '/health', 'SIGTERM']) expect(text).toContain(word);
    expect(Math.max(...text.split('\n').map((line) => line.length))).toBeLessThanOrEqual(100);
  });
});
