# SPIKE G — Cross-platform API fact sheet for GalmaDesk

Target stack: **Electron 45.8.2** (Chromium **156.0.8078.159**, Node **24.24.0** — read from `DEPS` of the v45.8.2 tag and from `process.versions` at runtime).
Date of the spike: 2026-12-29. Host of the experiments: Ubuntu 24.04 container, Xvfb (X.Org 21.1.11), openbox, root, `--no-sandbox`.

## 0. How to read this file

Every fact carries a tag saying how it is known and a confidence:

| tag | meaning |
|---|---|
| `[executed]` | I ran code in this container (Linux/X11 only) and saw it. Script + log are named. |
| `[read-source]` | Read in Electron v45.8.2 or Chromium 156.0.8078.159 source (exact tag), file + line given. |
| `[read-docs]` | Read in primary documentation (Electron docs at the v45.8.2 tag, Microsoft docs sources, Apple docs JSON, electron-builder typings). |
| `[inferred]` | NOT verified here. Reasoned from the above or from general platform knowledge. Treat as a hypothesis to test on a real machine. |

Confidence: **H** high, **M** medium, **L** low.

Source roots used below (all inside this spike directory):

| alias | absolute path | what |
|---|---|---|
| `E/` | `<spikes>/G-cross-platform/src/electron-v45.8.2/` | `electron/electron` tag `v45.8.2` (commit `829b69e8cb35`), sparse checkout: `docs/ shell/ lib/ patches/` |
| `C/` | `<spikes>/G-cross-platform/src/chromium-156/` | individual files of `chromium/chromium` at tag `156.0.8078.159` (GitHub mirror), fetched with `tools/crfetch.sh` |
| `MS/` | `<spikes>/G-cross-platform/src/msdocs/` | Microsoft Win32 reference sources (`MicrosoftDocs/sdk-api`, `MicrosoftDocs/win32`, branch `docs`) |
| `EB/` | `<spikes>/G-cross-platform/src/app-builder-lib/package/` | `app-builder-lib@26.18.0` (electron-builder 26.18.0 internals + typings) |
| `X/` | `<spikes>/G-cross-platform/exp/` | my experiments (`NN-*.js`) and raw logs (`out/*.log`) |
| `d.ts` | `<scratch>/probe/node_modules/electron/electron.d.ts` | typings of electron 45.8.2 (read-only reference) |

Not reachable from this session (so nothing below is sourced from them): `learn.microsoft.com` (worked around with the GitHub sources of the same pages), `webrtc.googlesource.com` (WebRTC `third_party/webrtc` sources — the PipeWire/portal and DXGI/WGC internals could NOT be read), `source.chromium.org`.
No Windows or macOS machine was available: everything about those two OSes is `[read-source]`/`[read-docs]`/`[inferred]`, never `[executed]`.

---

## 1. Things that change the draft architecture (read this first)

1. **The `clipboard` module is main-process-only and fully async since Electron 44.** `readImage/writeImage/readHTML/readBuffer/availableFormats` no longer exist. API is now `clipboard.read(): Promise<ClipboardItem[]>`, `write(items)`, `readText()`, `writeText()`, `has(mime)`, `clear()`, plus `clipboard.selection` on Linux. `[read-docs]` `E/docs/breaking-changes.md` L339-L593; `[executed]` `X/04-permissions-clipboard-files.js` (`clipboardLegacy` all `undefined`). **H**
2. **Sandboxed preload scripts lost the Node shims in Electron 45**: `require('events'|'timers'|'url')` throws `module not found`, `Buffer` and `setImmediate` are `undefined`. Only `require('electron')` works (exports seen: `contextBridge, crashReporter, ipcRenderer, nativeImage, sharedTexture, webFrame, webUtils`). `[read-docs]` `E/docs/breaking-changes.md` L19-L42; `[executed]` `X/04-…` `preloadProbe`. **H** — bundle the preload with esbuild/vite and use `Uint8Array`/`TextEncoder`.
3. **Screen capture permission is now called `display-capture`** in `setPermissionRequestHandler` (was `media` with empty `mediaTypes`). A handler that only grants `media` breaks screen sharing. `[read-docs]` L139-L172; `[executed]` `X/03-displaymedia.js`. **H**
4. **Keyboard Lock works in Electron 45 but only in HTML fullscreen** (`element.requestFullscreen()`), not with `BrowserWindow.setFullScreen(true)`, and **while it is active `globalShortcut` does not fire** on X11. The escape hatch must live in the renderer. `[executed]` `X/05*`, `X/06-…`. **H** (Linux) / **M** (other OSes, from source).
5. **The default application menu steals keys in the viewer**: Ctrl+R reloads, Ctrl+W closes, F11, Ctrl+Shift+I… `Menu.setApplicationMenu(null)` removes all of them. `[executed]` `X/05-keyboardlock.js` (`p1b_reloadTriggered: 1`) vs `X/05b-…` (`A_reloads: 0`). **H**
6. **A deny-by-default `setPermissionCheckHandler` silently degrades WebRTC**: if the *check* for `media` returns `false`, host ICE candidates become mDNS names (`<uuid>.local`, UDP only) instead of real IPs. `[executed]` `X/08-ice-gesture.js`. **H**
7. **In the main process `new URL('app://galmadesk/x').origin === 'null'`** for custom schemes (Node WHATWG URL). An origin comparison written the "web" way denies everything. Use `protocol`+`host`, or `webContents.mainFrame.origin` / `request.frame.origin` (those return `app://galmadesk`). `[executed]` `X/10-custom-protocol.js` (first run failed with `NotAllowedError` exactly because of this). **H**
8. **Windows/macOS/Linux coordinate spaces differ and `Display.size * scaleFactor` is lossy** (1366×768 @1.25 → `size` 1092×614 → 1365×767.5). See §2. `[executed]` `X/out/01-screen-1366-sf1.25.log`. **H**
9. **Minimum OS / arch floor of Electron ≥44**: macOS 13+, no Windows ia32, no Linux armv7l. `[read-docs]` `E/docs/breaking-changes.md` L287-L337. **H**
10. **`safeStorage` sync API is deprecated in 45 and removed in 46** → use `safeStorage.encryptStringAsync` / `decryptStringAsync` / `isAsyncEncryptionAvailable` for device keys and the unattended-access verifier. `[read-docs]` L237-L257. **H**
11. **`electron` no longer downloads its binary in `postinstall`** (since 42): first `npx electron` downloads lazily; CI should run `npx install-electron --no`. `[read-docs]` L697-L738; `[executed]` (first run printed `Downloading Electron binary...`). **H**
12. **Windows: a normal (asInvoker, non-service) process cannot control elevated windows, the UAC prompt, the lock screen, nor send Ctrl+Alt+Del.** See §5. `[read-docs]` Microsoft. **H**
13. **macOS: `getMediaAccessStatus('screen')` only ever returns `granted` or `denied`** (never `not-determined`), `askForMediaAccess` does not accept `screen`, and the first `desktopCapturer.getSources()` both triggers the system prompt and rejects. See §4. `[read-source]`. **H**
14. **Linux/Wayland is a different product**: Electron 45 runs native Wayland by default in Wayland sessions; there are no global coordinates, `desktopCapturer.getSources()` pops the portal picker on every call, XTest injection does not reach native Wayland windows. Recommend "X11 sessions supported; Wayland = view-only/experimental" for v1. `[read-docs]`+`[read-source]`+`[inferred]`. **M**

---

## 2. Item 1 — Coordinates & DPI

### 2.1 What `screen.getAllDisplays()` returns

Field mapping `[read-source]` `E/shell/common/gin_converters/gfx_converter.cc` L173-L200: `id = display.id()`, `bounds`/`workArea`/`size`/`workAreaSize` (DIP), `scaleFactor = device_scale_factor()`, `rotation = RotationAsDegree()`, `internal = IsInternal()`, `label`, `nativeOrigin`, plus `colorDepth`, `displayFrequency`, `touchSupport`… Docs: `E/docs/api/structures/display.md` ("`bounds` … in DIP points", "`nativeOrigin` … Only available on windowing systems like X11 that position displays in pixel coordinates", "`id` … -1 means the display is invalid… -10 means … virtual display assigned to a unified desktop"). **H**

| field | Windows | macOS | Linux / X11 |
|---|---|---|---|
| `id` | `PersistentHash("adapterLow/adapterHigh/targetId")` of the DISPLAYCONFIG path; comment: *"stable across display configuration changes, but not device restarts"*; fallback = hash of `\\.\DISPLAYn`. `[read-source]` `C/ui/display/win/display_info.cc` L77-L97. **H** | `CGDirectDisplayID` (`NSScreenNumber`). `[read-source]` `C/ui/display/mac/screen_mac.mm` L88-L91. **H** | EDID-derived `GetIndexBasedDisplayId(output)`, else the loop index. `[read-source]` `C/ui/base/x/x11_display_util.cc` L435-L441. On Xvfb: `60`. `[executed]`. **H** |
| `bounds` (DIP) | physical rect ÷ scale, **then re-laid-out as a tree rooted at the primary display** (touching edges preserved). Secondary origins are *not* `physical/scale`. `[read-source]` `C/ui/display/win/screen_win.cc` L287-L303, L343-L428; `C/ui/display/win/scaling_util.cc` L104-L225. **H** | `NSScreen.frame` flipped to a top-left origin relative to the primary screen, in points. `[read-source]` `screen_mac.mm` L84-L104, L313. **H** | pixel rect ÷ scale, secondary displays positioned along a minimum spanning tree from the primary. `[read-source]` `x11_display_util.cc` L254-L280, L578-L628. `[executed]` single display. **H** |
| `scaleFactor` | per-monitor DPI/96 **multiplied by the accessibility "text size" factor** (`device_scale_factor * text_scale_factor`). `[read-source]` `screen_win.cc` L67-L110. **H** | `NSScreen.backingScaleFactor`. `[read-source]` `screen_mac.mm` L107-L110. **H** | desktop-environment scale nearest to the display rect (`GetDisplayScale`), or `--force-device-scale-factor`. `[read-source]` `x11_display_util.cc` L242-L252, L536-L543. Xvfb → `1`. `[executed]`. **H** |
| `nativeOrigin` | not meaningful (use `dipToScreenRect`) `[inferred]` **M** | not meaningful `[inferred]` **M** | CRTC origin in X pixels. `[read-source]` `x11_display_util.cc` L445-L446. **H** |
| `label` | EDID friendly name via `DisplayConfigGetDeviceInfo`, may be `''`. `[read-source]` `screen_win.cc` L112-L133. **H** | `NSScreen.localizedName`. `[read-source]` `screen_mac.mm` L204. **H** | EDID name, or "Built-in display". `[read-source]` `x11_display_util.cc` L475-L486. Xvfb → `''`. `[executed]` |
| `internal` | output technology is internal (laptop panel). `[read-source]` `screen_win.cc` L151-L153, L1118-L1123. **H** | `CGDisplayIsBuiltin`. `[read-source]` `screen_mac.mm` L199-L201. **H** | internal-output detection. `[read-source]` L475. **M** |
| `rotation` | 0/90/180/270 from display info. **H** | `CGDisplayRotation`. `[read-source]` L194-L196. **H** | CRTC rotation. `[read-source]` L449-L461. **H** |

