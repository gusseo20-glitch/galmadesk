// The standalone signaling server as a function: parse the configuration, open the registry,
// listen. Nothing runs at import time (the process entry is ./index.ts), so tests drive it directly.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { helpText, parseServerConfig, redactedConfig, type RegistryBackend, type ServerConfig } from './config';
import { createJsonLogger, type LogFn } from './logger';
import { JsonFileRegistry, SqliteRegistry, type RegistryStore } from './registry-store';
import { createSignalingServer, type SignalingServer } from './server';
import { SERVER_VERSION } from './version';

export interface CliIo {
  /** One line (no trailing newline) for stdout: log lines, --help, --version. */
  out: (line: string) => void;
  /** One line for stderr: configuration errors. */
  err: (line: string) => void;
}

export interface RunningServer {
  readonly kind: 'running';
  readonly port: number;
  readonly server: SignalingServer;
  readonly registry: { backend: 'sqlite' | 'json'; path: string };
  readonly log: LogFn;
  /** Graceful stop: clients get close code 1001, the registry is flushed and closed. */
  close(): Promise<void>;
}

export type CliOutcome = { kind: 'exit'; code: number } | RunningServer;

/** Which registry file a configuration means (pure; `sqliteAvailable` is probed by the caller). */
export function resolveRegistry(config: Pick<ServerConfig, 'dataDir' | 'registryPath' | 'registryBackend'>, probe: { exists: (path: string) => boolean; sqliteAvailable: boolean }): { backend: 'sqlite' | 'json'; path: string } {
  const explicit = config.registryPath;
  const pathFor = (backend: 'sqlite' | 'json'): string => explicit ?? join(config.dataDir, backend === 'sqlite' ? 'registry.sqlite' : 'registry.json');
  let backend: RegistryBackend = config.registryBackend;
  if (backend === 'auto') {
    if (explicit !== null) backend = /\.json$/i.test(explicit) ? 'json' : probe.sqliteAvailable ? 'sqlite' : 'json';
    // Never switch away from data that exists: a different file would hand out new ids to every device.
    else if (probe.exists(pathFor('sqlite'))) backend = 'sqlite';
    else if (probe.exists(pathFor('json'))) backend = 'json';
    else backend = probe.sqliteAvailable ? 'sqlite' : 'json';
  }
  return { backend, path: pathFor(backend) };
}

