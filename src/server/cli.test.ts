// The standalone server as a whole: command line -> running server -> shutdown, with both
// registry backends, and the build-time version.
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type WebSocket from 'ws';
import { generateIdentity } from '@core/identity';
import { resolveRegistry, runCli, type CliOutcome, type RunningServer } from './cli';
import { TestClient } from './test-client';
import { DEV_SERVER_VERSION, SERVER_VERSION, isValidServerVersion } from './version';

const dirs: string[] = [];
const running: RunningServer[] = [];
const sockets: WebSocket[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'galmadesk-cli-'));
  dirs.push(dir);
  return dir;
}

interface Captured { outcome: CliOutcome; out: string[]; err: string[]; logs: Record<string, unknown>[] }

async function cli(argv: string[], env: Record<string, string> = {}): Promise<Captured> {
  const out: string[] = [];
  const err: string[] = [];
  const outcome = await runCli(argv, env, { out: (line) => out.push(line), err: (line) => err.push(line) });
  if (outcome.kind === 'running') running.push(outcome);
  return { outcome, out, err, get logs() { return out.map((line) => JSON.parse(line) as Record<string, unknown>); } };
}

function started(captured: Captured): RunningServer {
  if (captured.outcome.kind !== 'running') throw new Error(`server did not start: ${captured.out.join('\n')}${captured.err.join('\n')}`);
  return captured.outcome;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of running.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('command line', () => {
  it('--help and --version print and exit 0 without starting anything', async () => {
    const help = await cli(['--help']);
    expect(help.outcome).toEqual({ kind: 'exit', code: 0 });
    expect(help.out.join('\n')).toContain('Usage: node galmadesk-server.mjs');
    expect(help.out.join('\n')).toContain('--public-name');
    const version = await cli(['--version', '--bogus']);
    expect(version.outcome).toEqual({ kind: 'exit', code: 0 });
    expect(version.out).toEqual([SERVER_VERSION]);
  });

  it('the version is the development marker when run from sources and always fits the wire schema', () => {
    expect(SERVER_VERSION).toBe(DEV_SERVER_VERSION);
    expect(isValidServerVersion(SERVER_VERSION)).toBe(true);
    expect(isValidServerVersion('1.2.3-beta+5')).toBe(true);
    expect(isValidServerVersion('1.2.3 beta')).toBe(false);
    expect(isValidServerVersion('')).toBe(false);
  });

  it('configuration errors go to stderr, exit code 2, nothing on stdout', async () => {
    const result = await cli(['--port', 'nope', '--turn', 'turn:turn.example.com:3478']);
    expect(result.outcome).toEqual({ kind: 'exit', code: 2 });
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([
      'galmadesk-server: --port: expected a whole number, got "nope"',
      'galmadesk-server: ICE servers: TURN URLs need the shared secret of the TURN server (coturn static-auth-secret)',
      'galmadesk-server: see --help',
    ]);
  });

  it('--print-config shows the effective configuration without the secret and does not listen', async () => {
    const result = await cli(['--print-config', '--turn', 'turn:turn.example.com:3478'], { GALMADESK_TURN_SECRET: 'not-for-printing', GALMADESK_PUBLIC_NAMES: 'signal.example.com', GALMADESK_PORT: '5000' });
    expect(result.outcome).toEqual({ kind: 'exit', code: 0 });
    const text = result.out.join('\n');
    expect(text).not.toContain('not-for-printing');
    expect(JSON.parse(text)).toMatchObject({ port: 5000, publicNames: ['signal.example.com'], turnSecret: '[set]', warnings: [] });
  });

  it('reads the TURN secret from a file and hands out credentials derived from it', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'secret'), 'file-secret\n');
    const result = await cli(['--port', '0', '--host', '127.0.0.1', '--data-dir', dir, '--public-name', 'signal.example.com', '--turn', 'turn:turn.example.com:3478?transport=udp', '--turn-secret-file', join(dir, 'secret'), '--stun', 'stun:turn.example.com:3478']);
    const server = started(result);
    expect(result.out.join('\n')).not.toContain('file-secret');
    const client = new TestClient(`ws://127.0.0.1:${server.port}/ws`, {}, sockets);
    const registered = await client.register(generateIdentity(), 'signal.example.com');
    expect(registered.iceServers).toHaveLength(2);
    expect(registered.iceServers[1].username).toMatch(new RegExp(`^\\d{10}:${registered.id}$`));
    expect(registered.iceTtlSec).toBe(3600);
  });

  it('a port that is taken: one "startup failed" log line with the code, exit code 1', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as { port: number }).port;
    try {
      const result = await cli(['--port', String(port), '--host', '127.0.0.1', '--data-dir', tempDir(), '--public-name', 'signal.example.com']);
      expect(result.outcome).toEqual({ kind: 'exit', code: 1 });
      expect(result.logs.at(-1)).toMatchObject({ level: 'error', msg: 'startup failed', code: 'EADDRINUSE' });
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

describe('public-name warning (changelog A11)', () => {
  it('without a public name the server starts, logs a warning and accepts the dialled Host', async () => {
    const result = await cli(['--port', '0', '--host', '127.0.0.1', '--data-dir', tempDir(), '--registry-backend', 'json']);
    const server = started(result);
    const warnings = result.logs.filter((line) => line.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ msg: 'configuration', detail: expect.stringContaining('no public name configured') });
    const client = new TestClient(`ws://127.0.0.1:${server.port}/ws`, {}, sockets);
    expect((await client.register(generateIdentity(), `127.0.0.1:${server.port}`)).t).toBe('registered');
  });

  it('with a public name there is no warning, and the listening line names it', async () => {
    const result = await cli(['--port', '0', '--host', '127.0.0.1', '--data-dir', tempDir(), '--public-name', 'wss://Signal.Example.com/ws']);
    started(result);
    expect(result.logs.filter((line) => line.level === 'warn')).toEqual([]);
    expect(result.logs.find((line) => line.msg === 'listening')).toMatchObject({ publicNames: ['signal.example.com'], version: SERVER_VERSION, trustedProxyHops: 0 });
  });
});