`[executed]` on Xvfb 1920×1080 (`X/01-screen.js`, logs `X/out/01-screen-sf1.log`, `X/out/01-screen-sf2.log`):

```
scale 1: display {id:60, bounds:{0,0,1920,1080}, scaleFactor:1, nativeOrigin:{0,0}, label:'', internal:false, rotation:0}
scale 2 (--force-device-scale-factor=2):
         display {id:60, bounds:{0,0,960,540}, scaleFactor:2, size:{960,540}, nativeOrigin:{0,0}}
         BrowserWindow({x:100,y:100,width:400,height:300})  ->  xwininfo: 800x600+200+200   (window bounds are DIP)
         renderer: devicePixelRatio 2, screen.width 960
         dipToScreenPoint({100,100}) -> {200,200}; ({959,539}) -> {1918,1078}
         screenToDipPoint({201,201}) -> {100.5,100.5}   (returns fractional DIP)
```

### 2.2 Availability of the conversion helpers in v45

`[read-docs]` `E/docs/api/screen.md` L139-L182; `[read-source]` `E/shell/browser/api/electron_api_screen.cc` L165-L201 and L229-L236; `[executed]` on Linux (`methods` in `X/out/01-screen-sf1.log`).

| method | Windows | macOS | Linux X11 | Linux Wayland |
|---|---|---|---|---|
| `screen.dipToScreenPoint(p)` / `screenToDipPoint(p)` | yes | **not defined** (`undefined`, calling it throws) | yes `[executed]` | defined but returns its argument unchanged |
| `screen.dipToScreenRect(win\|null, r)` / `screenToDipRect` | yes | not defined | **not defined** `[executed]` (`typeof === 'undefined'`) | not defined |
| `screen.getCursorScreenPoint()` | DIP | DIP | DIP `[executed]` | returns `{0,0}` (source L93-L100) |

Windows rounding: `DIPToScreenPoint` floors (or rounds if `kUseRoundedPointConversion`); `DIPToScreenRect(null, r)` = `DIPToScreenPoint(origin)` + `ScaleToEnclosingRect(r, scale).size()` → the size can exceed the physical monitor by 1 px at fractional scales. `[read-source]` `screen_win.cc` L607-L631, L762-L776. **H**

### 2.3 Is the Electron process DPI-aware on Windows?

Yes: the exe manifest contains `<dpiAware>true/pm</dpiAware>` (per-monitor) and `asInvoker`. `[read-source]` `E/shell/browser/resources/win/dpi_aware.manifest`, `E/BUILD.gn` L1822-L1828. Chromium's `base::win::EnableHighDPISupport()` upgrades to Per-Monitor V2 when called (`C/base/win/win_util.cc` L1031-L1049) — I did not find the call site in Electron's own sources, so "V2 vs V1" is `[inferred]` **M**; "per-monitor aware, Win32 calls in the main process see **physical pixels**, no DPI virtualisation" is **H**. Consequence: a native addon loaded in the main process (`SetCursorPos`, `GetCursorPos`, `GetMonitorInfo`, `GetSystemMetrics(SM_*VIRTUALSCREEN)`) works in physical pixels.

### 2.4 Recipe: normalised point (0..1) on a display → OS injection coordinates

The viewer sends `{displayId, nx, ny}` with `nx, ny ∈ [0,1]` relative to the *video frame of that display*.

**Windows** — `SendInput` absolute coordinates. `[read-docs]` `MS/winuser_ns-winuser-mouseinput.md` L112-L138:
> "If MOUSEEVENTF_ABSOLUTE value is specified, dx and dy contain normalized absolute coordinates between 0 and 65,535. … Coordinate (0,0) maps onto the upper-left corner of the display surface; coordinate (65535,65535) maps onto the lower-right corner. In a multimonitor system, the coordinates map to the primary monitor." — "If MOUSEEVENTF_VIRTUALDESK is specified, the coordinates map to the entire virtual desktop."
> "Relative mouse motion is subject to the effects of the mouse speed and the two-mouse threshold values."

Virtual screen: bounding rect of all monitors, primary monitor contains (0,0), coordinates can be negative (`MS/win32_virtual-screen.md`); `SM_XVIRTUALSCREEN=76, SM_YVIRTUALSCREEN=77, SM_CXVIRTUALSCREEN=78, SM_CYVIRTUALSCREEN=79` (`MS/winuser_nf-winuser-getsystemmetrics.md`).

```ts
// main process, Windows.  [inferred composition of the facts above — must be validated on a mixed-DPI machine]
const phys = screen.dipToScreenRect(null, display.bounds)      // physical px in virtual-desktop space (may be negative)
const px = phys.x + Math.round(nx * (phys.width  - 1))
const py = phys.y + Math.round(ny * (phys.height - 1))
// if the input library takes pixels in virtual-desktop space: pass (px, py).
// if it takes raw SendInput units:
const dx = Math.round(((px - vx) * 65535) / (vw - 1))          // vx,vy,vw,vh = SM_X/Y/CX/CYVIRTUALSCREEN
const dy = Math.round(((py - vy) * 65535) / (vh - 1))
// flags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK     (never relative moves: pointer acceleration applies)
```
Prefer the real captured frame size (`track.getSettings().width/height` when captured at native resolution) over `phys.width/height` to avoid the ±1 px of `ScaleToEnclosingRect`.

**macOS** — `CGEventCreateMouseEvent(…, mouseCursorPosition, …)`: *"The position of the mouse cursor in global coordinates."* `[read-docs]` Apple (`developer.apple.com/…/cgevent/init(mouseeventsource:mousetype:mousecursorposition:mousebutton:)`). Global display coordinates are points with the origin at the top-left of the main display — the same space Chromium builds `Display.bounds` in (`screen_mac.mm` L84-L104, L313 "Flip coordinates to gfx (0,0 in top-left corner) using primary screen"). So:
```ts
const x = display.bounds.x + nx * display.bounds.width     // points, floats allowed, NO multiplication by scaleFactor
const y = display.bounds.y + ny * display.bounds.height
```
`[inferred]` (source + Apple doc; not executed) **M-H**.

**Linux / X11** — XTest takes root-window pixels:
```ts
const pxW = frameWidth  ?? Math.round(display.size.width  * display.scaleFactor)   // prefer the captured frame size
const pxH = frameHeight ?? Math.round(display.size.height * display.scaleFactor)
const x = display.nativeOrigin.x + Math.round(nx * (pxW - 1))
const y = display.nativeOrigin.y + Math.round(ny * (pxH - 1))
```
`[executed]` for the single-display case (window at DIP 100,100 is at X pixel 200,200 with scale 2); multi-monitor is `[read-source]` only.

**Linux / Wayland** — no global coordinate space is exposed to clients (`getBounds()` returns `{x:0,y:0}`, `E/docs/api/base-window.md` L788, L1008; `getCursorScreenPoint()` returns `{0,0}`). XTest only reaches XWayland clients `[inferred]` **M**. Needs `org.freedesktop.portal.RemoteDesktop` (libei) — out of Chromium/Electron scope.

### 2.5 Mixed-DPI / multi-monitor pitfalls

- Never compute physical = DIP × scaleFactor for a *secondary* monitor on Windows or X11: the DIP layout is re-flowed (§2.1). Use `dipToScreenRect`/`dipToScreenPoint` (Win), `nativeOrigin` (X11). **H**
- `Display.size × scaleFactor` loses up to 1 px at fractional scales: `[executed]` 1366×768 → @1.25 `size 1092×614`, @1.5 `size 910×512` (`X/out/01-screen-1366-sf1.25.log`, `…sf1.5.log`). **H**
- Windows `scaleFactor` includes the accessibility text-scale multiplier, so it may be e.g. 1.25 × 1.15 and not match "DPI/96". **H** `[read-source]`
- Windows comment in Chromium: *"a DIP point could map to multiple screen points due to overlap"* when a scaled display has no room for its children (`screen_win.cc` L356-L359). Send per-display normalised coordinates, never global DIP points. **H**
- `Display.id` on Windows is not stable across reboots; on X11 it can be a small index. Do not persist it; persist `label` + bounds as a hint. **H**
- `screen` events to re-publish the layout to the viewer: `display-added`, `display-removed`, `display-metrics-changed` (`changedMetrics`: `bounds`, `workArea`, `scaleFactor`, `rotation`). `[read-docs]` `E/docs/api/screen.md` L73-L101. Posted non-nested from the UI thread (`electron_api_screen.cc` L143-L163). **H**
- The `screen` module throws before `app` is ready (`electron_api_screen.cc` L204-L209). **H**
- Negative coordinates are normal (monitor left of / above the primary). **H** `[read-docs]` `MS/win32_virtual-screen.md`.

---

## 3. Item 2 — `desktopCapturer.getSources` and display media

### 3.1 `display_id` ↔ `Display.id`

`[read-source]` `E/shell/browser/api/electron_api_desktop_capturer.cc` L483-L551; docs `E/docs/api/structures/desktop-capturer-source.md`.

| OS | `source.id` | `display_id` |
|---|---|---|
| Windows | `screen:<n>:0` | set **only when the DirectX (DXGI) capturer is in use**: DXGI device name → `MONITORINFOEX.szDevice` → `DisplayIdFromMonitorInfo` = same hash as `Display.id` (L489-L530). Otherwise `''`. If `GetDeviceNames` fails the whole call rejects (L498-L502). **H** |
| macOS | `screen:<CGDirectDisplayID>:0` | `String(CGDirectDisplayID)` = `String(Display.id)` (L531-L535). **H** |
| Linux X11 | `screen:<atom>:0` where `<atom>` is the numeric X atom of the RandR monitor name — **changes between X sessions** (`screen:400:0` on `:170`, `screen:344:0` on `:171`) | mapped through RandR to the same EDID/index id as `Display.id` (L58-L152, L536-L548). `[executed]`: `display_id: "60"` = `Display.id 60`. **H** |
| Linux Wayland (PipeWire) | one portal-chosen source, reported as a *window* source when both types are requested | `''` `[read-source]` L370-L403 + docs caveat. **M** |

Window sources always have `display_id: ''`. The doc says the `YY` of `window:XX:YY` is "1 for the current process, 0 for all others"; `[executed]` own windows came back as `window:4194306:1` and `window:4194313:2` (it is a per-window registration counter) — test `!== '0'`, not `=== '1'`. These ids equal `win.getMediaSourceId()`.

