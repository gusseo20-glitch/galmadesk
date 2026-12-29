// See ./wine. Relies on an electron-builder internal -> keep electron-builder pinned (tested: 26.18.0).
const path = require('node:path')
const fs = require('node:fs')

const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('wine-shim (uninstaller extraction only)')
  process.exit(0)
}
const installer = args[0]
if (args.length !== 1 || !installer || !/\.exe$/i.test(installer) || !fs.existsSync(installer)) {
  console.error(`wine-shim: unsupported invocation: ${JSON.stringify(args)} (only "<nsis-stub>.exe" is supported)`)
  process.exit(1)
}
const { UninstallerReader } = require('app-builder-lib/out/targets/nsis/nsisUtil')
// same naming rule as NsisTarget.computeScriptAndSignUninstaller()
const out = path.join(path.dirname(installer), `${path.basename(installer, 'exe')}__uninstaller.exe`)
UninstallerReader.exec(installer, out).then(
  () => console.error(`wine-shim: wrote ${out} (${fs.statSync(out).size} bytes)`),
  (err) => {
    console.error(`wine-shim: ${err.stack || err}`)
    process.exit(1)
  }
)