describe.each(['json', 'sqlite'] as const)('registry persistence across a restart (%s)', (backend) => {
  it('a device keeps its id; a new device gets another one; shutdown is graceful', async () => {
    const dir = tempDir();
    const argv = ['--port', '0', '--host', '127.0.0.1', '--data-dir', dir, '--registry-backend', backend, '--public-name', 'signal.example.com', '--shutdown-grace-ms', '500'];
    const identity = generateIdentity();

    const first = await cli(argv);
    const server = started(first);
    expect(server.registry).toEqual({ backend, path: join(dir, backend === 'sqlite' ? 'registry.sqlite' : 'registry.json') });
    const client = new TestClient(`ws://127.0.0.1:${server.port}/ws`, {}, sockets);
    const id = (await client.register(identity, 'signal.example.com')).id as string;
    expect(id).toMatch(/^[1-9]\d{8}$/);
    const health = await (await fetch(`http://127.0.0.1:${server.port}/health`)).json() as Record<string, unknown>;
    expect(health).toMatchObject({ status: 'ok', version: SERVER_VERSION, connections: 1, online: 1 });

    await server.close();
    expect((await client.closed).code).toBe(1001);
    expect(first.logs.map((line) => line.msg).slice(-2)).toEqual(['shutting down', 'stopped']);
    expect(existsSync(server.registry.path)).toBe(true);
    if (backend === 'json') expect(readFileSync(server.registry.path, 'utf8')).toContain(id);

    // "auto" finds the existing file and keeps its backend
    const second = await cli(argv.map((arg) => (arg === backend ? 'auto' : arg)));
    const again = started(second);
    expect(again.registry.backend).toBe(backend);
    expect(second.logs.find((line) => line.msg === 'listening')).toMatchObject({ registry: backend, devices: 1 });
    const back = new TestClient(`ws://127.0.0.1:${again.port}/ws`, {}, sockets);
    expect((await back.register(identity, 'signal.example.com')).id).toBe(id);
    const other = new TestClient(`ws://127.0.0.1:${again.port}/ws`, {}, sockets);
    const otherId = (await other.register(generateIdentity(), 'signal.example.com')).id as string;
    expect(otherId).not.toBe(id);
  });
});

describe('resolveRegistry', () => {
  const none = { exists: () => false, sqliteAvailable: true };
  it('explicit backends and paths', () => {
    expect(resolveRegistry({ dataDir: '/d', registryPath: null, registryBackend: 'json' }, none)).toEqual({ backend: 'json', path: join('/d', 'registry.json') });
    expect(resolveRegistry({ dataDir: '/d', registryPath: null, registryBackend: 'sqlite' }, none)).toEqual({ backend: 'sqlite', path: join('/d', 'registry.sqlite') });
    expect(resolveRegistry({ dataDir: '/d', registryPath: '/x/reg.db', registryBackend: 'json' }, none)).toEqual({ backend: 'json', path: '/x/reg.db' });
  });
  it('auto: an existing file decides, then sqlite when available, else json; an explicit *.json path means json', () => {
    const cfg = { dataDir: '/d', registryPath: null, registryBackend: 'auto' as const };
    expect(resolveRegistry(cfg, none).backend).toBe('sqlite');
    expect(resolveRegistry(cfg, { exists: () => false, sqliteAvailable: false }).backend).toBe('json');
    expect(resolveRegistry(cfg, { exists: (path) => path.endsWith('registry.json'), sqliteAvailable: true }).backend).toBe('json');
    expect(resolveRegistry(cfg, { exists: () => true, sqliteAvailable: true }).backend).toBe('sqlite');
    expect(resolveRegistry({ ...cfg, registryPath: '/x/reg.json' }, none)).toEqual({ backend: 'json', path: '/x/reg.json' });
    expect(resolveRegistry({ ...cfg, registryPath: '/x/reg.db' }, none)).toEqual({ backend: 'sqlite', path: '/x/reg.db' });
  });
});
