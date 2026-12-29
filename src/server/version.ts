// Version reported by the signaling server (`hello.serverVersion`, GET /health, --version).
//
// The standalone bundle gets it at build time: scripts/build-server.mjs replaces the identifier
// below with the version of package.json (or GALMADESK_SERVER_VERSION). When the server is embedded
// in the desktop app, or run from sources (tests, `npm run dev:server`), the identifier does not
// exist: the embedder passes its own `serverVersion`, otherwise the development marker is used.
declare const __GALMADESK_SERVER_VERSION__: string | undefined;

export const DEV_SERVER_VERSION = '0.0.0-dev';

const VERSION_PATTERN = /^[0-9A-Za-z.+-]{1,32}$/; // AppVersionSchema of src/shared/protocol.ts

export function isValidServerVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_PATTERN.test(value);
}

function buildTimeVersion(): string {
  const injected = typeof __GALMADESK_SERVER_VERSION__ === 'string' ? __GALMADESK_SERVER_VERSION__ : undefined;
  return isValidServerVersion(injected) ? injected : DEV_SERVER_VERSION;
}

export const SERVER_VERSION: string = buildTimeVersion();