async function sqliteAvailable(): Promise<boolean> {
  try {
    await import('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

export async function openRegistry(config: Pick<ServerConfig, 'dataDir' | 'registryPath' | 'registryBackend'>): Promise<{ store: RegistryStore; backend: 'sqlite' | 'json'; path: string }> {
  const hasSqlite = config.registryBackend === 'json' ? false : await sqliteAvailable();
  if (config.registryBackend === 'sqlite' && !hasSqlite) throw new Error('this Node.js has no node:sqlite module (needs Node >= 22.13); use --registry-backend json');
  const { backend, path } = resolveRegistry(config, { exists: existsSync, sqliteAvailable: hasSqlite });
  mkdirSync(dirname(path), { recursive: true });
  const store: RegistryStore = backend === 'sqlite' ? await SqliteRegistry.open({ path }) : new JsonFileRegistry({ path });
  return { store, backend, path };
}

/** Starts a server from an already validated configuration. Rejects when the registry cannot be opened or the port cannot be bound. */
export async function startFromConfig(config: ServerConfig, io: Pick<CliIo, 'out'>, warnings: readonly string[] = []): Promise<RunningServer> {
  const log = createJsonLogger({ level: config.logLevel, write: io.out });
  for (const warning of warnings) log('warn', 'configuration', { detail: warning });
  const { store, backend, path } = await openRegistry(config);
  const limits = config.limits;
  let server: SignalingServer;
  try {
    server = createSignalingServer({
      store,
      serverNames: config.publicNames,
      serverVersion: SERVER_VERSION,
      trustedProxyHops: config.trustedProxyHops,
      heartbeatMs: limits.pingIntervalMs,
      registerTimeoutMs: limits.registerTimeoutMs,
      maxConnections: limits.maxConnections,
      maxConnectionsPerIp: limits.maxConnectionsPerIp,
      connectRate: { capacity: limits.connectionBurst, refillPerSec: limits.connectionRatePerSec },
      newDeviceRate: { capacity: limits.newIdentitiesPerIpPerHour, refillPerSec: limits.newIdentitiesPerIpPerHour / 3600 },
      messageRate: { capacity: limits.messageBurst, refillPerSec: limits.messageRatePerSec },
      connectRequestMinuteRate: { capacity: limits.connectRequestsPerMinute, refillPerSec: limits.connectRequestsPerMinute / 60 },
      connectRequestHourRate: { capacity: limits.connectRequestsPerHour, refillPerSec: limits.connectRequestsPerHour / 3600 },
      maxInvalidFrames: limits.maxInvalidFrames,
      presenceSubRate: { capacity: limits.presenceSubsPerMinute, refillPerSec: limits.presenceSubsPerMinute / 60 },
      presenceNewIdRate: { capacity: limits.presenceNewIdsPerHour, refillPerSec: limits.presenceNewIdsPerHour / 3600 },
      highWaterMark: limits.relayBusyBufferedBytes,
      hardWaterMark: limits.hardBufferedBytes,
      ice: { stunUrls: config.stunUrls, turnUrls: config.turnUrls, turnSecret: config.turnSecret ?? undefined, ttlSec: config.turnTtlSec },
      log,
    });
  } catch (error) {
    await store.close();
    throw error;
  }
  let port: number;
  try {
    ({ port } = await server.listen(config.port, config.host));
  } catch (error) {
    await store.close();
    throw error;
  }
  log('info', 'listening', {
    port, host: config.host, version: SERVER_VERSION, publicNames: config.publicNames, trustedProxyHops: config.trustedProxyHops,
    registry: backend, devices: store.count(), stunUrls: config.stunUrls.length, turnUrls: config.turnUrls.length,
  });
  const statsTimer = config.statsIntervalMs > 0 ? setInterval(() => log('info', 'stats', server.stats()), config.statsIntervalMs) : undefined;
  statsTimer?.unref();
  let closing: Promise<void> | undefined;
  return {
    kind: 'running',
    port,
    server,
    registry: { backend, path },
    log,
    close(): Promise<void> {
      closing ??= (async () => {
        clearInterval(statsTimer);
        log('info', 'shutting down', server.stats());
        await server.close(config.shutdownGraceMs);
        log('info', 'stopped');
      })();
      return closing;
    },
  };
}

/** The whole command line: --help, --version, --print-config, configuration errors (exit 2), or a running server. */
export async function runCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, io: CliIo): Promise<CliOutcome> {
  const request = parseServerConfig(argv, env, { readFile: (path) => readFileSync(path, 'utf8') });
  if (request.kind === 'help') {
    io.out(helpText(SERVER_VERSION));
    return { kind: 'exit', code: 0 };
  }
  if (request.kind === 'version') {
    io.out(SERVER_VERSION);
    return { kind: 'exit', code: 0 };
  }
  if (request.kind === 'error') {
    for (const error of request.errors) io.err(`galmadesk-server: ${error}`);
    io.err('galmadesk-server: see --help');
    return { kind: 'exit', code: 2 };
  }
  if (request.printConfig) {
    io.out(JSON.stringify({ version: SERVER_VERSION, ...redactedConfig(request.config), warnings: request.warnings }, null, 2));
    return { kind: 'exit', code: 0 };
  }
  try {
    return await startFromConfig(request.config, io, request.warnings);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const log = createJsonLogger({ level: request.config.logLevel === 'silent' ? 'error' : request.config.logLevel, write: io.out });
    log('error', 'startup failed', { code, detail: error instanceof Error ? error.message : String(error) });
    return { kind: 'exit', code: 1 };
  }
}