Recommended mapping code: `displays.find(d => String(d.id) === source.display_id)`; fallback when `display_id === ''`: if there is exactly one display use it, otherwise fall back to list order and say so in the UI.

### 3.2 Ordering and names

Screen sources are listed in the order of the native capturer's `GetSourceList()` and named `Entire screen` when there is one, `Screen 1..N` (by list index, localised) when several. `[read-source]` `C/chrome/browser/media/webrtc/native_desktop_media_list.cc` L399, L493-L511. The order is the capturer's enumeration order (DXGI adapter/output order on Windows per the comment at `electron_api_desktop_capturer.cc` L496-L497) — **not** guaranteed primary-first. Window sources: z-order, top-most first `[executed]` (`G-win-two` created last, listed first). With `types: ['screen','window']` on X11 screens came first `[executed]`, but the code appends whichever list becomes ready first (L435-L451) — do not rely on it. **H**

### 3.3 Cost (thumbnails)

`[read-docs]` `E/docs/api/desktop-capturer.md` L110-L113: "Set width or height to 0 when you do not need the thumbnails. This will save the processing time required for capturing the content of each window and screen."

`[executed]` `X/02-capturer.js` (1 screen 1920×1080, 2 own windows, 3 runs each; logs `X/out/02-capturer.log` (no WM) and `X/out/02-capturer-openbox.log`):

| call | ms |
|---|---|
| `types:['screen']`, `thumbnailSize {0,0}` | 1.4 – 2.4 |
| `types:['screen']`, default 150×150 (returned 150×84) | 11 – 13.6 |
| `types:['screen']`, 1920×1080 | 16 – 20 |
| `types:['window']`, `{0,0}` (openbox) | ~10 |
| `types:['window']` default thumbnails (+icons) | 15 – 30 |
| `types:['screen','window']`, `{0,0}` (openbox) | ~9.5 |
| **any call including `'window'` when there are zero capturable windows** (bare Xvfb without a window manager) | **~3002** and returns `[]` — even for `['screen','window']` |

The 3 s is `kDesktopCapturerReadyTimeout = base::Seconds(3)` (`electron_api_desktop_capturer.cc` L197-L201, L425-L432): a list with no sources never becomes "ready". **Use `types: ['screen']` with `thumbnailSize: {width:0,height:0}` in the capture path** (≈2 ms). Invalid options reject with `Error: Invalid options`.

### 3.4 macOS behaviour

- `getSources()` starts with `ui::TryPromptUserForScreenCapture()` = `CGRequestScreenCaptureAccess()`; if it returns false the promise **rejects with the string `"Failed to get sources."`** (a string, not an `Error`). `[read-source]` `electron_api_desktop_capturer.cc` L360-L365, L572-L581; `C/ui/base/cocoa/permissions_utils.mm` L105-L111; `E/lib/browser/api/desktop-capturer.ts` L89-L92. So **yes, the first call triggers the system prompt**, and that same call fails. **H**
- On macOS ≥14.4 Electron forces the ScreenCaptureKit paths (`ScreenCaptureKitPickerScreen`, `ScreenCaptureKitStreamPickerSonoma`, and `ThumbnailCapturerMac:capture_mode/sc_screenshot_manager`) "to avoid warning dialogs on macOS 14.4 and higher", and disables `TimeoutHangingVideoCaptureStarts`. `[read-source]` `E/shell/browser/feature_list_mac.mm` L14-L41. **H**
- System picker: `setDisplayMediaRequestHandler(handler, { useSystemPicker: true })` — "experimental, … MacOS 15+ only. If the system picker is available and `useSystemPicker` is set to `true`, the handler will not be invoked." `[read-docs]` `E/docs/api/session.md` L1236-L1246; implementation: `isDisplayMediaSystemPickerAvailable()` is `@available(macOS 15.0, *)` (`E/shell/browser/api/electron_api_desktop_capturer_mac.mm` L10-L15) and the JS wrapper answers with a magic source `window:-4:<n>` (`E/lib/browser/api/session.ts` L8-L21, L45-L55; patch `E/patches/chromium/feat_allow_usage_of_sccontentsharingpicker_on_supported_platforms.patch`). For a remote-desktop **host** this is the wrong tool (a local human must pick every time, no programmatic choice of display): **do not set `useSystemPicker`**. **H**
- Electron patch: windows of the *current application* that have `setContentProtection(true)` (`NSWindowSharingNone`) are excluded from full-display ScreenCaptureKit captures; "only filters windows protected before the query runs". `[read-source]` `E/patches/chromium/feat_filter_out_non-shareable_windows_in_the_current_application_in.patch` (header). **H**
- macOS 15 "bypass the system private window picker" recurring consent and the `com.apple.developer.persistent-content-capture` entitlement: see §4.4.

### 3.5 Linux

- **X11** `[executed]`: no prompt of any kind; one source per RandR monitor; `display_id` filled; windows need a window manager to be enumerable.
- **Wayland / PipeWire**: `[read-docs]` `E/docs/api/desktop-capturer.md` L130-L134: "`desktopCapturer.getSources(options)` only returns a single source on Linux when using Pipewire. PipeWire supports a single capture for both screens and windows. If you request the window and screen type, the selected source will be returned as a window capture." `[read-source]`: PipeWire is used when the session type is Wayland (`C/content/public/browser/desktop_capture.cc` `CanUsePipeWire()`); the source list is "delegated": the portal dialog is shown from `getSources()` itself, the promise resolves on selection and rejects on dismissal (`electron_api_desktop_capturer.cc` L292-L301, L370-L403; default `auto_show_delegated_source_list = true` at `native_desktop_media_list.cc` L777); there is **no 3 s deadline** for delegated lists (L425-L432). So **every `getSources()` call = one portal dialog**. **H** for "prompts", from source.
- Can the Wayland choice be persisted (portal restore token)? **Unknown** — the code is in `third_party/webrtc/modules/desktop_capture/linux/wayland/`, which I could not fetch. `[inferred]` from memory (**L-M**): WebRTC uses the portal's *transient* persist mode (valid while the app runs) and reuses the token between the picker and the capture stream, so there is no persistence across app restarts and no way to pre-select a monitor.
- Electron 45 runs as a native Wayland client by default in Wayland sessions; `--ozone-platform=x11` forces XWayland (`E/docs/breaking-changes.md` L841-L846). Under XWayland, X11 screen capture does not see native Wayland windows `[inferred]` **M**.

### 3.6 `session.setDisplayMediaRequestHandler` in v45

`[read-docs]` `E/docs/api/session.md` L1207-L1293, typings `d.ts` L14389-L14392, L25151-L25156. `[read-source]` `E/shell/browser/electron_browser_context.cc` L770-L935.

- `request`: `{ frame: WebFrameMain|null, securityOrigin, videoRequested, audioRequested, userGesture }`.
- `callback(streams | null)`; `streams = { video?: {id, name} | WebFrameMain, audio?: 'loopback' | 'loopbackWithMute' | WebFrameMain, enableLocalEcho?: boolean }`. A `WebFrameMain` captures the whole tab that contains the frame.
- `callback(null)` → `getDisplayMedia()` rejects with `AbortError` (`[executed]`: `AbortError: Invalid capture constraints`).
- If video was requested and no video is supplied → the callback **throws** `TypeError: Video was requested, but no video stream was provided` in the main process (source L911-L919). Wrap the call in try/catch.
- Audio requested but not supplied → fine, video-only stream `[executed]`.
- No handler installed → `NotSupportedError: Not supported` `[executed]`.
- Permission flow: `setPermissionRequestHandler` is asked for `display-capture` first (`details.mediaTypes` = `['video']` or `['audio','video']`), then the display-media handler runs. Denied → `NotAllowedError: Permission denied` `[executed]`.
- **No user gesture is required**: a fresh page with `navigator.userActivation.isActive === false` got a stream, the handler saw `request.userGesture === false`. `[executed]` `X/08-ice-gesture.js`. The gate is entirely ours → the handler must verify `request.frame`'s origin and the app's own session state (accepted / unattended-authenticated).
- Result on X11 `[executed]`: track label `Entire screen`, settings `{displaySurface:'monitor', cursor:'always', width:1920, height:1080, frameRate:30, deviceId:'screen:344:0'}`; `{width:{max:1280}, height:{max:720}}` constraints downscale (`resizeMode: 'crop-and-scale'`). The cursor is composited into the frames by default.

**System-audio loopback, per OS**

| OS | status |
|---|---|
| Windows | supported: docs say `loopback`/`loopbackWithMute` "will capture system audio, and is currently only supported on Windows" (`session.md` L1227-L1231). `[read-docs]` **H** |
| macOS | the same docs sentence says Windows-only, but `E/docs/api/desktop-capturer.md` L136-L170 documents system audio on macOS ≥13 and, since Electron 39, CoreAudio Tap on macOS ≥14.2 — requires `NSAudioCaptureUsageDescription` in Info.plist; "If the permission is missing or has been denied, `desktopCapturer` still produces an audio track, but it is created in the `ended` state and never delivers samples. No warning or error is surfaced". The code accepts the string on every OS and maps it to `kLoopbackWithoutChromeId` on mac/win when `restrictOwnAudio` (`electron_browser_context.cc` L884-L899). `[read-docs]`+`[read-source]`; works-in-practice `[inferred]` **M** |
| Linux | Chromium 156 has a PulseAudio loopback manager (`C/media/audio/pulse/audio_manager_pulse.cc` L265-L280) → should work with PulseAudio/pipewire-pulse `[read-source]` **M**. `[executed]` in this container (no PulseAudio, ALSA fallback): the track is created (`label 'System audio'`, `readyState 'live'` at the time of sampling) but ALSA logs `Unknown PCM loopback` — no audio. Legacy `getUserMedia` desktop audio → `NotReadableError: Could not start audio source`. |

Recommendation: ship v1 **without** system audio; add it per-OS later behind capability detection.

### 3.7 Is the legacy `chromeMediaSource: 'desktop'` path still supported?

Yes, still implemented and **not marked deprecated** in the v45 docs, but changed in 45 (`E/docs/breaking-changes.md` L77-L101, L139-L172; code `E/shell/browser/web_contents_permission_helper.cc` L96-L140):
- only screen/window ids from `desktopCapturer.getSources()` are accepted; a WebContents id fails with "Invalid state";
- it now raises the `display-capture` permission request and is subject to the `display-capture` Permissions-Policy;
- `[executed]` `X/03-displaymedia.js`: works for `screen:344:0` (track label `Screen`, no `displaySurface`/`cursor` settings) and for `win.getMediaSourceId()`; bogus id → `NotReadableError: Could not start video source`.

Recommendation: use `getDisplayMedia()` + `setDisplayMediaRequestHandler` (the documented path, gives `displaySurface`/`cursor` settings and one place to authorise). Keep the legacy path only as a fallback if another spike shows a need.

---

## 4. Item 3 — macOS permissions (nothing here was executed)

### 4.1 Electron APIs

