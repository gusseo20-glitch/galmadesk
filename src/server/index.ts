// Process entry of the standalone signaling server (bundled by scripts/build-server.mjs into
// dist-server/galmadesk-server.mjs). It runs at import: import './server', './embed' or './cli'
// for the library. Options: `node dist-server/galmadesk-server.mjs --help`.
import { runCli } from './cli';

const outcome = await runCli(process.argv.slice(2), process.env, {
  out: (line) => { process.stdout.write(line + '\n'); },
  err: (line) => { process.stderr.write(line + '\n'); },
});

if (outcome.kind === 'exit') {
  process.exitCode = outcome.code;
} else {
  const running = outcome;
  let signals = 0;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      // A second signal means "now": do not wait for the grace period.
      if (++signals > 1) process.exit(1);
      running.close().then(
        () => process.exit(0),
        (error: unknown) => {
          running.log('error', 'shutdown failed', { detail: error instanceof Error ? error.message : String(error) });
          process.exit(1);
        },
      );
    });
  }
  // A bug must not leave a half-working server behind: log, then let the supervisor restart it.
  const fatal = (kind: string) => (error: unknown): void => {
    running.log('error', kind, { detail: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    process.exit(1);
  };
  process.on('uncaughtException', fatal('uncaught exception'));
  process.on('unhandledRejection', fatal('unhandled rejection'));
}
