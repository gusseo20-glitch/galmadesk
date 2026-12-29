// Reads the Electron fuses of a packaged binary and compares them with what a build must have.
//
//   node scripts/check-fuses.mjs <electron binary | .app bundle> <release|unfused>
//
// "release" = the values of electronFuses in electron-builder.yml; "unfused" = Electron defaults
// (the test build made by `scripts/dist.mjs --unfused`). Works on any OS for any target's binary
// (it only reads bytes), so a Windows .exe can be checked on Linux.
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const EXPECT = {
  release: {
    RunAsNode: false,
    EnableCookieEncryption: true,
    EnableNodeOptionsEnvironmentVariable: false,
    EnableNodeCliInspectArguments: false,
    EnableEmbeddedAsarIntegrityValidation: true,
    OnlyLoadAppFromAsar: true,
    GrantFileProtocolExtraPrivileges: false
  },
  unfused: {
    RunAsNode: true,
    EnableCookieEncryption: false,
    EnableNodeOptionsEnvironmentVariable: true,
    EnableNodeCliInspectArguments: true,
    EnableEmbeddedAsarIntegrityValidation: false,
    OnlyLoadAppFromAsar: false,
    GrantFileProtocolExtraPrivileges: true
  }
}

const [binary, mode] = process.argv.slice(2)
if (!binary || !EXPECT[mode]) {
  console.error('usage: node scripts/check-fuses.mjs <electron binary | .app bundle> <release|unfused>')
  process.exit(2)
}

// @electron/fuses is electron-builder's own dependency: resolve it from there
const require = createRequire(import.meta.url)
const fusesPath = require.resolve('@electron/fuses', { paths: [require.resolve('app-builder-lib/package.json')] })
const { getCurrentFuseWire, FuseV1Options } = await import(pathToFileURL(fusesPath).href)
// fuse wire bytes: ASCII '0' = disabled, '1' = enabled (anything else: removed / inherited)
const FuseState = { DISABLE: 48, ENABLE: 49 }

const wire = await getCurrentFuseWire(path.resolve(binary))
let bad = 0
for (const [name, want] of Object.entries(EXPECT[mode])) {
  const state = wire[FuseV1Options[name]]
  const got = state === FuseState.ENABLE ? true : state === FuseState.DISABLE ? false : null
  const ok = got === want
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} = ${got === null ? `unknown(${state})` : got}${ok ? '' : ` (expected ${want})`}`)
}
if (bad > 0) {
  console.error(`[check-fuses] ${bad} fuse(s) differ from the "${mode}" profile: ${binary}`)
  process.exit(1)
}
console.log(`[check-fuses] ${binary}: all fuses match the "${mode}" profile`)
