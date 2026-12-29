// Embedding API of the signaling server, used by the desktop app for its LAN mode
// (docs/ARCHITECTURE.md, module map M1). Nothing runs at import time.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { JsonFileRegistry } from './registry-store';
import { createSignalingServer } from './server';

export interface EmbeddedServerOptions {
  /** Interface to listen on: '0.0.0.0' in LAN mode. */
  host: string;
  /** 0 = any free port. */
  port: number;
  /** Directory of the id registry (created when missing). */
  dataDir: string;
  /** Names clients may dial (`host[:port]`). Omitted: the Host header of each connection is accepted. */
  publicNames?: string[];
  serverVersion?: string;
  log?: (entry: { level: 'debug' | 'info' | 'warn' | 'error'; msg: string; [key: string]: unknown }) => void;
}

export interface EmbeddedServer {
  readonly port: number;
  close(): Promise<void>;
}

/** Rejects with the listen error (`code: 'EADDRINUSE'` when the port is taken). */
export async function startServer(options: EmbeddedServerOptions): Promise<EmbeddedServer> {
  mkdirSync(options.dataDir, { recursive: true });
  const store = new JsonFileRegistry({ path: join(options.dataDir, 'registry.json') });
  const log = options.log;
  const server = createSignalingServer({
    store,
    serverNames: options.publicNames ?? [],
    ...(options.serverVersion === undefined ? {} : { serverVersion: options.serverVersion }),
    ...(log ? { log: (level, msg, extra) => log({ ...extra, level, msg }) } : {}),
  });
  try {
    const { port } = await server.listen(options.port, options.host);
    return { port, close: () => server.close(1000) };
  } catch (error) {
    await store.close();
    throw error;
  }
}
