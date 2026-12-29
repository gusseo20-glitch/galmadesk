// Observer process of the input harness: an independent Electron instance whose only window shows
// observer.html. It only sees what the X server delivers; the harness reads its event log through
// Playwright. Launch (done by run.mjs): electron --no-sandbox observer-main.mjs --user-data-dir=<dir>
import { app, BrowserWindow, Menu } from 'electron'
import { fileURLToPath } from 'node:url'

Menu.setApplicationMenu(null) // default accelerators would reload / close the window during the key sweep
app.on('window-all-closed', () => app.quit())
// (no top-level await here: Playwright's Electron launcher waits for the main module to finish loading)
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    x: 40, y: 30, width: 1200, height: 700, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false }
  })
  await win.loadFile(fileURLToPath(new URL('./observer.html', import.meta.url)))
  win.focus()
})