| API | fact |
|---|---|
| `systemPreferences.getMediaAccessStatus('screen')` | implemented as `CGPreflightScreenCaptureAccess() ? 'granted' : 'denied'` → **never `not-determined`/`restricted`** for `screen`. `[read-source]` `E/shell/browser/api/electron_api_system_preferences_mac.mm` L652-L668; `C/chrome/browser/permissions/system/system_media_capture_permissions_mac.mm` L114-L135; `C/ui/base/cocoa/permissions_utils.mm` L105-L107. **H**. Does not prompt. Method is `undefined` on Linux (`[executed]` `X/06-…` `misc.systemPreferences`), on Windows `screen` is always `granted` (`E/docs/api/system-preferences.md`). |
| `systemPreferences.askForMediaAccess(type)` | only `microphone` / `camera` (AVCaptureDevice); other values reject "Invalid media type". `[read-docs]`+`[read-source]` same file L670-L690. **H** |
| trigger the Screen Recording prompt | call `desktopCapturer.getSources({types:['screen'], thumbnailSize:{width:0,height:0}})` (it calls `CGRequestScreenCaptureAccess`, macOS 10.15+). It rejects when not yet granted. `[read-source]`. macOS shows the dialog only the first time; later calls just return false `[inferred]` **M** |
| `systemPreferences.isTrustedAccessibilityClient(prompt)` | `AXIsProcessTrustedWithOptions({kAXTrustedCheckOptionPrompt: prompt})`. `[read-source]` L570-L574. Apple: "Prompting occurs asynchronously and does not affect the return value." `[read-docs]` Apple JSON for `axisprocesstrustedwithoptions`. → call with `false` to poll, with `true` once to show the system dialog. **H** |
| after the user flips the switch | Screen Recording: the running process usually keeps seeing `denied` until relaunch (System Settings offers "Quit & Reopen") `[inferred]` **M**. `askForMediaAccess` docs say the same for mic/camera ("a restart of the app will be required"). Offer a "Relaunch" button: `app.relaunch(); app.exit(0)`. |

Input injection on macOS (`CGEventPost`) needs the Accessibility grant (Privacy & Security → Accessibility); without it events are dropped silently `[inferred]` **M-H**. `CGRequestPostEventAccess()`/`CGPreflightPostEventAccess()` exist since macOS 10.15 (`[read-docs]` Apple, no description on the page).

### 4.2 Info.plist keys

| key | needed for | source |
|---|---|---|
| `NSAudioCaptureUsageDescription` | system-audio capture on macOS ≥14.2 | `[read-docs]` `E/docs/api/desktop-capturer.md` L122, L136-L157 |
| `NSMicrophoneUsageDescription`, `NSCameraUsageDescription` | only if voice/video chat is added | `[read-docs]` `E/docs/api/system-preferences.md` (askForMediaAccess) |
| (none) for Screen Recording | Electron's docs name no usage-description key for screen capture; none for Accessibility either | `[read-docs]` absence + `[inferred]` **M** |
| `LSUIElement` | optional, hides the Dock icon (tray-only host mode) | `[inferred]` |

electron-builder: `mac.extendInfo` = "The extra entries for `Info.plist`" (`EB/out/options/macOptions.d.ts` L113).

### 4.3 Hardened runtime / entitlements / signing

- electron-builder defaults: `hardenedRuntime: true`; default entitlements template `EB/templates/entitlements.mac.plist` = `com.apple.security.cs.allow-jit`, `com.apple.security.cs.allow-unsigned-executable-memory`, `com.apple.security.cs.disable-library-validation`. `[read-source]` **H**
- "your app may crash if the right entitlements are not set like `com.apple.security.cs.allow-jit` for example on arm64 builds with Electron 20+" (`macOptions.d.ts` L41). **H**
- Add `com.apple.security.device.audio-input` (mic) / `com.apple.security.device.camera` only if those features exist `[inferred]` **M**. There is no hardened-runtime entitlement for Screen Recording or Accessibility — they are pure TCC user grants `[inferred]` **M-H**.
- `mac.identity`: not set → searches the keychain, and "If none is found, signing is skipped for all architectures — there is no automatic ad-hoc fallback"; `null` → skip; `"-"` → explicit ad-hoc; ad-hoc + hardened runtime needs `disable-library-validation` or `hardenedRuntime: false` (`macOptions.d.ts` L20-L29, L137-L141). `[read-docs]` **H**
- APIs that misbehave unless signed (+notarised): `safeStorage` (Keychain re-prompts after every update), `app.setLoginItemSettings` ("may silently fail to take effect"), cookie-encryption fuse, `autoUpdater`. `[read-docs]` `E/docs/tutorial/code-signing.md` L79-L98; `E/docs/api/app.md` (setLoginItemSettings IMPORTANT note). **H**
- TCC and unsigned / ad-hoc builds `[inferred]` **M-H**: TCC keys a grant to the code's designated requirement. With a Developer ID signature that is bundle-id + team → grants survive updates. With an ad-hoc signature it is the cdhash → **every rebuild/update is a "new app"**: Screen Recording and Accessibility must be granted again, and the old checkbox stays in System Settings looking enabled while not applying (user must remove it with "–" and re-add; or `tccutil reset ScreenCapture <bundle-id>` / `tccutil reset Accessibility <bundle-id>`). Unsigned/un-notarised downloads are also blocked by Gatekeeper on first open.
- Running unpackaged (`electron .` from a terminal/IDE): macOS attributes the permission to the *responsible process*, i.e. Terminal/iTerm/VS Code must be granted. `[read-docs]` for audio in `E/docs/api/desktop-capturer.md` L139-L145; same mechanism for Screen Recording/Accessibility `[inferred]` **M-H**.

### 4.4 macOS 14.4+/15: persistent capture entitlement

`com.apple.developer.persistent-content-capture` — "A Boolean value that indicates whether a Virtual Network Computing (VNC) app needs persistent access to screen capture." macOS 14.4+. "Before your app can use this entitlement, request permission to use it by submitting the Persistent Content Capture Entitlement Request form. After receiving permission from Apple … add it to your app's profile". `[read-docs]` Apple documentation JSON (`developer.apple.com/tutorials/data/documentation/bundleresources/entitlements/com.apple.developer.persistent-content-capture.json`). **H** for existence/terms.
What it buys in practice (suppressing the periodic "…is requesting to bypass the system private window picker and directly access your screen and audio" re-consent introduced with macOS 15) is `[inferred]` **M** — see open questions. It is a restricted entitlement: needs a Developer ID + provisioning profile, i.e. impossible for unsigned/ad-hoc builds.

### 4.5 Opening the right System Settings pane

`shell.openExternal(url)` with (community-known, **not documented by Apple**, `[inferred]` **M**, must be tested on macOS 13/14/15/26):
```
x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture     (Screen & System Audio Recording)
x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility     (Accessibility)
x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent       (Input Monitoring — only needed if we *listen* to global keys)
x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone
```
Remember `openExternal` raises the `openExternal` permission only for renderer-initiated navigations; calling it from the main process is unconditional.

### 4.6 Recommended first-run flow on macOS

1. `getMediaAccessStatus('screen')`; if `denied` show our own explainer, then call `desktopCapturer.getSources(...)` inside try/catch (prompt appears, call rejects), then show "Open System Settings" + "Relaunch".
2. `isTrustedAccessibilityClient(false)`; if false explain, then `isTrustedAccessibilityClient(true)` once, poll with `false` every ~1 s until true (no relaunch normally needed `[inferred]` **M**).
3. Never start a session as host until both are true; report "view-only" capability to the peer if only Screen Recording is granted.

---

## 5. Item 4 — Windows specifics (nothing here was executed)

### 5.1 UIPI and elevated windows

`[read-docs]` `MS/winuser_nf-winuser-sendinput.md` L87-L95:
> "This function fails when it is blocked by UIPI. Note that neither GetLastError nor the return value will indicate the failure was caused by UIPI blocking." — "This function is subject to UIPI. Applications are permitted to inject input only into applications that are at an equal or lesser integrity level."

Electron's exe manifest is `asInvoker` (`E/BUILD.gn` L1826) and electron-builder's `win.requestedExecutionLevel` defaults to `asInvoker` (`EB/out/options/winOptions.d.ts` L41-L45) → GalmaDesk runs at medium integrity. Therefore, with the planned design:

| target on the host | capture | inject input |
|---|---|---|
| normal apps of the logged-in user | yes | yes |
| elevated windows (Task Manager, regedit, an installer after UAC, admin terminal) | yes (same desktop) `[inferred]` **H** | **no — silently ignored**, with no error to detect |
| UAC consent prompt (default policy: secure desktop) | **no** | **no** |
| lock screen / logon screen / Ctrl+Alt+Del screen | **no** | **no** |

Electron's own docs confirm the UIPI symptom for a related feature and name the two ways out: "your app must be run with Administrator privileges or configured with UIAccess privileges" (`E/docs/api/browser-window.md` L1621-L1630).

### 5.2 Secure desktop

`[read-docs]` `MS/win32_desktops.md`:
> "By default, there are three desktops in the interactive window station: Default, ScreenSaver, and Winlogon." … "During the user's session, the system switches to the Winlogon desktop when the user presses the CTRL+ALT+DEL key sequence, or when the User Account Control (UAC) dialog box is open." … "The Winlogon desktop's security descriptor allows access to a very restricted set of accounts, including the LocalSystem account. Applications generally do not carry any of these accounts' SIDs in their tokens and therefore cannot access the Winlogon desktop or switch to a different desktop…"
> "Window messages can be sent only between processes that are on the same desktop."

Consequences `[inferred]` **H**: while the secure desktop is active, a process on `WinSta0\Default` can neither capture it (the stream freezes or goes black) nor inject into it. Reaching it needs a process running as LocalSystem attached to the input desktop (`OpenInputDesktop` + `SetThreadDesktop`; note `SetThreadDesktop` "will fail if the calling thread has any windows or hooks on its current desktop" — `MS/winuser_nf-winuser-setthreaddesktop.md`), i.e. a Windows service that spawns a capture/input helper into the console session. That is a v2 feature; it also forces a per-machine installer.

### 5.3 Ctrl+Alt+Del — `SendSAS`

`[read-docs]` `MS/sas_nf-sas-sendsas.md` L61-L77:
> "To successfully call the SendSAS function, an application must either be running as a service or have the uiAccess attribute of the requestedExecutionLevel element set to "true" in its application manifest. If an application is not running as a service, it must be running as either the current user or the LocalSystem account to call SendSAS. In addition, if an application is not running as a service, User Account Control must be turned on to call SendSAS."
> "Applications with the uiAccess attribute set to "true" must be signed by using Authenticode. In addition, the application must reside in a protected location in the file system. Currently, there are two allowable protected locations: \Program Files\ , \windows\system32\"
> "The local security policy of a computer must be configured to allow services and applications to simulate a SAS." (GPO: Computer Configuration | Administrative Templates | Windows Components | Windows Logon Options | "Disable or enable software Secure Attention Sequence"). DLL: `sas.dll`, Windows 7+.

