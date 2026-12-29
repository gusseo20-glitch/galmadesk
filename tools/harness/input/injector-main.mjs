// Injector host of the input harness: runs in Electron's MAIN process and executes snippets sent by
// run.mjs over stdin (one JSON object per line), with the freshly built src/main/input bundle as `libs`.
//   -> {"id":1,"code":"inj.moveTo(10,10); return 1"}
//   <- @@{"id":1,"ok":true,"result":1,"ms":0.123}
// (No top-level await on app.whenReady(): Electron emits 'ready' only after the ESM entry finished loading.)
import { app } from 'electron'
import readline from 'node:readline'
import { pathToFileURL } from 'node:url'

const reply = (o) => process.stdout.write('@@' + JSON.stringify(o) + '\n')

app.on('window-all-closed', () => { /* keep running without windows */ })
app.whenReady().then(async () => {
  const libs = await import(pathToFileURL(process.env.GD_INPUT_BUNDLE).href)
  reply({ id: 0, ok: true, result: { electron: process.versions.electron, node: process.versions.node, type: process.type, display: process.env.DISPLAY } })
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.quit) {
      for (const k of ['inj', 'ctl']) { try { globalThis[k]?.close() } catch { /* already closed */ } }
      app.quit()
      return
    }
    const t0 = process.hrtime.bigint()
    const ms = () => Number(process.hrtime.bigint() - t0) / 1e6
    try {
      const fn = new Function('libs', `"use strict"; return (async () => { ${msg.code} })();`)
      const result = await fn(libs)
      reply({ id: msg.id, ok: true, result: result === undefined ? null : result, ms: ms() })
    } catch (e) {
      reply({ id: msg.id, ok: false, error: String((e && e.message) || e), ms: ms() })
    }
  })
  rl.on('close', () => app.quit())
}).catch((err) => { console.error(err); app.exit(1) })
