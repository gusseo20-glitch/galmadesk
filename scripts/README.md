# scripts/ — build and packaging tools

Everything that turns this repository into installers lives here and in `electron-builder.yml`.

| Command | What it does |
|---|---|
| `npm run pack` | Unpacked app for this machine in `release/<os>-unpacked` (release fuses). |
| `npm run pack:e2e` | **Unfused test build** for this machine in `release-e2e/`. Only for tests. |
| `npm run dist:linux` | `release/GalmaDesk-<v>-linux-x86_64.AppImage` and `…-linux-amd64.deb`. |
| `npm run dist:win` | `release/GalmaDesk-Setup-<v>-x64.exe` (NSIS) and `GalmaDesk-Portable-<v>-x64.exe`. Works on Linux without Wine. |
| `npm run dist:mac` | `release/GalmaDesk-<v>-mac-<arch>.dmg` and `.zip` (arm64 and x64). macOS only. |

All of them run `scripts/dist.mjs`, which does four things in order:

1. `ensure-native.mjs` — puts the native binaries of the **target** platform into `node_modules`.
   koffi ships its binary in one optional package per platform (`@koromix/koffi-<os>-<arch>`), and npm
   only installs the one of the machine it runs on. For a cross-build the script reads the exact
   version and sha512 from `package-lock.json`, downloads that tarball with `npm pack`, verifies the
   hash and unpacks it. Nothing else in `node_modules` changes; `npm ci` removes it again.
2. `electron-vite build` — with `GALMADESK_DEFAULT_SERVER` (if set) baked in.
3. `make-notices.mjs` — regenerates `THIRD-PARTY-NOTICES.txt` from that build (bundled packages are
   read from the source maps in `out/`, shipped packages from `package.json` dependencies).
4. `electron-builder` — `electron-builder.yml`, then `after-pack.cjs` checks the result and fails the
   build if the package lacks its own native binaries, carries another platform's, hides a `.node`
   file inside `app.asar`, contains project sources, or lacks the user documents.

The user documents (`docs/GUIA-DE-USO.es.md`, `docs/SEGURIDAD.es.md`, `docs/SELF-HOSTING.es.md`,
`CHANGELOG.md`, `THIRD-PARTY-NOTICES.txt`) are copied to `<resources>/docs/` (`extraResources`), i.e.
`path.join(process.resourcesPath, 'docs', '<file name>')` in a packaged app.

Options of `scripts/dist.mjs` (after `--` when called through npm, e.g. `npm run dist:win -- --dir`):
`--arch x64,arm64`, `--dir`, `--unfused`, `--skip-build`, `--out <dir>`, `--print` (show the
electron-builder call and stop), and `-- <extra electron-builder arguments>`.

## Build-time default server

```
GALMADESK_DEFAULT_SERVER=wss://galma.example.org/ws npm run dist:linux
```

`dist.mjs` validates the value (`ws://` or `wss://`, no credentials) and exports it to the build as
`MAIN_VITE_GALMADESK_DEFAULT_SERVER`; the main process reads
`import.meta.env.MAIN_VITE_GALMADESK_DEFAULT_SERVER` (empty string when unset). It is the last fallback
of the server URL (see `effectiveServerUrl` in `src/shared/config.ts`). A plain `npm run build` does
not set it: export `MAIN_VITE_GALMADESK_DEFAULT_SERVER` yourself in that case.

## Fuses: release builds and the unfused test build

Release builds flip these Electron fuses (see `electronFuses` in `electron-builder.yml`):

| Fuse | Release | Effect |
|---|---|---|
| RunAsNode | off | `ELECTRON_RUN_AS_NODE` is ignored. |
| EnableNodeOptionsEnvironmentVariable | off | `NODE_OPTIONS` is ignored. |
| EnableNodeCliInspectArguments | off | `--inspect` does not open a debugger. |
| OnlyLoadAppFromAsar | on | Only `resources/app.asar` is loaded as the app. |
| EnableEmbeddedAsarIntegrityValidation | on | `app.asar` is checked against a hash stored in the binary (Windows and macOS; Linux ignores it). |
| EnableCookieEncryption | on | Cookies on disk are encrypted with an OS key. |
| GrantFileProtocolExtraPrivileges | off | `file://` pages get no special rights (the app uses `app://`). |

