import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { startServer, type EmbeddedServer } from './embed';
import { registrationMessage } from './server';
import { generateIdentity, sign } from '@core/identity';
import { b64u, fromB64u } from '@core/encoding';
import { ServerToClientSchema } from '@shared/protocol';

const dirs: string[] = [];
const servers: EmbeddedServer[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'galmadesk-embed-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('embedded signaling server', () => {
  it('listens on a free port, accepts the dialled host as server name and keeps the id in dataDir', async () => {
    const dataDir = join(tempDir(), 'nested', 'registry');
    const identity = generateIdentity();
    const register = async (server: EmbeddedServer): Promise<string> => {
      const serverName = `127.0.0.1:${server.port}`;
      const ws = new WebSocket(`ws://${serverName}/ws`);
      const messages: unknown[] = [];
      ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
      await once(ws, 'message');
      const hello = ServerToClientSchema.parse(messages[0]);
      if (hello.t !== 'hello') throw new Error('expected hello');
      const sig = sign(identity.privateKey, registrationMessage(serverName, fromB64u(hello.serverNonce, 32), identity.publicKey));
      ws.send(JSON.stringify({ t: 'register', v: 1, pub: b64u(identity.publicKey), serverName, sig: b64u(sig), appVersion: '0.1.0', platform: 'linux' }));
      await once(ws, 'message');
      const registered = ServerToClientSchema.parse(messages[1]);
      ws.terminate();
      if (registered.t !== 'registered') throw new Error(`expected registered, got ${registered.t}`);
      return registered.id;
    };

    const first = await startServer({ host: '127.0.0.1', port: 0, dataDir });
    servers.push(first);
    expect(first.port).toBeGreaterThan(0);
    const id = await register(first);
    await first.close();
    servers.length = 0;

    const second = await startServer({ host: '127.0.0.1', port: 0, dataDir });
    servers.push(second);
    expect(await register(second)).toBe(id);
  });

  it('rejects with EADDRINUSE when the port is taken', async () => {
    const first = await startServer({ host: '127.0.0.1', port: 0, dataDir: tempDir() });
    servers.push(first);
    await expect(startServer({ host: '127.0.0.1', port: first.port, dataDir: tempDir() })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});