So: **an unsigned, per-user-installed, asInvoker Electron app cannot send Ctrl+Alt+Del.** Injecting the three keys with `SendInput` does not produce a SAS `[inferred]` **H**. v1: hide/disable the "Send Ctrl+Alt+Del" button on Windows hosts (offer Ctrl+Shift+Esc = Task Manager instead, which is injectable — but Task Manager itself is elevated for admin users, see 5.1).

### 5.4 What can be done without a service (ordered by cost)

1. v1: accept the limits; detect and tell the viewer. Signals available: `powerMonitor` `lock-screen` / `unlock-screen` (macOS + Windows only, `E/docs/api/power-monitor.md` L64-L70). For UAC/elevated focus there is no Electron signal; a native helper could compare the foreground window's process integrity level `[inferred]`.
2. Let the user start the host "as administrator": then input reaches elevated windows; still nothing on the secure desktop `[inferred]` **H**.
3. `uiAccess="true"` manifest: bypasses UIPI for input and allows `SendSAS`, but requires Authenticode signature + install under `%ProgramFiles%` (per-machine) (`MS/sas_…` Important note). 
4. LocalSystem service + helper on the input desktop: everything, including logon screen and unattended access before login.

### 5.5 Autostart — `app.setLoginItemSettings`

`[read-docs]` `E/docs/api/app.md` (getLoginItemSettings/setLoginItemSettings); `[read-source]` `E/shell/browser/browser_win.cc` L65-L66, L658-L693.

- Windows: writes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\<name>` = `"<path>" <args…>`; `name` defaults to the AppUserModelID; `enabled:false` writes the `…\Explorer\StartupApproved\Run` "disabled" blob; `openAtLogin:false` deletes both. **Per-user only** — there is no option to write HKLM; `getLoginItemSettings().launchItems[].scope` reports `user` or `machine` entries. Options: `path` (default `process.execPath`), `args: string[]` ("Take care to wrap paths in quotes"), `enabled`, `name`. To read the state back you must pass the same `path`/`args` to `getLoginItemSettings`. **H**
- macOS: `SMAppService` (`type: 'mainAppService' | 'agentService' | 'daemonService' | 'loginItemService'`, `serviceName`); `openAsHidden` was removed in 44; unreliable unless packaged + signed + notarised. **H**
- Linux: the functions exist but are **no-ops** (`E/shell/browser/browser_linux.cc` L265-L271; `[executed]` returns `{openAtLogin:false, executableWillLaunchAtLogin:false, wasOpenedAtLogin:false}`) → write `~/.config/autostart/galmadesk.desktop` ourselves. **H**
- Recommended call (Windows): `app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'], name: 'GalmaDesk' })` and detect `process.argv.includes('--hidden')` to start in the tray. A Run-key start happens only after the user logs in.

### 5.6 `app.setAppUserModelId`, notifications, tray

