// A real signaling server for e2e tests, started inside the test process on a free port.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../../../src/server/embed.ts';

export interface TestSignalingServer {
  /** ws://127.0.0.1:<port>/ws */
  url: string;
  port: number;
  /** Log entries of the server (level, msg and its metadata). */
  logs: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startSignalingServer(): Promise<TestSignalingServer> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'galmadesk-e2e-server-'));
  const logs: Array<Record<string, unknown>> = [];
  const server = await startServer({ host: '127.0.0.1', port: 0, dataDir, log: (entry) => logs.push(entry) });
  return {
    url: `ws://127.0.0.1:${server.port}/ws`,
    port: server.port,
    logs,
    close: async () => {
      await server.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
