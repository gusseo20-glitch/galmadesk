// Bundles src/server into ONE self-contained file (no node_modules needed at runtime).
//   node scripts/build-server.mjs            -> dist-server/galmadesk-server.mjs (ESM)
//   node scripts/build-server.mjs --cjs      -> dist-server/galmadesk-server.cjs
//   node scripts/build-server.mjs --outdir <dir>   -> same file in another directory (private builds)
// The version reported by the server (hello.serverVersion, /health, --version) is fixed here, at
// build time: GALMADESK_SERVER_VERSION if set, otherwise the version of package.json.
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const cjs = process.argv.includes('--cjs')
const outdirArg = process.argv.indexOf('--outdir')
const outdir = outdirArg >= 0 && process.argv[outdirArg + 1] ? resolve(process.argv[outdirArg + 1]) : resolve(root, 'dist-server')

const version = process.env.GALMADESK_SERVER_VERSION || JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version
if (!/^[0-9A-Za-z.+-]{1,32}$/.test(version)) {
  console.error(`ERROR: server version ${JSON.stringify(version)} does not match [0-9A-Za-z.+-]{1,32}`)
  process.exit(1)
}

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/server/index.ts'],
  outfile: resolve(outdir, `galmadesk-server.${cjs ? 'cjs' : 'mjs'}`),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: cjs ? 'cjs' : 'esm',
  // "@shared/*" and "@core/*" come from compilerOptions.paths (tsconfig.base.json via extends)
  tsconfig: 'tsconfig.node.json',
  // ws try/requires these optional native addons; pin the pure-JS code path instead
  define: {
    'process.env.WS_NO_BUFFER_UTIL': '"1"',
    'process.env.WS_NO_UTF_8_VALIDATE': '"1"',
    __GALMADESK_SERVER_VERSION__: JSON.stringify(version)
  },
  // ws is CommonJS and require()s Node builtins: an ESM bundle needs a real `require`
  banner: cjs
    ? {}
    : { js: "import { createRequire as __galmaCreateRequire } from 'node:module';\nconst require = __galmaCreateRequire(import.meta.url);" },
  sourcemap: 'linked',
  legalComments: 'none',
  metafile: true,
  logLevel: 'info'
})

const inputs = Object.keys(result.metafile.inputs)
const externals = [...new Set(Object.values(result.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)))]
console.log(`version ${version}, inputs: ${inputs.length}, external imports left in bundle: ${externals.join(', ')}`)
const nonBuiltin = externals.filter((e) => !isBuiltin(e))
if (nonBuiltin.length) {
  console.error(`ERROR: bundle is not self-contained: ${nonBuiltin.join(', ')}`)
  process.exit(1)
}