- "For notifications on Windows, your Electron app needs to have a Start Menu shortcut with an AppUserModelID and a corresponding ToastActivatorCLSID"; in development "call `app.setAppUserModelId(process.execPath)`"; "You must call `app.setAppUserModelId()` before showing notifications". `[read-docs]` `E/docs/tutorial/notifications.md` L97-L113, L144. With electron-builder/NSIS the id must equal the build `appId` (the installer's shortcut carries it) `[inferred]` **M-H**. Call it first thing in `main` on win32: `app.setAppUserModelId('com.galmadesk.app')`.
- Tray, per OS `[read-docs]` `E/docs/api/tray.md`:
  - Windows: `click`, `right-click`, `double-click`, `middle-click`, `balloon-*`, `mouse-enter/leave/move`; `displayBalloon`, `focus`, `popUpContextMenu`; ICO recommended. `new Tray(image, guid)`: with a **signed** exe the GUID is tied to the signature and the icon keeps its position; unsigned → the GUID is tied to the exe *path* and "Changing the path to the executable will break the creation of the tray icon" → **do not pass a GUID while unsigned** (L78-L88).
  - macOS: template images (`…Template.png`, 16×16 + `@2x`), many extra events, `setTitle`.
  - Linux: StatusNotifierItem, falls back to GtkStatusIcon; `click` semantics vary by desktop; must call `setContextMenu` again after changing items (L37-L50). `[executed]` in this container (no session D-Bus): `new Tray()` succeeds, `getBounds()` is all zeros, nothing can be observed → tray code cannot be E2E-tested under bare Xvfb. Always give Linux a window-based fallback (the tray may simply not exist, e.g. stock GNOME).

### 5.7 NSIS per-user vs per-machine (electron-builder 26.18.0)

`[read-docs]` `EB/out/targets/nsis/nsisOptions.d.ts`:
- `oneClick` default `true`; `perMachine` default `false` ("If `oneClick` is `true` (default): Whether to install per all users (per-machine)"); with `oneClick:false, perMachine:false` the assisted installer shows an install-mode page; `allowElevation` default `true` (assisted only); `allowToChangeInstallationDirectory` default `false`; `packElevateHelper` default `true` ("required for electron-updater if per-machine installer used"); `guid`: deterministic from `appId` — "changing your `appId` will break silent upgrades".

Implications `[inferred]` **M-H**:

| | per-user (default one-click) | per-machine |
|---|---|---|
| install location | `%LOCALAPPDATA%\Programs\<app>` — user-writable | `%ProgramFiles%\<app>` |
| admin/UAC at install & update | none | yes (every update elevates) |
| can host a Windows service / `uiAccess` binary | **no** (uiAccess needs a protected location; a service running a user-writable exe is a privilege-escalation hole) | yes |
| app code can be tampered by the same user's malware | yes → ASAR integrity fuse matters more | needs admin |
| autostart | HKCU Run (works) | HKCU Run per user, or service |

Recommendation: v1 = per-user one-click NSIS, no service, clearly documented limits (5.1-5.3). Design the installer id (`appId`, `nsis.guid`) now so a later move to per-machine + service does not orphan installs.

### 5.8 SmartScreen for unsigned installers

Could not fetch a primary source (learn.microsoft.com blocked, the GitHub path I tried returned 404). `[inferred]` **M**: an unsigned or newly-signed installer downloaded with a browser carries Mark-of-the-Web and shows "Windows protected your PC" (More info → Run anyway); reputation accrues per file hash / per signing certificate; OV certificates start with no reputation; Edge/Chrome may additionally flag "not commonly downloaded". Antivirus heuristics are also likely to flag a tool that captures the screen and injects input — a reason to sign and to keep the behaviour transparent (visible session indicator, no hidden mode). Signing options known to electron-builder 26: `win.signtoolOptions` or `win.azureSignOptions` (Azure Trusted/Artifact Signing) (`EB/out/options/winOptions.d.ts` L25-L32).

### 5.9 Content protection of *other* apps affects us

`E/docs/api/browser-window.md` L1632-L1656: `setContentProtection(true)` uses `WDA_EXCLUDEFROMCAPTURE`; "Protection also applies in a Windows remote session. A Remote Desktop client still shows the window to the remote user, but **remote access software that works by capturing the desktop cannot**." → windows of password managers, banking apps, DRM video etc. are simply absent/black in GalmaDesk's stream. Expected, not a bug. **H**

---

## 6. Item 5 — Window behaviours

### 6.1 Always-on-top

`[read-docs]` `E/docs/api/base-window.md` (`setAlwaysOnTop(flag[, level][, relativeLevel])`): `level` is **macOS + Windows only**: `normal, floating, torn-off-menu, modal-panel, main-menu, status, pop-up-menu, screen-saver` (`dock` deprecated); default `floating`; "from `floating` to `status` included, the window is placed below the Dock on macOS and below the taskbar on Windows. From `pop-up-menu` to a higher it is shown above the Dock on macOS and above the taskbar on Windows"; `relativeLevel` macOS only; "Not supported on Wayland (Linux)". **H**

`[executed]` X11 + openbox (`X/06b-window-states.js`, `X/out/06b-window-states.log`): every level maps to the same `_NET_WM_STATE_ABOVE`; `setAlwaysOnTop(false)` clears it; **a focused fullscreen window is stacked above an always-on-top window** (`_NET_CLIENT_LIST_STACKING` bottom→top = `[alwaysOnTop, fullscreenNormal]`).
`[executed]` (`X/06-…`): `focusable: false` on Linux makes the window unmanaged (no `_NET_WM_STATE`, absent from `_NET_CLIENT_LIST_STACKING`), matching the docs: "On Linux setting `focusable: false` makes the window stop interacting with wm, so the window will always stay on top in all workspaces" (`E/docs/api/structures/base-window-options.md` L26-L30). On Windows `focusable:false` implies `skipTaskbar:true` (same doc).

Recommended "session active" indicator window:
```ts
new BrowserWindow({ width: 320, height: 56, frame: false, resizable: false, minimizable: false, maximizable: false,
  fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, focusable: false /* Linux: unmanaged, above fullscreen */,
  show: false, webPreferences: { sandbox: true, contextIsolation: true, preload } })
win.setAlwaysOnTop(true, 'screen-saver')                               // Windows/macOS: above taskbar/Dock and fullscreen apps
win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })     // macOS/Linux
win.showInactive()                                                     // never steal focus from the user
```
Caveat `[read-docs]`: `setVisibleOnAllWorkspaces` on macOS "will by default transform the process type between UIElementApplication and ForegroundApplication … this will hide the window and dock for a short time every time it is called" (`skipTransformProcessType` option). With `focusable:false` buttons still receive mouse clicks `[inferred]` **M** (test per OS).

### 6.2 `setContentProtection` — can we exclude our own indicator from our capture?

| OS | effect | source |
|---|---|---|
| Windows 10 2004+ | `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`: "the window will be removed from capture entirely"; older Windows behaves as `WDA_MONITOR` (black rectangle). "The change takes effect with the next desktop composition, not when the call returns". MS: "One use for this affinity is for windows that show video recording controls, so that the controls are not included in the capture." | `[read-docs]` `E/docs/api/base-window.md` L1438-L1462; `MS/winuser_nf-winuser-setwindowdisplayaffinity.md`; impl `E/shell/browser/native_window_views.cc` L1437-L1442 |
| macOS | `NSWindowSharingNone`. Docs: "newer Mac applications that use `ScreenCaptureKit` will capture your window despite `win.setContentProtection(true)`" — but Electron's *own* SCK capture filters out the current app's protected windows (patch, §3.4), if protected **before** the capture starts. | `[read-docs]` `E/docs/api/browser-window.md` L1658-L1662; `[read-source]` patch |
| Linux | **no-op**: `IsContentProtected()` "Not implemented on Linux", returns false. `[executed]`: `isContentProtected() === false` after `setContentProtection(true)` and the magenta indicator pixel is present in the captured frame (`[254,2,252]` at 1700,60). | `native_window_views.cc` L1437-L1450; `X/out/06-windows-shortcuts-power.log` |

So: **yes on Windows 10 2004+ and macOS (call it before starting capture), no on Linux.** Product decision: it is arguably *better* that the remote viewer also sees the indicator; if we hide it, hide it consistently and keep an in-viewer indicator instead. Do not rely on it for anything security-relevant.

### 6.3 Other window facts

- `setVisibleOnAllWorkspaces(visible[, {visibleOnFullScreen, skipTransformProcessType}])`: macOS + Linux; "does nothing on Windows"; `isVisibleOnAllWorkspaces()` "always returns false on Windows". `[read-docs]`. `[executed]` X11: sets `_NET_WM_DESKTOP = 0xFFFFFFFF`.
- `skipTaskbar` / `setSkipTaskbar`: macOS + Windows only. `[read-docs]`. `[executed]` X11: the function exists but `_NET_WM_STATE_SKIP_TASKBAR` is never set.
- Frameless + draggable: `frame: false` and CSS `app-region: drag` on the handle, `app-region: no-drag` on buttons (`E/docs/tutorial/custom-window-interactions.md` L6-L46). Draggable regions swallow mouse events (no click/hover inside them).
- `setIgnoreMouseEvents(true, {forward:true})`: `forward` macOS + Windows; on Windows forwarding stops while an elevated window has focus (UIPI) (`E/docs/api/base-window.md` L1411-L1436).
- `closable` is not implemented on Linux; `setHiddenInMissionControl`, `setWindowButtonVisibility` are macOS-only (`undefined` on Linux `[executed]`).

### 6.4 Fullscreen + keyboard capture — Keyboard Lock API

Status in Electron 45.8.2: **supported**. `navigator.keyboard.lock/unlock/getLayoutMap` exist on `file://` and on a secure custom scheme `[executed]`; Electron routes the request through the `keyboardLock` permission (`E/shell/browser/api/electron_api_web_contents.cc` L2187-L2214; `E/shell/browser/web_contents_permission_helper.cc` L341-L360; listed in `E/docs/api/session.md` L1044). The docs carry no "added in" version for it and I did not bisect, so "since which version" is **unknown** (see open questions). Requirements:

1. secure context, **top-level frame only** ("only honoured for the primary main frame", `web_contents_permission_helper.cc` L345-L356);
2. `setPermissionRequestHandler` must grant `keyboardLock` (and `fullscreen`);
3. **HTML fullscreen** must be active: `KeyboardLockController::LockKeyboard` only engages when `web_contents->IsFullscreen()` (`C/chrome/browser/ui/exclusive_access/keyboard_lock_controller.cc` L193-L205);
4. the window must be focused.

`[executed]` X11 + openbox, `X/05-keyboardlock.js`, `X/05b-keyboardlock-variants.js`:

| state | Alt+Tab | result |
|---|---|---|
| windowed, no lock | taken by the WM (page saw only `AltLeft`, got `blur`) | baseline |
| windowed, `lock()` resolved | still taken by the WM | lock has no effect outside fullscreen |
| `BrowserWindow.setFullScreen(true)` + `lock()` | still taken by the WM | window-fullscreen is not enough |
| `document.documentElement.requestFullscreen()` + `lock()` | **delivered to the page** (`A-AltLeft, A-Tab`), no blur; also `Super+E`, `Alt+F4` (window not closed), `Ctrl+Alt+Left`, `F11`, `Ctrl+R/W`, `Ctrl+Shift+I` | full capture |
| HTML fullscreen + `lock(['Tab','AltLeft','MetaLeft','KeyE'])` | Alt+Tab and Super+E delivered; `ArrowLeft` of Ctrl+Alt+Left was not (not in the list) | only listed codes are grabbed |

Escape `[executed]`: with `lock()` (all keys) a tap of Esc is delivered to the page and fullscreen stays; **holding Esc 1.0 s keeps fullscreen, holding 2.5 s exits** (`kHoldEscapeTime = 1500 ms`, `keyboard_lock_controller.cc` L28). If `Escape` is not in the lock list, a tap exits fullscreen and the page never sees it. After `unlock()` a tap of Esc exits fullscreen.

Per-OS mechanism `[read-source]`:
- X11: `XGrabKey` on Escape, ContextMenu and the 8 modifier keys when "all keys" are requested (`C/ui/ozone/platform/x11/x11_keyboard_hook.cc`): works because every system shortcut starts with a modifier; un-modified keys the WM/DE grabs (PrintScreen, media keys) are *not* captured unless listed explicitly.
- Windows: low-level keyboard hook; "intercept system key combinations such as Alt + Tab"; "Only intercept modifiers and allow all other keys to pass through"; "only engaged when our window is fullscreen and focused" (`C/ui/events/win/modifier_keyboard_hook_win.cc` header comment). Ctrl+Alt+Del and Win+L cannot be intercepted by any hook `[inferred]` **H**.
- macOS: `KeyboardHook::CreateModifierKeyboardHook` returns `nullptr` (`C/ui/events/mac/keyboard_hook_mac.mm`) → no OS-level hook: Cmd+Tab, Cmd+Space, Mission Control keys stay with the system `[inferred from source]` **M**; app-level shortcuts are still routed to the page.
- Wayland: not investigated (compositor "keyboard shortcuts inhibit" protocol, may prompt) — open question.

### 6.5 `globalShortcut` as an escape hatch

`[executed]` X11 (`X/06-windows-shortcuts-power.js`): `register('CommandOrControl+Alt+Shift+F12')` → `true`; a second `register` of the same accelerator in the same process → `false`; fires while our window is focused **and** while another app (xterm) is focused; **does not fire while Keyboard Lock is active** (0 callbacks; the page received `ControlLeft, AltLeft, ShiftLeft, F12`). On Wayland it goes through the GlobalShortcuts portal (consent dialog on GNOME, needs a valid `desktopName`) (`E/docs/api/global-shortcut.md`).

→ The "leave remote control" combo must be handled **in the viewer's renderer keydown handler** (it sees every key during the lock), with press-and-hold Esc as Chromium's built-in fallback. Use `globalShortcut` only for host-side "panic: end all sessions" (it works when GalmaDesk is not focused) and expect it to be unavailable if another app registered the combo first (`register` returns `false`).

### 6.6 `powerSaveBlocker`, `powerMonitor`

- `powerSaveBlocker.start('prevent-display-sleep' | 'prevent-app-suspension')` → id; `stop(id)`; `isStarted(id)`; `prevent-display-sleep` wins over `prevent-app-suspension` (`E/docs/api/power-save-blocker.md`). `[executed]` Linux without D-Bus: ids `0,1`, `isStarted` true/false as expected — the real effect could not be observed here. Host: `prevent-display-sleep` while a session is active (a sleeping display stops producing frames on some OSes `[inferred]`), viewer: `prevent-display-sleep` while viewing.
- `powerMonitor` events: `suspend`, `resume` (all OSes); `lock-screen`, `unlock-screen` **macOS + Windows only**; `shutdown` Linux + macOS; `on-ac`/`on-battery` macOS + Windows; `getSystemIdleState(threshold)`, `getSystemIdleTime()` (all). `[read-docs]` `E/docs/api/power-monitor.md` L11-L112; `[executed]` Linux: idle state `active`, thermal `unknown`.
  Use: on `lock-screen` tell the viewer "host locked" (Windows: input no longer reaches the secure desktop); on `suspend` close sessions cleanly; on `resume` re-register with signalling.

### 6.7 Single-instance lock with custom userData dirs

`[read-docs]` `E/docs/api/app.md` (`requestSingleInstanceLock`): "The single instance lock is scoped to the application's user data directory (`app.getPath('userData')`). Processes that share the same user data directory (and on Windows, the same executable name) will share the single instance lock. To run multiple independent instances … set a different user data directory for each instance using `app.setPath('userData', newPath)` before calling `app.requestSingleInstanceLock()`." macOS/Linux: argv + `additionalData` travel in one message limited to 32 MB. `argv` of the second instance is not exact ("order might change and additional arguments might be appended").

`[executed]` `X/07-single-instance.js` + `X/07-run.sh`, log `X/out/07-single-instance.log`:
```
same --user-data-dir:        A gotLock=true ; A2 gotLock=false (exit) ; A receives
   second-instance argv=["--no-sandbox","--label=A2","--some-arg=galmadesk://connect/123","--allow-file-access-from-files","--ozone-platform=x11","07-single-instance.js"]
   additionalData={"from":"A2","pid":17328}
different --user-data-dir:   B gotLock=true while A alive
app.setPath('userData', dir) before the lock: C gotLock=true ; C2 gotLock=false ; C3 with default userData gotLock=true
```
→ The two-instance Playwright E2E plan works: give each Electron its own `--user-data-dir` (or `GALMADESK_USER_DATA` → `app.setPath('userData', …)` as the very first statement, before `requestSingleInstanceLock()`). Pass deep links through `additionalData`, not by parsing `argv`.

---

## 7. Item 6 — Clipboard, files, paths

### 7.1 Clipboard (main process only, async, since 44)

API surface `[executed]` (`Object.keys` on Linux): `clear, has, read, readText, write, writeText, selection`; `ClipboardItem` is exported by `electron`. `clear()` is synchronous (returns `undefined`); everything else returns a Promise.

Formats `[read-docs]` `E/docs/api/clipboard.md`, `E/docs/api/clipboard-item.md`:
- standard MIME: `text/plain`, `text/html`, `text/rtf`, `image/png`, `image/jpeg`…; payload `string | Blob` (strings are UTF-8);
- **files**: `text/uri-list` ↔ native file lists (`CF_HDROP` on Windows, `NSFilenamesPboardType` on macOS, `text/uri-list` on Linux); payload = RFC 2483 `file://` URIs separated by CRLF; non-file URIs are ignored; real absolute paths are returned in the main process;
- custom: `electron application/bookmark` (object `{title,url}`), `electron application/findtext` (macOS), `electron application/osclipboard;format="<native name>"` (raw OS format, also how unmapped native formats show up on read), and W3C `web <mime>` custom formats;
- "All entries supplied in a single `write()` call are committed to the system clipboard atomically";
- WARNING in the docs: never build a `ClipboardItem` from untrusted keys — `text/uri-list` and `osclipboard` are capabilities → **allow-list the MIME types that the remote peer may set** (v1: `text/plain` only, maybe `text/html` and `image/png`).

`[executed]` on X11 (`X/04-…`, `mainClipboard`): text round-trip with non-ASCII OK; one write of `text/plain`+`text/html`+`image/png` reads back as those three types plus `osclipboard` aliases (`STRING`, `TEXT`, `UTF8_STRING`, `text/plain;charset=utf-8`); PNG re-encoded (91 → 92 bytes); `text/uri-list` round-trips `file:///tmp/…`; `clipboard.selection` is independent of the main clipboard; 5 MB text: write 59 ms, read 11 ms.

**No change notification exists** (the module is not an EventEmitter; no sequence number/changeCount is exposed — grep of `E/shell`, `E/lib`, `E/docs/api/clipboard*.md` for `changeCount|SequenceNumber|clipboard-changed` finds nothing). → poll.

Polling cost `[executed]`:

| call | own process owns the clipboard (`X/04-…`) | another process owns it (`X/09-clipboard-poll.js`, 2 KB text + html + 1 MB custom blob) |
|---|---|---|
| `readText()` | 0.10 ms | 0.46 ms |
| `read()` (types only, payloads are lazy) | 0.31 ms | 1.66 ms |
| `has('text/plain')` | 0.13 ms | 1.53 ms |
| `readText()` + sha256 | — | 0.53 ms |
| `getType()` of the 1 MB blob | — | 9.6 ms |

→ polling every 500–1000 ms, **only while a session with clipboard sync is active**, hashing `readText()`, costs nothing measurable on X11. Remember the "echo" problem: remember the hash of what we just wrote for the peer and ignore it when it comes back.

Per-OS caveats:
- macOS ≥15.4 has a pasteboard-privacy setting: Chromium itself checks `NSPasteboard.generalPasteboard.accessBehavior` (`AlwaysAllow / AlwaysDeny / Ask`) and treats `Default` as "ask upon programmatic access" (`C/chrome/browser/permissions/system/system_media_capture_permissions_mac.mm` L137-L160). **Programmatic polling of the pasteboard may trigger a system paste-permission alert or be denied on new macOS versions** `[inferred from source]` **M** — must be tested on macOS 15.4+/26 before enabling polling there; fall back to "sync on focus change / on explicit action".
- Wayland: clients normally can only read the clipboard while focused `[inferred]` **M** → background polling will not work.
- Renderer `navigator.clipboard` `[executed]`: needs `clipboard-read` / `clipboard-sanitized-write` permission requests granted, works without a user gesture, but **fails when the document is not focused** (`NotAllowedError: … Document is not focused.`) → do all clipboard sync in the main process.

### 7.2 Files

- `File.path` is gone (removed in 32): `[executed]` `typeof file.path === 'undefined'`.
- `webUtils.getPathForFile(file)` (renderer/preload; works in a **sandboxed** preload): `[executed]` returns `/tmp/g-spike-file-….txt` for a file chosen through `<input type=file>`, and `''` for a `File` constructed in JS. Throws for non-`File` arguments (`E/docs/api/web-utils.md`). The same call is the way to get paths of files dropped onto the window (`drop` event → `event.dataTransfer.files[i]`) `[read-docs]`; drag-and-drop itself was not exercised here.
  Pattern: preload exposes `sendFiles(fileList)` that maps `webUtils.getPathForFile` and sends the paths over IPC; the main process validates (exists, regular file, size) and reads the file — never expose the raw path-returning function to page script if the page could ever render remote content.
- `shell.showItemInFolder(fullPath)`: "Show the given file in a file manager. If possible, select the file." (all OSes; `[read-docs]` `E/docs/api/shell.md` L24-L28; function present on Linux `[executed]`). Synchronous, no result.
- `app.getPath('downloads')`: `[executed]` in this container returned **`/root`** (the home directory) because no XDG user dirs are configured → on Linux always `mkdir -p` and be ready for "downloads == home". Suggest `path.join(app.getPath('downloads'), 'GalmaDesk')`. Since Electron 43 dialogs default to the Downloads directory (`E/docs/breaking-changes.md` L646).
- Other paths `[executed]`: with `--user-data-dir=X`, `userData === sessionData === X`, `logs === X/logs`; default `userData` for an unnamed app is `~/.config/Electron` (set `productName`/`app.setName` early).

---

## 8. Item 7 — Security checklist as of v45, with concrete settings

The checklist has 20 items (`E/docs/tutorial/security.md` L93-L116): 1 only load secure content · 2 no Node integration for remote content · 3 context isolation · 4 sandbox · 5 `setPermissionRequestHandler` · 6 keep `webSecurity` · 7 CSP · 8 no `allowRunningInsecureContent` · 9 no experimental features · 10 no `enableBlinkFeatures` · 11-12 `<webview>` · 13 limit navigation · 14 limit new windows · 15 careful `shell.openExternal` · 16 current Electron · 17 validate IPC `sender` · 18 avoid `file://`, prefer custom protocols · 19 fuses · 20 do not expose Electron APIs to untrusted content.

### 8.1 Defaults verified in 45.8.2

`[executed]` `webContents.getLastWebPreferences()` of a window created with only a `preload`: `sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false, nodeIntegrationInWorker: false, allowRunningInsecureContent: false, experimentalFeatures: false`. Page globals: `require/process/Buffer/module` all `undefined`.
"By default, Electron will automatically approve all permission requests unless the developer has manually configured a custom handler" (`security.md` §5) → we must install handlers.

### 8.2 Serve the UI from a custom scheme, not `file://`

`[executed]` `X/10-custom-protocol.js` (log `X/out/10-custom-protocol.log`): with
```ts
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]) // before app ready, once
protocol.handle('app', handler)   // after ready; handler returns a Response and adds the CSP *header*
```
the page at `app://galmadesk/blank.html` has `origin 'app://galmadesk'`, `isSecureContext: true`, `navigator.keyboard` and `navigator.clipboard` present, the sandboxed preload bridge works, **`getDisplayMedia()` returns a 1920×1080 `monitor` track**, `RTCPeerConnection` gathers candidates, relative `fetch('./x')` works, inline `<script>` is blocked by the header CSP, `fetch('file:///etc/hostname')` fails.
Handler pitfalls found while running it:
- dot-segments are normalised by the URL parser before the handler runs (`app://galmadesk/%2e%2e/%2e%2e/package.json` arrives as `/package.json`), but encoded slashes are not (`..%2F..%2Fpackage.json` arrives verbatim) → always `path.resolve(ROOT, decoded)` and check `startsWith(ROOT + path.sep)` (got 403 as intended);
- `net.fetch('file://…')` **rejects** (`net::ERR_FILE_NOT_FOUND`) for missing files → catch and return 404, otherwise the handler promise rejects;
- `request.initiatorOrigin` is available and "not controlled by the requesting page" (`E/docs/api/protocol.md` L135-L139);
- compare origins with `u.protocol === 'app:' && u.host === 'galmadesk'` (Node's `URL.origin` is `'null'` for custom schemes — §1.7).

`file://` also works (`isSecureContext: true`, `getDisplayMedia` OK, CSP via `<meta http-equiv>` blocks inline script and `eval` — `[executed]` `X/03`, `X/04`), but then the `GrantFileProtocolExtraPrivileges` fuse must stay on. With `app://` it can be turned off.

Recommended CSP (works with the experiments above):
```
default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;
media-src 'self' blob: mediastream:; connect-src 'self' wss: ws:; font-src 'self';
base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```
(`connect-src` must list the signalling WebSocket origin(s); the user-configurable self-hosted server means either `wss:` broadly as above or proxying the WebSocket through the main process, which is the stricter option. WebRTC peer connections are not governed by `connect-src`.) Drop `'unsafe-inline'` from `style-src` if the React build does not need it.

### 8.3 `webPreferences` and window hardening

```ts
const win = new BrowserWindow({
  webPreferences: {
    preload: path.join(__dirname, 'preload.js'),   // bundled, no require() except 'electron' (v45: no events/timers/url/Buffer)
    sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
    webviewTag: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
    allowRunningInsecureContent: false, experimentalFeatures: false,
    devTools: !app.isPackaged, spellcheck: false
  }
})
Menu.setApplicationMenu(null)                                   // removes Ctrl+R / Ctrl+W / F11 / Ctrl+Shift+I accelerators [executed]
win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))  // [executed]: window.open() returns null, handler called
win.webContents.on('will-navigate', (e) => e.preventDefault())    // [executed]: location.href='https://…' blocked, URL unchanged
win.webContents.on('will-attach-webview', (e) => e.preventDefault())
// also consider 'will-redirect' and 'will-frame-navigate' for the same treatment
```
External links: `shell.openExternal(url)` only from the main process after `new URL(url).protocol === 'https:'` + allow-list.
IPC: validate `event.senderFrame` in every `ipcMain.handle/on` ("Use the origin, not the URL … the frame may be null if it has gone away", `security.md` §17) → `event.senderFrame?.origin === 'app://galmadesk'` (WebFrameMain.origin is correct for custom schemes `[executed]`), and validate payloads with zod. Preload: expose narrow functions, never `ipcRenderer` itself (cannot be sent over `contextBridge` since 29).

### 8.4 Permission handlers — which permissions our own windows need

Observed permission names `[executed]` (`X/03`, `X/04`, `X/05`, `X/08`):

| Web API used | `setPermissionRequestHandler` permission | `setPermissionCheckHandler` permission |
|---|---|---|
| `getDisplayMedia()` / legacy `chromeMediaSource` | `display-capture` (`details.mediaTypes`: `['video']` / `['audio','video']`) | `media` (several, no `mediaType`) |
| `new RTCPeerConnection()` + data channel, ICE gathering | — none | `media` with `mediaType` `audio` and `video` → **decides real-IP vs mDNS host candidates** |
| `navigator.keyboard.lock()` | `keyboardLock` | — |
| `element.requestFullscreen()` | `fullscreen` | `automatic-fullscreen` |
| `element.requestPointerLock()` | `pointerLock` | — |
| `navigator.clipboard.writeText()` | `clipboard-sanitized-write` | — |
| `navigator.clipboard.readText()/read()` | `clipboard-read` | — |
| `navigator.wakeLock.request('screen')` | `screen-wake-lock` | — |
| `Notification.requestPermission()` | `notifications` | — |
| `enumerateDevices()` | — | `media` (audio, video), `speaker-selection` |
| `getUserMedia({audio:true})` | `media` (not reached here: no device → `NotFoundError`) | `media` |

ICE evidence `[executed]` `X/08-ice-gesture.js`:
```
check handler returns false for 'media'  ->  ["37aa66ba-3f27-43dd-a239-069e605efe97.local host udp"]
check handler returns true  for 'media'  ->  ["192.0.2.2 host udp", "192.0.2.2 host tcp"]
no handlers installed (Electron default) ->  ["192.0.2.2 host udp", "192.0.2.2 host tcp"]
```

Recommended handlers (one session, `session.defaultSession` or a dedicated `partition`):
```ts
const isApp = (url?: string) => { try { const u = new URL(url ?? ''); return u.protocol === 'app:' && u.host === 'galmadesk' } catch { return false } }
const HOST_OK   = new Set(['display-capture'])
const VIEWER_OK = new Set(['keyboardLock', 'fullscreen', 'pointerLock'])
ses.setPermissionRequestHandler((wc, permission, cb, details) => {
  const role = roleOf(wc)                               // 'host' | 'viewer' | 'ui'  — from our own window registry, not from the page
  const ok = isApp(details.requestingUrl) && details.isMainFrame &&
             ((role === 'host' && HOST_OK.has(permission)) || (role === 'viewer' && VIEWER_OK.has(permission)))
  cb(ok)
})
ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
  if (!isApp(requestingOrigin)) return false            // requestingOrigin is a string like 'app://galmadesk/' -> parse, do not use URL.origin
  return permission === 'media'                         // needed so ICE host candidates carry real addresses; nothing else
      || permission === 'keyboardLock' || permission === 'fullscreen' || permission === 'automatic-fullscreen'
      || permission === 'pointerLock' || permission === 'display-capture'
})
ses.setDisplayMediaRequestHandler(async (request, callback) => {
  try {
    if (!request.frame || request.frame.origin !== 'app://galmadesk' || !sessionManager.captureAllowedFor(request.frame)) return callback(null)
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
    const src = pickByDisplayId(sources, sessionManager.requestedDisplayId())
    callback(src ? { video: src } : null)
  } catch { callback(null) }                             // macOS: getSources rejects (with a string) until Screen Recording is granted
})
ses.setDevicePermissionHandler(() => false)              // HID / serial / USB device access: never
```
Whether to answer `true` for the `media` *check* is a privacy/connectivity trade-off: `true` exposes LAN IPs in SDP to the peer (needed for reliable LAN/direct paths); with `false` both ends must resolve mDNS (same L2 segment only). Recommendation: `true`, since candidates only travel inside our authenticated signalling. Clipboard permissions are deliberately not granted: clipboard sync runs in the main process (§7.1). `notifications`/`screen-wake-lock` not granted: use main-process `Notification` and `powerSaveBlocker`.

### 8.5 Fuses

`[executed]` `npx electron-fuses read --app node_modules/electron/dist/electron` (`@electron/fuses` 2.1.3) on the stock 45.8.2 Linux binary:
```
Fuse Version: v1
RunAsNode Enabled · EnableCookieEncryption Disabled · EnableNodeOptionsEnvironmentVariable Enabled · EnableNodeCliInspectArguments Enabled ·
EnableEmbeddedAsarIntegrityValidation Disabled · OnlyLoadAppFromAsar Disabled · LoadBrowserProcessSpecificV8Snapshot Disabled ·
GrantFileProtocolExtraPrivileges Enabled · WasmTrapHandlers Enabled
```
Meaning of each: `E/docs/tutorial/fuses.md` L24-L181. Recommended for the **packaged release** (flip in an electron-builder `afterPack` hook with `flipFuses`, *before* signing).
`@electron/fuses` 2.1.3 README L47-L58 `[read-docs]`: "For `arm64` macOS builds of your app, you will need to pass `resetAdHocDarwinSignature: true` to the `flipFuses` method if you are not immediately codesigning your app after flipping the fuses. Otherwise, the app will refuse to launch". `strictlyRequireAllFuses: true` makes the call fail if a fuse of the binary is not explicitly set (typings `X/node_modules/@electron/fuses/dist/config.d.ts` L20-L34) — use it so a new fuse in a future Electron is never left at its default by accident.
```ts
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses'
await flipFuses(pathToElectronBinaryOrApp, {
  version: FuseVersion.V1, strictlyRequireAllFuses: true,
  resetAdHocDarwinSignature: platform === 'darwin' && arch === 'arm64',
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableCookieEncryption]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: platform !== 'linux',
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  [FuseV1Options.WasmTrapHandlers]: true
})
```
(the snippet is assembled from the typings and docs; it was not run against a packaged build here)

| fuse | value | why / caveat |
|---|---|---|
| `RunAsNode` | **false** | blocks `ELECTRON_RUN_AS_NODE` abuse. Caveat: "`child_process.fork` throws" → use `utilityProcess` for helpers (e.g. a native input helper process). |
| `EnableNodeOptionsEnvironmentVariable` | **false** | ignores `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS`. |
| `EnableNodeCliInspectArguments` | **false** | ignores `--inspect*` and SIGUSR1. Caveat `[inferred]` **M**: Playwright's `_electron.launch` attaches through these flags → run E2E against a build with this fuse still enabled (dev/unpacked), and a smoke test on the fused build by other means. |
| `EnableEmbeddedAsarIntegrityValidation` | **true** (macOS + Windows only) | ASAR integrity is supported on macOS since Electron 16 and on Windows since Electron 30, not on Linux (`E/docs/tutorial/asar-integrity.md` L12-L15); mismatch → "the app will forcefully terminate". electron-builder must generate the header hash (check its support in 26.18 — open question). |
| `OnlyLoadAppFromAsar` | **true** | otherwise integrity "can be bypassed via the Electron app code search path". Requires packaging as `app.asar` (native `.node` files go to `app.asar.unpacked`). |
| `GrantFileProtocolExtraPrivileges` | **false** | only if the UI is served from `app://` (§8.2). |
| `EnableCookieEncryption` | false (leave off) | we should not store secrets in cookies at all; enabling is a one-way switch and needs a signed app on macOS. |
| `LoadBrowserProcessSpecificV8Snapshot` | false (default) | |
| `WasmTrapHandlers` | true (default) | |

### 8.6 Other observations

- Electron/Chromium made background connection attempts to `redirector.gvt1.com` and `www.google.com` during plain test runs (seen as proxy rejections in the logs). Not investigated; worth a look for a privacy-sensitive product (candidates: component updater, connectivity/variations) — open question.
- `window.open()` children of unsandboxed windows changed in 45 (they get their own sandboxed process) — irrelevant if every window is sandboxed and `setWindowOpenHandler` denies.
- `<webview>` is off by default (`webviewTag: false` `[executed]`); never enable.

---

## 9. Experiments index (all on Linux/X11)

Run pattern: start `Xvfb :17x -screen 0 1920x1080x24 -nolisten tcp` (and `openbox` on `:171` for WM-dependent tests), then
`X/run.sh <display> <script.js> [electron args]` = `DISPLAY=:<n> env -u NODE_OPTIONS timeout 90 ./node_modules/.bin/electron --no-sandbox --user-data-dir=<fresh> <args> <script>`.
Displays used: 170, 171, 172 (all stopped, by PID, at the end). `X/package.json` depends on `electron@45.8.2`, `@electron/fuses@2.1.3`, `@electron/asar`.

| script | log(s) in `X/out/` | what it proves |
|---|---|---|
| `01-screen.js` | `01-screen-sf1.log`, `01-screen-sf2.log`, `01-screen-1366-sf1.25.log`, `01-screen-1366-sf1.5.log` | Display fields, DIP semantics, helper availability, fractional-scale loss |
| `02-capturer.js` | `02-capturer.log` (no WM), `02-capturer-openbox.log` | source ids, `display_id` mapping, ordering, thumbnail cost, 3 s timeout |
| `03-displaymedia.js` | `03-displaymedia.log` | getDisplayMedia handler semantics, permission names, legacy path, loopback audio, error names |
| `04-permissions-clipboard-files.js` (+ `pages/preload-sandboxed.js`, `pages/blank.html`) | `04-permissions-clipboard-files.log` | default webPreferences, sandboxed preload env, permission names, window.open/will-navigate, meta CSP, `webUtils.getPathForFile`, paths, main clipboard API + timings |
| `05-keyboardlock.js`, `05b-keyboardlock-variants.js` | `05-keyboardlock.log`, `05b-keyboardlock-variants.log` | Keyboard Lock matrix, default-menu accelerators, Esc hold time |
| `06-windows-shortcuts-power.js`, `06b-window-states.js` | `06-windows-shortcuts-power.log`, `06b-window-states.log` | always-on-top/`focusable:false`/workspaces on X11, content protection no-op + indicator visible in capture, globalShortcut (incl. during keyboard lock), powerSaveBlocker, powerMonitor, tray, login items |
| `07-single-instance.js` + `07-run.sh` | `07-single-instance.log` | single-instance lock scoping per userData |
| `08-ice-gesture.js` | `08-ice-gesture.log` | no-gesture getDisplayMedia, ICE candidates vs `media` check, unfocused `navigator.clipboard` |
| `09-clipboard-poll.js` | `09-clipboard-poll.log` | polling cost when another process owns the clipboard |
| `10-custom-protocol.js` | `10-custom-protocol.log` | `app://` + header CSP + all needed web APIs; `URL.origin === 'null'` pitfall; traversal guard |

Not tested here (need real machines): anything Windows/macOS, multi-monitor, real mixed DPI, Wayland, real tray, real power-save effect, system audio, drag-and-drop gestures.

---

## 10. Open questions (things I could not establish)

1. Since which Electron version `navigator.keyboard.lock()` is honoured (the v45 docs list the `keyboardLock` permission without a version note; not bisected). Irrelevant if we pin 45.x.
2. Windows: is the Electron 45 process Per-Monitor **V2** or V1 aware (manifest says `true/pm`; no call to `EnableHighDPISupport` found in Electron's own sources)? Either way Win32 coordinates are physical.
3. Windows: exact coordinate convention of the chosen native input library (pixels in virtual-desktop space vs raw 0..65535) — must be matched with §2.4 by the input spike on a two-monitor mixed-DPI machine, including a monitor placed left of the primary (negative coordinates).
4. Windows: does `display_id` come back non-empty on all current Windows 10/11 machines (it requires the DXGI capturer path; WGC screen capture may be selected by `IsWgcEnabledForScreenCapture()` — `C/content/browser/media/capture/desktop_capture_device.cc` L1445-L1456 — and I could not read the WebRTC side)?
5. Windows default of the "software SAS" policy and SmartScreen specifics (no primary source reachable).
6. macOS 15/26: frequency and wording of the recurring screen-capture consent for apps that capture programmatically; whether `com.apple.developer.persistent-content-capture` removes it; whether Apple grants it to a new open-source remote-desktop app.
7. macOS: whether Screen Recording needs any Info.plist purpose string on current macOS (none documented by Electron); whether an app restart is always required after granting; behaviour of pasteboard-privacy alerts with clipboard polling on macOS ≥15.4.
8. macOS: the `x-apple.systempreferences:` anchors on macOS 13–26 (undocumented by Apple).
9. Wayland: portal restore tokens / persistence in Chromium 156's WebRTC (source host blocked); Keyboard Lock behaviour; clipboard access while unfocused; any injection path (RemoteDesktop portal) — recommend scoping Wayland out of v1 control features.
10. `cursor: 'never'` / cursor-less capture so the viewer can draw the cursor locally (not tested; capture spike).
11. electron-builder 26.18's handling of ASAR-integrity header hashes on Windows/macOS and the right hook to flip fuses before signing.
12. Why Electron contacts `redirector.gvt1.com` / `www.google.com` at startup and how to switch it off.