Playwright attaches to Electron through `--inspect`, so it **cannot** drive a release build.
`npm run pack:e2e` (`dist.mjs --unfused`) builds the same app with every fuse at Electron's default into
`release-e2e/`. Never distribute that directory.

`node scripts/check-fuses.mjs <binary> release|unfused` reads the fuses back from any binary
(a Windows `.exe` can be checked on Linux).

## Checking a packaged app

- `node scripts/smoke-packaged.mjs <executable> [--seconds 8] [--screenshot f.png] [-- <app args>]`
  starts a packaged build with a throw-away profile; passes if it stays alive and, on Linux with
  `xdotool`, shows a window. Works on release builds. In containers add `-- --no-sandbox`.
- `node scripts/run-native-selftest.mjs [<unpacked dir>]` runs `native-selftest.cjs` **inside the
  packaged Electron runtime** of an unfused build: loads koffi and `@jitsi/robotjs` from `app.asar`
  and makes one harmless OS call through each (X11 `XQueryPointer` + XTEST query, Win32 `GetCursorPos`
  + `SendInput` with zero events, CoreGraphics `CGEventGetLocation`).

## Windows installers on Linux (`wine-shim/`)

electron-builder calls `wine` exactly once per NSIS build, to make the installer stub write out its
uninstaller. `scripts/wine-shim/wine` does that step in JavaScript with electron-builder's own code
(the path it already uses on macOS), so no Wine is needed. `dist.mjs` puts the shim first on `PATH`
for Windows targets on non-Windows machines; set `GALMADESK_REAL_WINE=1` to use a real Wine instead.
The shim depends on an electron-builder internal: keep `electron-builder` pinned (tested with 26.18.0).

## What has been executed, and where

Executed in a Linux x64 container (Ubuntu 24.04, root, Xvfb + openbox), with the app still being a
placeholder window:

- `npm run dist:linux`: AppImage and deb built. The AppImage (static runtime, no libfuse2 installed)
  and the extracted deb payload both start and show the 960x640 main window; fuses read back as
  "release".
- `npm run pack:e2e`: unfused build; Playwright attaches to it, and inside the packaged main process
  koffi and robotjs load from `app.asar.unpacked` (checked through `/proc/self/maps`). The release
  build refuses the same attach, as intended.
- `npm run dist:win` (cross-build with the shim): NSIS installer and portable exe built;
  `win-unpacked` contains `@koromix/koffi-win32-x64/win32_x64/koffi.node` and the robotjs
  `win32-x64` prebuild only; fuses read back as "release".
- Wine 9.0 experiment with the unfused Windows build: as plain Node (`ELECTRON_RUN_AS_NODE`) the
  packaged runtime loads koffi and robotjs, `GetCursorPos` works and a real `SendInput` mouse move
  lands where requested. The GUI itself does not come up under Wine 9.0: Chromium aborts while
  creating the first window (right after Wine's `GetWindowDisplayAffinity` stub), with or without
  fuses. That is a Wine limitation, not a test of real Windows.

Not executed anywhere yet: the NSIS installer and the portable exe on real Windows; everything about
macOS (`dist:mac`, dmg/zip, ad-hoc signing, hardened runtime, entitlements); both GitHub workflows.

## Other scripts

- `make-icons.mjs`, `build-icon-sprite.mjs` — `npm run icons` (app icons from `build/brand/logo.svg`, UI icon sprite).
- `build-server.mjs` — `npm run build:server` (signaling server bundle; owned by the server module).
- `e2e-isolated.mjs` — `npm run test:e2e:isolated` (e2e against a private build directory).
