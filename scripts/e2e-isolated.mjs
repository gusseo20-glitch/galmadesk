// `npm run test:e2e:isolated -- [playwright args]`
//
// Same as `npm run test:e2e`, but the app is built into a private staging directory instead of ./out,
// so several people / agents / CI jobs working in the same checkout can build and run e2e tests at the
// same time without overwriting the build another run is executing.
//
//   artifacts/stage/<id>/package.json     copy of the project's (Electron reads name, version and "main" from it)
//   artifacts/stage/<id>/node_modules  -> symlink to the project's node_modules (native addons are externalized)
//   artifacts/stage/<id>/out/             electron-vite build output
//
// The staging directory is removed afterwards (kept when GALMADESK_E2E_KEEP_STAGE=1).
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const id = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${process.pid}`
const stage = path.join(root, 'artifacts', 'stage', id)
const bin = (name) => path.join(root, 'node_modules', '.bin', name)

const env = { ...process.env, GALMADESK_E2E_MAIN: stage }
delete env.NODE_OPTIONS // ambient NODE_OPTIONS (e.g. --use-openssl-ca) break Electron-based tools

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, env, stdio: 'inherit' })
  if (result.error) throw result.error
  return result.status ?? 1
}

let status = 1
try {
  mkdirSync(stage, { recursive: true })
  copyFileSync(path.join(root, 'package.json'), path.join(stage, 'package.json'))
  symlinkSync(path.join(root, 'node_modules'), path.join(stage, 'node_modules'), 'dir')
  status = run(bin('electron-vite'), ['build', '--outDir', path.join(stage, 'out'), '--logLevel', 'warn'])
  if (status === 0) status = run(bin('playwright'), ['test', '--trace', 'off', ...process.argv.slice(2)])
} finally {
  if (!process.env.GALMADESK_E2E_KEEP_STAGE) rmSync(stage, { recursive: true, force: true })
}
process.exit(status)
