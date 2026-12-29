// End-to-end tests: `npm run test:e2e` (== `npm run build && playwright test --trace off`).
// Unit tests live next to the sources as *.test.ts and are run by vitest (vitest.config.ts); the two
// runners never see each other's files: Playwright only looks at tests/e2e/*.spec.ts.
import { defineConfig } from '@playwright/test'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'

const CI = !!process.env.CI
const ARTIFACTS = path.join(import.meta.dirname, 'artifacts', 'e2e')

// Every run writes into its own folder. Playwright wipes its outputDir when a run starts, and the
// app profiles of running tests live in there: with one shared folder, two runs started at the same
// time (two terminals, two agents, two CI jobs on one machine) would delete each other's profiles.
// The id is put into the environment so that the worker processes compute the same folder.
const firstLoad = process.env.GALMADESK_E2E_RUN_ID === undefined
const runId = (process.env.GALMADESK_E2E_RUN_ID ??= `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${process.pid}`)
const outputDir = process.env.GALMADESK_E2E_OUTPUT ?? path.join(ARTIFACTS, runId)

if (firstLoad && existsSync(ARTIFACTS)) {
  // Housekeeping: drop run folders older than 6 h (a passed run only leaves a .last-run.json behind).
  const cutoff = Date.now() - 6 * 3600_000
  for (const name of readdirSync(ARTIFACTS)) {
    const dir = path.join(ARTIFACTS, name)
    try {
      if (statSync(dir).mtimeMs < cutoff) rmSync(dir, { recursive: true, force: true })
    } catch {
      /* raced with another run: ignore */
    }
  }
}

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '*.spec.ts',

  // One worker, files and tests strictly in order: every test owns real X displays, real windows,
  // the real pointer/keyboard focus of those displays and (later) signaling ports.
  workers: 1,
  fullyParallel: false,

  timeout: 60_000, // per test, including fixture setup/teardown
  expect: { timeout: 10_000 }, // per auto-retrying assertion
  globalTimeout: 20 * 60_000,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  reportSlowTests: { max: 5, threshold: 20_000 },

  outputDir, // per-test folders (app profiles, failure screenshots, logs)
  preserveOutput: 'failures-only', // a passed test leaves nothing behind
  reporter: CI ? [['list'], ['junit', { outputFile: path.join(outputDir, 'junit-e2e.xml') }]] : [['list']],

  use: {
    // Applies to windows of Electron apps launched with _electron.launch() as well.
    screenshot: 'only-on-failure',
    // Off by default (npm run test:e2e passes --trace off); `npx playwright test --trace on` when debugging.
    trace: 'off',
    video: 'off',
    actionTimeout: 10_000
  }
})
