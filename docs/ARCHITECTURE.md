# GalmaDesk architecture

This document is normative. Together with [PROTOCOL.md](./PROTOCOL.md) and the contract files
(section 3) it is everything a module needs in order to be written without talking to the authors of
the other modules. Where this text and a contract file disagree, the contract file is right and this
text gets fixed in the same change.

Section numbers are referenced from code comments: do not renumber.

## 1. What is built

GalmaDesk is a consent-based remote desktop: the **host** shares its screen and, if it allows,
accepts pointer and keyboard input, clipboard text and files from the **viewer**. Every install is
both. One repository, one npm package, three deliverables:

| Deliverable | Where |
|---|---|
| Desktop app (Electron 45; Linux, Windows, macOS) | `src/main`, `src/preload`, `src/renderer` |
| Signaling server (Node.js, one bundled file, Docker image, also embedded in the app for LAN mode) | `src/server` |
| Contracts and shared logic | `src/shared`, `src/core` |

Principles that constrain every module:

1. **Consent and visibility.** A session starts only after a person at the host accepts it, or after
   the viewer proves knowledge of the unattended-access password the host owner configured. While
   a session is active the host shows an always-on-top indicator and a tray state that the remote
   side cannot dismiss. There is no hidden mode, no auto-accept hook and no test bypass.
2. **The server is untrusted.** All handshake state and every cryptographic check live in the main
   process of the two apps.
3. **Renderers are untrusted by main.** They are sandboxed, have no Node.js, and reach main only
   through the typed bridge; main validates the sender, its role and every argument.
4. **Remote input never operates GalmaDesk itself** (7.1).
5. No telemetry, no update check, no third-party network service by default.

## 2. Processes

```
┌──────────────────────────────── main process ────────────────────────────────┐
│ M2 core      env · log · config · identity · peers · appearance · notifier   │
│              ipc · windows · tray · localServer (embedded signaling server)  │
│ M4 platform  capability · displays · input · clipboard · files · power       │
│ M3 session   signaling client · session manager (handshake, crypto checks)   │
└─────▲────────────▲──────────────▲──────────────────▲─────────────────▲───────┘
      │ typed IPC (window.galma: invoke / send / on)  │                 │
┌─────┴─────┐ ┌────┴─────┐ ┌──────┴──────┐ ┌──────────┴───────┐ ┌───────┴────────┐
│ main      │ │ accept   │ │ indicator   │ │ viewer           │ │ host engine    │
│ home +    │ │ dialog   │ │ (per host   │ │ (per outgoing    │ │ (hidden, per   │
│ settings  │ │          │ │ session)    │ │ session)         │ │ host session)  │
└───────────┘ └──────────┘ └─────────────┘ └────────┬─────────┘ └───────┬────────┘
                                                    └── WebRTC (DTLS) ──┘
                                              video · control · input · f:<id>
```

- The **main process** owns the identity key, configuration, the signaling socket, the whole
  handshake, permissions, input injection, the clipboard, file I/O, windows and the tray.
- The **viewer window** and the **host engine** each own one `RTCPeerConnection` and its data
  channels. They move media and bytes; they decide nothing about security (main verifies every
  session description and the certificate in use before anything is shown or injected).
- The signaling server only relays the handshake (PROTOCOL.md 1 and 2).

## 3. Contracts

These files are the seams. They are **frozen** during the parallel build: a module that needs a
change does not edit them; it codes against a local, clearly marked adapter and reports the exact
change it needs (file, symbol, proposed shape).

| File | Holds |
|---|---|
| `src/shared/constants.ts` | Every number: sizes, limits, timeouts, ports, quality profiles, window sizes, file names |
| `src/shared/protocol.ts` | zod schemas and types of all wire messages (signaling, handshake, control, input, file ack), device-id / server-name / clipboard / transfer-id helpers |
| `src/shared/config.ts` | `AppConfigSchema`, `PublicConfig`, `ConfigPatchSchema`, `defaultConfig`, `loadConfig`, `applyPatch`, `withUnattended`, `effectiveServerUrl`, `resolveLanguage`, `clampPermissions` |
| `src/shared/emitter.ts` | `createEmitter`, the event idiom of every service |
| `src/shared/ipc.ts` | `IpcInvokeMap`, `IpcSendMap`, `IpcEventMap`, `IPC_ROLES`, `IPC_EVENT_ROLES`, `IPC_CHANNEL_KIND`, every type that crosses the bridge, `GalmaBridge` |
| `src/shared/ipc-schemas.ts` | zod argument schemas of every renderer → main channel (`IPC_INVOKE_SCHEMAS`, `IPC_SEND_SCHEMAS`) |
| `src/main/ipc/typed.ts` | `createTypedIpc`: sender + role + schema enforcement, event queue (5.3) |
| `src/main/ipc/testing.ts` | `createFakeIpc`: the same checks without Electron, for unit tests |
| `src/main/services/types.ts` | Interfaces of every main service, `MainContext`, module entry points |
| `src/renderer/rtc/types.ts` | `ViewerConnection` and friends: the seam between the WebRTC layer and the viewer UI |
| `src/preload/index.ts` | The bridge implementation (one bundled CommonJS file, imports only `electron`) |
| `src/renderer/shared/bridge.d.ts` | `window.galma: GalmaBridge` |
| `docs/PROTOCOL.md`, `docs/ARCHITECTURE.md` | This specification |

Already existing, tested logic that modules reuse instead of rewriting: `src/core/*`
(`encoding`, `identity`, `handshake`, `sdp-fingerprint`, `srp`, `password-auth`, `secret-store`,
`atomic-file`), `src/shared/geometry.ts` (viewer ↔ host coordinate math), `src/shared/keymap`
(DOM `code` → native key per OS), `src/shared/i18n` (`t`, `createT`, `MessageKey`).

`src/shared` is compiled for Node, for the preload and for the browser: no `node:` imports and no
DOM globals at module level. `src/core` is Node-only (main process and server).

## 4. Windows

One renderer entry per role. All windows: `useContentSize: true`, `backgroundColor` = canvas colour
of the current theme, `webPreferences: { preload, sandbox: true, contextIsolation: true,
nodeIntegration: false, webSecurity: true, spellcheck: false }`. Content sizes are `WINDOW_SIZES`.

| Role | Entry | Size | Options | Opened | Closed |
|---|---|---|---|---|---|
| `main` | `index.html` | 960×640, min 880×600 | native frame, resizable | at start (not with `--hidden`), tray, second instance | by the user: hidden to the tray or app quit (6.5) |
| `accept` | `accept.html` | 440×540 | frameless, not resizable / minimizable / maximizable, `alwaysOnTop` level `screen-saver`, centred on the primary display | host session enters `awaiting-decision` with a dialog | by main in every `AcceptState` except `pending` (`cancelled`: after 2.5 s) |
| `indicator` | `indicator.html` | 340×150; collapsed 340×44; chat 340×420 | frameless, not resizable, `alwaysOnTop`, `skipTaskbar`, `focusable: false` except in the `chat` layout, close requests ignored while the session lives; bottom-right corner of the primary work area (16 px margin), growing upwards | host session enters `negotiating` | teardown (6.4) |
| `viewer` | `session.html` | 1280×800, min 640×400 | native frame, resizable, title = peer label | `connect:start` succeeded | only at the user's request: the window's close button, or `viewer:end` in phase `ended` |
| `host` | `host.html` | — | `show: false`, `webPreferences.backgroundThrottling: false` | host session enters `negotiating` | teardown (6.4) |

At most one window exists per (role, session). A window learns its role from `app:getInfo` and
everything else from its `<role>:getInit`. A delayed close that is pending for a (role, session)
pair is cancelled when the window is opened again for the same pair.

**The indicator cannot be put away.** While a host session is `negotiating`, `connected` or
`reconnecting`, the window manager re-asserts the indicator on its `hide`, `minimize` and `move`
events and every `INDICATOR_REASSERT_MS` (2 s): `showInactive()`, bounds inside a display work
area, `setAlwaysOnTop(true)`. If the indicator window goes away during a live session (a crashed or
killed renderer included) it is reopened once; if it disappears again or cannot be shown, the
session ends with `internal-error`. Nobody is watched without the indicator on screen.

**Loading.** Production pages are `app://galmadesk/<entry>` served by `src/main/app-protocol.ts`
with the Content-Security-Policy as a response header (`default-src 'none'; script-src 'self';
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: mediastream:;
connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`).
Only `electron-vite dev` loads from the dev server URL. No inline scripts, no remote content, no
`<meta>` CSP.

**Hardening (M2, `src/main/security/`).** `window.open` and every navigation are denied;
`Menu.setApplicationMenu(null)`; no spell-checker dictionaries; permission *request* handler grants
only `display-capture` to `host` windows and `fullscreen`, `keyboardLock`, `pointerLock`,
`clipboard-sanitized-write` to `viewer` windows; permission *check* handler returns true for `media`
from the app origin (otherwise ICE host candidates become mDNS names) and false otherwise; on
Linux the app forces X11 (`ozone-platform=x11`).

**Screen capture handler (M2 glue).** `session.setDisplayMediaRequestHandler` answers only when the
requesting frame belongs to a `host` window (`ctx.windows.infoOf`) whose session
`ctx.sessions.mayCapture(sessionId)`; it returns `{ video: await ctx.displays.captureSource(sessionId) }`
and denies in every other case. Never a window source, never the system picker, never audio.

## 5. IPC

### 5.1 Rules

- Three maps in `src/shared/ipc.ts` define everything: `IpcInvokeMap` (request/response),
  `IpcSendMap` (renderer → main, fire and forget), `IpcEventMap` (main → renderer). A channel has
  zero arguments or exactly one.
- Renderers use only `window.galma` (`invoke`, `send`, `on`, `getPathForFile`). UI components reach
  it through `src/renderer/shared/bridge/context.tsx` so tests can inject a fake.
- Main registers handlers only through `ctx.ipc` (`TypedIpc`): `handle(channel, (caller, arg) => …)`
  and `on(channel, (caller, arg) => …)`. Before a handler runs, the layer has checked that the sender
  is the main frame of a known window on the app origin, that the window's role is in
  `IPC_ROLES[channel]`, and that the arguments parse with the channel's schema (the handler receives
  the parsed value). A refused `invoke` rejects with `ipc: <channel> not allowed` or
  `ipc: <channel> invalid arguments`; a refused `send` is dropped and logged.
- `caller` is `{ role, sessionId, webContentsId }`. Handlers of `viewer`, `host`, `accept` and
  `indicator` channels take the session from **`caller.sessionId`**. Where an argument also carries a
  `sessionId` (`sessions:end`, `sessions:setPermissions`, `chat:send`, `accept:respond`), a caller
  that has its own session may only name that one; the `main` window may name any.
- Expected failures are values (`{ ok: false, error }`), never rejections. A rejected `invoke` means
  a bug or a refused call.
- Main sends events with `ctx.windows.send(target, channel, arg)` / `ctx.windows.broadcast(channel, arg)`
  (which use `ctx.ipc.sendTo`); sending an event to a role outside `IPC_EVENT_ROLES[channel]` throws.
- Exactly one module registers each channel (5.2). `ctx.ipc.missing()` must be empty before the app
  shows a window.
- No free-form URL, file-system path chosen by main, or clipboard content crosses the bridge towards
  a renderer except where the table says so.

### 5.2 Channels

Kind: I = invoke, S = send. Owner = the module whose file registers the handler
(`src/main/ipc/core.ts` M2, `session.ts` M3, `platform.ts` M4). Argument and result types are in
`IpcInvokeMap` / `IpcSendMap`.

| Channel | Kind | Callers | Owner | Purpose |
|---|---|---|---|---|
| `app:getInfo` | I | all | M2 | `AppInfo`: role, version, platform, appearance, e2e flag |
| `main:getInit` | I | main | M2 | `MainInit` snapshot |
| `config:update` | I | main | M2 | Validate, persist, apply a `ConfigPatch` |
| `device:setIncomingPaused` | I | main | M2 → `ctx.sessions.setIncomingPaused` | Runtime-only pause of incoming connections |
| `peers:update` / `peers:remove` / `peers:forgetKey` | I | main | M2 | Alias, favourite; remove from lists; forget a pinned key |
| `system:copyText` | I | main | M2 | Write text to the clipboard |
| `system:readDeviceIdFromClipboard` | I | main | M2 | Returns a device id only if the clipboard holds exactly one |
| `system:open` | I | main | M2 | Open a bundled document or a known folder (6.7) |
| `indicator:setLayout` | I | indicator | M2 | Resize the indicator, focusable only for `chat` |
| `security:setUnattendedPassword` | I | main | M3 | `createVerifier` → `ctx.config.setUnattended`; resets the attempt limiter |
| `server:test` / `server:reconnect` | I | main | M3 | Probe a URL / retry now |
| `connect:start` | I | main | M3 | Start an outgoing session (6.3) |
| `sessions:end` | I | main, indicator | M3 | End a session |
| `sessions:setPermissions` | I | indicator | M3 | Live permission change of a host session |
| `chat:send` | I | indicator | M3 | Host user writes to the viewer |
| `indicator:getInit` | I | indicator | M3 | `IndicatorInit` |
| `accept:getInit` / `accept:respond` | I | accept | M3 | The incoming request / the local decision |
| `viewer:getInit` | I | viewer | M3 | `ViewerInit` |
| `viewer:submitPassword` | I | viewer | M3 | Run the password exchange |
| `viewer:end` | I | viewer | M3 | Cancel, hang up, or close the window when already ended |
| `viewer:retry` | I | viewer | M3 | New attempt in the same window |
| `host:getInit` | I | host | M3 | `HostInit` |
| `rtc:begin` | I | viewer, host | M3 | ICE configuration; releases queued remote descriptions (5.3) |
| `rtc:sendDescription` | I | viewer, host | M3 | Sign (and MAC) a local description and relay it |
| `rtc:verify` | I | viewer, host | M3 | Compare the certificate in use with the pinned fingerprint |
| `rtc:candidate` | S | viewer, host | M3 | Local ICE candidate to relay |
| `rtc:status` | S | viewer, host | M3 | `reconnecting`, `recovered`, `peer-bye`, `failed` |
| `viewer:permissions` | S | viewer | M3 | Permissions announced by the host |
| `host:chat` | S | host | M3 | Chat line received from the viewer |
| `system:openOsPermission` | I | main | M4 | macOS: open the System Settings pane |
| `host:selectDisplay` | I | host | M4 | The viewer asked for another display |
| `files:pick` / `files:showInFolder` | I | viewer | M4 | Native open dialog / reveal a completed download |
| `files:list` | I | host | M4 | Serve `fs-list` |
| `files:openRead` / `files:read` / `files:closeRead` | I | viewer, host | M4 | Sender side of a transfer |
| `files:openWrite` / `files:write` / `files:closeWrite` | I | viewer, host | M4 | Receiver side of a transfer |
| `files:abort` | S | viewer, host | M4 | Drop a handle (deletes the `.part` file) |
| `files:grant` | S | viewer (preload only) | M4 | Path of a file the user dropped: main adds it to the session's readable set (page script cannot send it) |
| `session:clipboard` | S | viewer, host | M4 | Clipboard text received from the peer |
| `host:input` | S | host | M4 | Batch of input messages |
| `host:action` | S | host | M4 | `ctrl-alt-del`, `lock` |

Events (main → renderer) and who emits them:

| Event | Receivers | Emitter | When |
|---|---|---|---|
| `app:appearance` | all | M2 | Language or theme changed |
| `main:navigate` | main | M2 | Tray or notification asks for a route |
| `config:changed` | main | M2 | After every config change (always the complete `PublicConfig`) |
| `device:status` | main | M2 | Any field of `DeviceStatus` changed (identity, signaling status, paused, unattended, capability) |
| `localServer:status` | main | M2 | Embedded server state changed |
| `peers:changed` | main | M2 | Peer list or presence changed; complete list, at most one per 100 ms |
| `sessions:changed` | main, indicator | M3 | Complete list of live sessions |
| `chat:message` | indicator | M3 | A chat line was added to the host-side conversation |
| `accept:state` | accept | M3 | `AcceptState` changed |
| `viewer:state` | viewer | M3 | `ViewerState` changed (always the complete state) |
| `rtc:description` / `rtc:candidate` | viewer, host | M3 | Verified remote description / remote candidate |
| `session:command` `end`, `permissions`, `chat` | viewer, host | M3 | Orders to the window that owns the connection |
| `session:command` `clipboard`, `displays` | viewer, host | M4 | Local clipboard changed / display set changed |

M2 composes `DeviceStatus`, `MainInit` and the `PeerEntry` list from services of all three modules
through `MainContext` (`ctx.signaling.status`, `ctx.sessions.incomingPaused`, `ctx.capability.get()`,
`ctx.signaling.presenceOf(id)`), subscribing to their events in `core.start()`.

### 5.3 Window start protocol

1. The renderer subscribes with `galma.on(…)` to every event it handles, **then** calls
   `galma.invoke('<role>:getInit')` and renders from the snapshot.
2. Main (the typed layer) queues events addressed to a window until that window's `getInit` has been
   answered (at most 500; older ones are dropped with a warning). When `getInit` arrives the queue is
   discarded — the snapshot supersedes it — and events sent after the snapshot was taken are delivered
   after the reply, in order. The preload additionally holds events while a `getInit` call is pending.
3. Therefore a `getInit` handler **must be synchronous** and must return a complete snapshot; an
   event is always a complete replacement or an increment relative to the snapshot.
4. A renderer may call `getInit` again (dev reload); the same rules apply.
5. `rtc:description` and `rtc:candidate` have a second gate owned by M3: they are held per session
   until the window that owns the connection has called `rtc:begin` for the current attempt, because
   the connection object is created later than the window (the viewer creates it when `viewer:state`
   reaches `negotiating`; the host engine right after `host:getInit`). Candidates that arrive before
   the description they belong to are held by the renderer.

## 6. Main process

### 6.1 Composition root

`src/main/index.ts` (M2) is the only place that creates services. Order:

```
before app ready   read RuntimeEnv (src/main/env.ts); fatal handlers; GALMADESK_USER_DATA;
                   single-instance lock; command-line switches; register the app:// scheme
app ready          core     = await createCoreServices()          // M2  src/main/services/core-services.ts
                   ctx      = { ...core.services }                 // one mutable object typed MainContext
                   platform = createPlatformServices(ctx)          // M4  src/main/services/platform-services.ts
                   Object.assign(ctx, platform.services)
                   session  = createSessionServices(ctx)           // M3  src/main/services/session-services.ts
                   Object.assign(ctx, session.services)
                   registerCoreIpc(ctx)                            // M2  src/main/ipc/core.ts
                   registerPlatformIpc(ctx)                        // M4  src/main/ipc/platform.ts
                   registerSessionIpc(ctx)                         // M3  src/main/ipc/session.ts
                   assert ctx.ipc.missing() is empty
                   install hardening and the screen capture handler (section 4)
                   core.start(); platform.start(); session.start()
                   show the main window unless env.startHidden
```

Rules that make the three modules independent:

- A factory may read `ctx` properties of **earlier** modules only, and must not call services of
  another module while it runs. Cross-module calls happen inside methods, event handlers and
  `start()`; by then `ctx` is complete.
- `start()` is where a module subscribes to the events of the others, in the order M2, M4, M3.
  `session.start()` calls `ctx.sessions.start()` and then `ctx.signaling.start()`.
  `core.start()` creates the tray and starts the embedded server if the config enables it.
- Each module is unit-tested with a `MainContext` whose other-module services are fakes written in
  the test (plain objects implementing the interfaces; `createEmitter` for events; `createFakeIpc`
  for `ctx.ipc`).
- `createTypedIpc` is constructed by M2 with `resolveWindow: (id) => windows.infoOf(id)`.

### 6.2 Services

Interfaces are in `src/main/services/types.ts`; the comments there are part of the contract.

| `ctx.` | Interface | Owner | Notes |
|---|---|---|---|
| `env` | `RuntimeEnv` | M2 | Read once (9.1) |
| `log` | `Logger` | M2 | JSON lines in `<userData>/logs/`, also stderr when not packaged or under E2E; never secrets, message contents, clipboard or chat text, file names, key material |
| `config` | `ConfigStore` | M2 | `loadConfig` at start; atomic writes; `changed` event |
| `identity` | `IdentityService` | M2 | `identity.json` sealed with `SecretStore`; **never regenerated** when unreadable |
| `peers` | `PeerStore` | M2 | Recents, favourites, aliases, pins (both directions), remembered permissions, sealed passwords, own id per server |
| `appearance` | `AppearanceService` | M2 | `resolveLanguage`, `nativeTheme.themeSource` |
| `notifier` | `Notifier` | M2 | OS notifications; callers: 6.5 |
| `ipc` | `TypedIpc` | contract | |
| `windows` | `WindowManager` | M2 | Section 4 |
| `localServer` | `LocalServerService` | M2 | Wraps `startServer` of `src/server/embed.ts` (10, M1) |
| `capability` | `HostCapabilityService` | M4 | Wayland detection, macOS screen-recording and accessibility status, injector availability |
| `displays` | `DisplayService` | M4 | Enumeration, per-session selection, capturer source |
| `input` | `InputService` | M4 | Validation, guards, mapping, injection, held-key table |
| `clipboard` | `ClipboardService` | M4 | Polling, echo suppression |
| `files` | `FileService` | M4 | All file I/O of transfers and the remote browser |
| `power` | `PowerService` | M4 | Blocks display sleep while a session is connected |
| `signaling` | `SignalingClient` | M3 | PROTOCOL.md 1.8; presence subscription derived from `ctx.peers.list(serverName)` (favourites first, then most recent, at most 500) |
| `sessions` | `SessionManager` | M3 | Both handshake roles, all timers, pins, attempt limiter, chat routing |

The signaling client connects to `ctx.config.server()` (environment override → config → embedded
server at `ws://127.0.0.1:<port>/ws` → build default → none; `effectiveServerUrl`) and follows config changes. When the source
is the embedded server it waits for `ctx.localServer` to report `running`.

Peer records, pins and saved passwords are scoped by **server name**; the same nine digits on
another server are another device.

### 6.3 Sessions in main (M3)

`sessionId` is a local identifier matching `SessionIdSchema`. On the host it is the base64url wire
`sid`. On the viewer it is created by `connect:start`, belongs to one viewer window for its whole
life and survives `viewer:retry`; every attempt uses a fresh wire `sid`.

**Outgoing (viewer).** `connect:start { id, viewOnly }`:

1. Checks, in order: `parseDeviceId` fails → `id-invalid`; own id → `id-self`; no server configured
   → `no-server`; not online → `server-offline`; `MAX_VIEWER_SESSIONS` (8) live → `too-many-sessions`.
   A live viewer session to the same id is focused and returned instead of starting another.
2. `want` is `password` when a password is saved for this device on this server, else `interactive`.
3. Send `connect-request` and wait at most `CONNECT_PREFLIGHT_MS` (1.5 s) for the first answer:
   `reject{reason}` → `{ ok: false, error: reason }`; `relay-error{offline}` → `peer-offline`;
   `relay-error{rate-limited}` → `rate-limited`; any other relay error → `internal`. Otherwise
   (a `connect-ack`, or nothing yet) → `ctx.windows.openViewer(sessionId, label)` and
   `{ ok: true, sessionId }`.

From then on the viewer window is driven by `viewer:state` (complete `ViewerState`, PROTOCOL.md 2.9):

| Trigger | Effect |
|---|---|
| `connect-ack` verified | `trust = ctx.peers.checkPin(…)`; on `key-changed`: send `end{cancelled}`, state `ended` with outcome `identity-changed`. `want` = `password` but not offered: `end{cancelled}`, outcome `failed/unattended-disabled`. Else `connect-open` |
| `connect-auth` verified | `awaiting-auth` with `sas`, `offers`, `hostDialog`, `expiresAt`. A saved password is submitted automatically once (`PasswordPrompt.usedSaved`), only when the host key is the pinned one |
| `viewer:submitPassword` | Ignored unless `awaiting-auth` with the password offered and no delay pending. `authorizing`; SRP exchange (`clientProof` runs asynchronously; its result is dropped if the attempt changed meanwhile); `auth-failed` → back to `awaiting-auth` with prompt `wrong` or `locked` (`retryAt`); a saved password that failed is deleted |
| `accept` | Checked against what this attempt did (PROTOCOL.md 2.4, "What the viewer accepts"): `interactive` only if the host announced its dialog and, for a key that is not pinned, no `auth-start` was sent; `password` only with a verified `M2`. Otherwise `end{security-error}`. Then `negotiating` with `mode`, `granted`; the window creates its connection (8) |
| `rtc:verify` ok | `connected`; `ctx.peers.setPin` (first contact) and `touch('outgoing')`; a password to remember is saved now, and only if the session was authorised by the password |
| `rtc:status` | `reconnecting` (deadline 30 s) / back to `connected` / `peer-bye` → `ended` by remote / `failed` → `ended` by local, `end{reason}` sent |
| `viewer:permissions` | `granted` updated |
| `reject`, `end`, timeouts, relay errors, signaling loss before `connected` | `ended` with the matching `SessionOutcome` (`LocalFailure` in `src/shared/ipc.ts`) |
| `viewer:end`, window closed | Not ended: end with `cancelled` (before `connected`) or `hangup`. Ended: close the window |
| `viewer:retry { want, trustNewKey }` | Only in `ended`. Same checks as `connect:start`. `trustNewKey` (only after `identity-changed`): `ctx.peers.setPin` with the key presented in that attempt, which also drops the saved password. `attempt + 1`, new `sid`, state `requesting` |

**Incoming (host).** A `connect-request` passes the admission checks of PROTOCOL.md 2.3 (the device
"cannot host" when `ctx.capability.get().hosting !== 'ok'` or `screenCapture === 'denied'`),
including the replay memory for `sid`s and the rules for pending handshakes: a handshake that nobody
authorised and that has no dialog holds no slot, is not in `ctx.sessions.list()` and causes no
`sessions:changed`; when a session becomes authorised every other pending handshake is rejected with
`busy` and a dialog open for another viewer is closed. Then:

| Trigger | Effect |
|---|---|
| `connect-open` verified | `connect-auth` sent; phase `awaiting-decision`; with a dialog: `ctx.windows.openAccept(sessionId)`. Without one (password only): nothing is shown, the request waits `PASSWORD_ONLY_TIMEOUT_SEC` for the proof, then `reject{timeout}` without a notification |
| `accept:getInit` | `IncomingRequest`: signed viewer id, `trust`, `sas`, pre-selected permissions (remembered ones, else `security.defaultPermissions`; all off for `key-changed`; `control` off when `!ctx.capability.controlAvailable()`), `armedAt` = now + `ACCEPT_ARM_DELAY_MS`, refreshed every time the dialog is (re)shown |
| `accept:respond { accept: true }` | Before `armedAt` → `too-early`; session no longer pending → `gone`. Else `accept{interactive, permissions}`, phase `negotiating`; `remember` stores the permissions for known devices |
| `accept:respond { accept: false }`, accept window closed | `reject{declined}`; cool-down of 60 s for that key |
| decision timeout | `reject{timeout}`; `AcceptState` `expired`; notification `request-missed` |
| `end{cancelled}` from the viewer | `AcceptState` `cancelled` (window lingers 2.5 s); notification `request-missed` |
| `auth-start` | Ignored once authorised. `AttemptLimiter.check(viewerPub)`: the per-key delay always applies; `global-throttle` is waived for a key pinned for that viewer id. Refused → `auth-failed{0, retryAfterSec}`; else `serverChallenge` bound to the transcript hash → `auth-challenge` |
| `auth-proof` | `serverVerify`. Wrong: `recordFailure`, `auth-failed{attemptsLeft, retryAfterSec}`, the request keeps waiting. Right: `recordSuccess`; slot taken meanwhile → `reject{busy}`; else `accept{password, security.unattendedPermissions, M2}`; `AcceptState` `authorized` if a dialog was open; phase `negotiating` |
| `security.unattended` changes | The limiter is reset |
| phase `negotiating` | `ctx.windows.openHost(sessionId)` and `ctx.windows.openIndicator(sessionId)`; the engine calls `host:getInit`, `rtc:begin`, captures, offers |
| `rtc:verify` ok | `connected`; `ctx.peers.setPin` (first contact, or replacement after an accepted key change) and `touch('incoming')`; event `connected`; notification `session-started` or `unattended-login` |
| `sessions:setPermissions` | 7.5 |
| `rtc:status`, `end`, `sessions:end`, host window gone, signaling loss before `connected` | as on the viewer side; teardown 6.4 |

Both roles: `rtc:sendDescription` seals the description (`sealSdp`: `seq`, signature, MAC in password
sessions) and relays it; an incoming `sdp` is opened (`openSdp`), pinned, and forwarded as
`rtc:description` with the exact string. `rtc:verify { fingerprint }` compares the canonical form of
the reported certificate fingerprint with the pinned one; a mismatch ends the session with
`security-error`. `rtc:begin` returns `{ iceServers: [...await ctx.signaling.iceServers(), ...config.network.iceServers], relayOnly }`.

### 6.4 Teardown

A session ends through `ctx.sessions.end(id, reason)` or because the peer, a timer or a check ended
it. `SessionManager` then does, exactly once and in this order:

1. Mark the session ended; stop its timers; drop its queued descriptions.
2. Emit `ended(session, outcome)` synchronously. Listeners clean up **in the same tick**: M4 releases
   every held key and button, stops clipboard sync for the session, drops file handles and deletes
   their `.part` files, forgets the display selection, updates the sleep blocker; M2 updates the tray.
3. Send `session:command{end, reason}` to the window that owns the connection (it sends `bye` and
   closes the peer connection) and, unless the peer ended the session, `end{reason}` through signaling.
4. After `END_FLUSH_MS` (500 ms): close the host engine, the indicator and the accept window of the
   session. A viewer window is **not** closed: it receives `viewer:state` with phase `ended` and stays
   until the user closes it or retries.
5. Emit `changed` with the new list (also broadcast as `sessions:changed`).

`ended` is emitted before anything asynchronous so that no input can be injected after a session is
declared over. `ctx.sessions.endAll('quit')` does the same for every session and resolves after step 4.

### 6.5 Application lifecycle (M2)

- **Single instance** per user-data directory; a second start shows the main window.
- **Tray** (`src/main/tray`). Idle / active icon (`resources/tray`), menu per
  `docs/research/F-brand-ux.md` §7.4: open, own id, pause incoming connections
  (`ctx.sessions.setIncomingPaused`), one "disconnect" entry per live session (`ctx.sessions.end`),
  settings, quit. The menu is a pure function of the state (`trayModel`). A tray "exists" on Windows
  and macOS always; on Linux when a session bus is present (`trayHostAvailable()` in `env.ts`), which
  cannot tell whether the desktop actually shows status icons: a second start of the app always
  shows the main window again.
- **Closing the main window** hides it when `general.onClose` is `tray` and a tray exists (first time
  in a run: notification `minimized`); otherwise it starts the quit sequence (`mainCloseAction` in
  `src/main/lifecycle.ts`). The last window is never hidden when no tray is available; `--hidden`
  is ignored in that case too.
- **Quit** while a session is negotiating, connected or reconnecting asks for confirmation
  (`quit.*` strings). Sequence: `await ctx.sessions.endAll('quit')` → `await ctx.signaling.stop()` →
  `await ctx.localServer.stop()` → `ctx.input.dispose()` → exit.
- **Autostart**: `general.autostart` → login item (`--hidden`) on Windows and macOS, XDG autostart
  entry (`~/.config/autostart/galmadesk.desktop`) on Linux; applied at start and on every change of
  the setting, never under E2E.
- **Notifications** (`ctx.notifier.show`): `minimized` (M2); `session-started`, `unattended-login`
  (a password session connected: nobody was asked, so this one is never suppressed), `session-ended`
  (a host session ended by the peer; carries the duration), `request-missed`, `chat-message`
  (indicator not in the `chat` layout; carries the text, which is shown but never logged) (M3);
  `file-received` (M4, host role). Clicking a notification shows the main window. Under E2E the
  notifier only logs the kind.
- **Embedded server** (`ctx.localServer`): follows `network.localServer` (start, stop, port change),
  listens on all interfaces, reports `port-in-use` instead of failing the app, and the signaling
  client dials `ws://127.0.0.1:<port>/ws` only once the server is running.
- Incoming connections paused is **runtime state** (not persisted): it resets at every start.

### 6.6 Files on disk

Everything under `app.getPath('userData')` (override: `GALMADESK_USER_DATA`), written atomically
(`src/core/atomic-file.ts`), mode 0600 where the OS supports it:

| File | Owner | Content |
|---|---|---|
| `config.json` | M2 | `AppConfigSchema`. A file that does not parse is renamed `config.invalid-<timestamp>.json`; `loadConfig` salvages valid keys and fails closed for the unattended verifier. Read once at start, never re-read while running |
| `config.seal` | M2 | HMAC-SHA-256 over the canonical JSON of the `security` section, rewritten with every change (see "Sealed security data" below) |
| `seal-key.json` | M2 | The sealing key, kept by `SecretStore` |
| `identity.json` | M2 | The Ed25519 private key sealed by `SecretStore` (OS keyring through async `safeStorage`, 0600 plain fallback) |
| `peers.json` | M2 | Per server name: own id, peer records, pins, remembered permissions, which devices have a saved password; plus the seal over pins, remembered permissions and those marks. At most `RECENTS_MAX` unpinned, non-favourite records |
| `passwords/` | M2 | Viewer side: one `SecretStore` entry per remembered unattended password, bound to the pinned key of its host (dropped when the pin is replaced or forgotten, when the device is removed, and when the host refuses it) |
| `logs/` | M2 | Rotating JSON-lines log |
| `local-server/` | M2 → M1 | Registry of the embedded signaling server (`dataDir`) |
| `<Downloads>/GalmaDesk/` | M4 | Received files (`*.part` while incoming) |

**Sealed security data** (`src/main/services/seal`). What decides who may connect lives in plain
JSON, so it carries a MAC keyed from `SecretStore`, checked once at start:

- `config.json`: a missing or wrong seal while unattended access is enabled or a verifier is present
  fails closed: unattended access off, verifier dropped, lists kept, a warning logged, and
  `DeviceStatus.securityNotice = 'unattended-reset'` until a password is set again or the app
  restarts. Without a verifier an unsealed file is simply sealed (first start, hand-edited lists).
- `peers.json`: a missing or wrong seal while any pin, remembered permission or saved-password mark
  is present drops all of them (every device counts as `new` again, saved passwords are deleted);
  aliases, favourites and history stay. `DeviceStatus.securityNotice = 'pins-reset'` for that run.
- The same happens when the sealing key is lost or unreadable (a copied profile, a reset keyring).

This makes tampering with the files visible and harmless at the next start. It is not a defence
against code that already runs as the same OS user (where no OS keyring protects the key it can
read it, and it can drive the app like the user does), and a controller with the `control`
permission has the rights of the host's OS user (7.1). What protects against those is that a session
is always visible: the indicator and the `unattended-login` notification.

### 6.7 `system:open` targets (M2)

No URL or path comes from a renderer; main maps the enum. Documents are shipped by M8 as
`extraResources` in `<resources>/docs/` (unpackaged: the repository's `docs/` and root).

| Target | Opens |
|---|---|
| `help` | `docs/GUIA-DE-USO.es.md` |
| `self-hosting` | `docs/SELF-HOSTING.es.md` |
| `security` | `docs/SEGURIDAD.es.md` |
| `licenses` | `THIRD-PARTY-NOTICES.txt` |
| `changelog` | `CHANGELOG.md` |
| `logs-folder` | `env.logsDir` |
| `downloads-folder` | `env.downloadsDir` (created if missing) |

Result `{ ok: false }` when the target does not exist or cannot be opened.

## 7. Host side: who does what

The hidden host engine (M5) owns capture, the peer connection and the channels. Main owns every
effect on the machine. The engine is a pipe with validation; **every permission is checked again in
main**.

### 7.1 Input

```
viewer page ──input channel──▶ host engine ──host:input (batch)──▶ ctx.input.handle(sessionId, messages)
```

- Engine: parse each frame with `InputMessageSchema` (invalid → violation, PROTOCOL.md 3.1); collect
  the messages of one task and send them as one `host:input` batch (≤ `INPUT_BATCH_MAX`; consecutive
  `m` messages may be reduced to the last one). It sends `[{ t: 'r' }]` when no `ping` arrived for
  `HEARTBEAT_TIMEOUT_MS` and when the `input` channel closes.
- `InputService.handle` drops the batch unless the session is a host session in phase `connected`
  with the `control` permission and `ctx.capability.controlAvailable()`.
- Pointer messages: dropped when `d` is not `ctx.displays.current(sessionId)`; mapped from
  (display, x, y) to OS coordinates by pure functions (Linux: root-window pixels; Windows: physical
  virtual-desktop pixels via `screen.dipToScreenPoint`; macOS: global display points); **dropped when
  the point lies inside any rectangle of `ctx.windows.visibleBounds()`**.
- Key and text messages: **dropped while `ctx.windows.anyFocused()`**.
- Held keys and buttons are tracked per session; a release of something not held is ignored.
  `releaseAll(sessionId)` runs on `{t:'r'}`, when `control` is revoked, when the session leaves
  `connected`, on `ended`, when the host window disappears, and on app exit.
- A **release** is never dropped by the own-window guards: a held key is released even while a
  GalmaDesk window is focused, and a held button is released where the pointer is when the
  position of the message is not acceptable.
- `host:action` → `InputService.action`: same checks. A capability token (`action:ctrl-alt-del`,
  `action:lock`) is advertised in `HostInit.capabilities` only where the action really works.

Consequence of the guards: accepting a request, changing permissions, changing security settings or
setting the unattended password can only be done with local input **through GalmaDesk's own
windows**. The guards do not make the files on disk safe from a controller: someone with the
`control` permission acts with the rights of the host's OS user and can, for instance, open a
terminal. The seal of 6.6 makes such an edit of the security settings fail closed at the next start;
it does not make it impossible. The durable protections are that the session indicator cannot be put
away (4) and that every password login is announced (`unattended-login`).

### 7.2 Capture and displays

- The engine calls `getDisplayMedia({ video: { frameRate }, audio: false })`; the handler of section 4
  picks the source from `ctx.displays.current(sessionId)`. The engine never sees a source list.
- `select-display{id}` → `host:selectDisplay` → M4 `ctx.displays.select` → on `ok` the engine captures
  again, `replaceTrack`s, stops the old track, and announces `displays{list, current}`; on failure it
  announces the unchanged state.
- OS display change → M4 sends `session:command{displays, list, current}` (the selection falls back to
  the primary display when the current one disappeared) → the engine recaptures if `current` changed
  and announces `displays`.
- Capture failure or a track that ends unexpectedly → `rtc:status{failed, reason: 'capture-failed'}`.

### 7.3 Clipboard

Main (M4) polls the clipboard every `CLIPBOARD_POLL_MS` only while a connected session may share it
(host role: `clipboard` permission granted; viewer role: granted by the host). The content present
when the session connects is the baseline and is not sent.

```
local change ─▶ main ─session:command{clipboard,text}─▶ window ─clipboard chunks─▶ peer window
                                          peer window ─session:clipboard{text}─▶ peer main ─▶ ctx.clipboard.applyRemote
```

- Host → viewer: on every change. Viewer → host: only while that session's viewer window is focused,
  and once when it gains focus if the content changed meanwhile.
- `applyRemote` checks the session, the permission and the size, writes the text and remembers its
  digest so the poll does not send it back.
- The viewer's "clipboard sync" toggle (`ViewerConnection.setClipboardSync`) is local to the
  connection: when off it neither forwards `session:command{clipboard}` nor sends `session:clipboard`.

### 7.4 Files

The window that owns the data channel moves bytes; main does all file I/O. Handles are keyed by
(`caller.sessionId`, transfer id). In host sessions every `files:*` call requires the `files`
permission.

```
sender window                                              receiver window
files:openRead{id,path} → name,size
                         ── file-offer{id,name,size[,reqId]} ─▶
                                                           files:openWrite{id,name,size} → ok | reason
                         ◀─ file-accept{id} | file-reject ──
open channel f:<id>
loop  files:read{id,offset,≤1 MiB} → data
      split into ≤ 64 KiB frames, respect bufferedAmount (1 MiB / 256 KiB)
      and the ack window (8 MiB)        ── binary frames ─▶
                                                           gather ≤ 1 MiB, await files:write{id,data} → received
                         ◀─ {"t":"ack","n":received} ──────
files:closeRead{id} → sha256
                         ── file-done{id,sha256} ──────────▶
                                                           files:closeWrite{id,sha256} → name | error
                         ◀─ file-result{id,ok[,error]} ────
close channel
```

- Upload: the viewer UI gets `PickedFile`s from `files:pick` or from a drop
  (`galma.getPathForFile(file)`), and calls `ViewerConnection.sendFiles`.
- Download: `ViewerConnection.downloadRemoteFile(path, name)` → `fs-get{reqId, path}` → the engine
  calls `files:openRead{id, path}` with an even id; failure → `fs-error{reqId, code}`.
- Remote browser: `fs-list{reqId, path}` → `files:list{path}` → the engine pages the result into
  `fs-list-result` messages of at most 100 entries.
- Cancel, error, channel closed early: `files:abort{id}` on that side (and `file-cancel` to the peer).
- Revoking `files`: M4 drops the session's handles on the `permissions` event; M3 sends
  `session:command{permissions}`; the engine announces the permissions and cancels its transfers.
- `FileService` sanitises names, writes `<name>.part`, never overwrites, verifies size and SHA-256,
  resolves real paths for listings, and never throws for an expected failure.
- Viewer role: `files:openRead` works only while the session is `connected` and only for paths the
  local user chose — the results of `files:pick` and dropped files, whose paths the preload reports
  on `files:grant` from inside `getPathForFile()`. Anything else is `access-denied`. The set dies
  with the session.
- Paths from the peer must be absolute; on Windows only drive paths are served (no UNC or device
  namespaces). Only regular files are read; listings contain regular files and directories only.
- At start, `*.part` files older than 24 h in the downloads folder are deleted.

### 7.5 Permissions, chat, ending

- **Permissions.** Indicator → `sessions:setPermissions` → `ctx.sessions.setPermissions` (forces
  `control` off when input cannot be injected) → event `permissions` (M4 reacts, 7.1–7.4) →
  `session:command{permissions}` → engine sends `permissions{…}` → viewer connection →
  `viewer:permissions` → `viewer:state` with the new `granted`.
- **Chat, host side.** `chat` from the viewer → engine → `host:chat` → M3 appends to the conversation
  (duplicates by id ignored; the time shown is the host's own), emits `chat:message` to the indicator
  and, when the indicator is not in the `chat` layout, the `chat-message` notification. Indicator →
  `chat:send` (only for its own session, only while `connected` / `reconnecting`) → M3 creates the
  line, sends `session:command{chat, message}` → engine sends `chat`. The conversation lives in M3
  (`ctx.sessions.chat(sessionId)`, at most `CHAT_HISTORY_MAX` lines, gone with the session) because
  the indicator can be recreated.
- **Chat, viewer side.** Entirely inside the `ViewerConnection`; main is not involved.
- **Ending.** Always through main (6.4). The engine and the viewer connection react to
  `session:command{end}`; when they detect the end themselves they report `rtc:status` and wait.
- **Host `hello`.** Built by the engine from `HostInit` plus `readKeyboardLayout()`.

## 8. Viewer window: WebRTC layer and UI

`src/renderer/rtc/types.ts` is the contract. M5 exports from `src/renderer/rtc/index.ts`:
`createViewerConnection(options): ViewerConnection`, `startHostEngine(bridge): void`,
`readKeyboardLayout(): Promise<KeyboardLayout | null>`.

Division of the bridge inside the viewer window:

- M7 (UI) uses `app:getInfo`, `viewer:getInit`, `viewer:state`, `viewer:submitPassword`, `viewer:end`,
  `viewer:retry`, `files:pick`, `files:showInFolder`, `app:appearance`.
- M5 (connection) uses every `rtc:*`, `session:*`, `files:open*/read/write/close*/abort` channel and
  `viewer:permissions`.

Lifecycle: when `viewer:state` reaches `negotiating`, the UI creates **one** connection for that
attempt (`createViewerConnection({ bridge, sessionId, prefs, platform, viewOnly })`) and calls
`start()`. The connection calls `rtc:begin`, answers the offer, verifies (`rtc:verify`), exchanges
`hello`s and reports `open`; only then does it expose the stream and send input. The UI shows video
when `ViewerState.phase` is `connected` **and** the connection state is `open` with `hasVideo`.
Before `viewer:retry`, and when the window unloads, the UI calls `close()` on the old connection.

`SessionApp` (M7) takes the connection factory as a prop, so it is developed and tested with a fake
`ViewerConnection`; `src/renderer/session/main.tsx` passes the real one.

**What the UI shows** (strings are i18n keys; `{name}` = alias, else the grouped id):

| `ViewerState.phase` | Card |
|---|---|
| `requesting` | connecting |
| `awaiting-auth`, `hostDialog` | waiting for the host, with `sas`; "use the password" when `offers.password` |
| `awaiting-auth`, no dialog, or after "use the password" | password prompt (`PasswordPrompt`: idle, checking, wrong with `attemptsLeft`, locked until `retryAt`) |
| `authorizing` | password prompt, checking |
| `negotiating` | connecting (establishing) |
| `connected` | the stage; toolbar; panels |
| `reconnecting` | stage dimmed with the reconnecting notice and the deadline |
| `ended` | by `outcome`, below; retry when `canRetry` |

| `SessionOutcome` | Key |
|---|---|
| `rejected` `declined` | `viewer.rejected.title`, `viewer.rejected.body` |
| `rejected` `timeout` | `errors.timeout` |
| `rejected` other | as the `ConnectError` of the same name |
| `ended` `hangup` / `cancelled` by local | `viewer.ended.byYou` |
| `ended` `hangup` by remote | `viewer.ended.byPeer` |
| `ended` `quit` by remote | `errors.peerQuit` |
| `ended` `timeout` | `errors.noResponse` |
| `ended` `protocol-error` | `errors.protocol` |
| `ended` `security-error` | `errors.securityCheck` |
| `ended` `ice-failed` | `errors.p2pFailed` |
| `ended` `connection-lost` | `viewer.ended.lost` |
| `ended` `capture-failed` | `errors.captureFailed` |
| `ended` `internal-error` | `errors.unknown` |
| `failed` `peer-offline` | `errors.peerOffline` |
| `failed` `server-error` | `errors.unknown` |
| `failed` `server-lost` | `errors.serverLost` |
| `failed` `no-response` | `errors.noResponse` |
| `failed` `unattended-disabled` | `errors.unattendedDisabled` (retry with `want: 'interactive'`) |
| `identity-changed` | blocking `errors.keyChanged.*` dialog; "trust the new key" = `viewer:retry{ trustNewKey: true }` |

| `ConnectError` (under the id field at Home) | Key |
|---|---|
| `id-invalid` | `errors.idIncomplete` |
| `id-self` | `errors.idSelf` |
| `no-server` | `errors.noServer` |
| `server-offline` | `errors.serverUnreachable` |
| `peer-offline` | `errors.peerOffline` |
| `rate-limited` | `errors.rateLimited` |
| `too-many-sessions` | `errors.tooManySessions` |
| `blocked` | `errors.blocked` |
| `not-allowed` | `errors.notAllowed` |
| `incoming-disabled` | `errors.incomingDisabled` |
| `busy` | `errors.busy` |
| `version` | `errors.versionMismatch` |
| `declined-recently` | `errors.declinedRecently` |
| `internal` | `errors.unknown` |

| Device state at Home | Key |
|---|---|
| `ServerStatus.error` `unreachable`, `timeout` | `errors.serverUnreachable` |
| `not-galmadesk` | `errors.notGalmaDesk` |
| `bad-server-name` | `errors.serverName` |
| `version` | `errors.versionMismatch` |
| `rate-limited` | `errors.rateLimited` |
| `rejected` | `errors.unknown` |
| `ServerStatus.state` `replaced` | `home.thisDevice.status.replaced` |
| `capability.hosting` `wayland-unsupported` | `errors.waylandHost` |
| `identityError` `unreadable` | `errors.identityUnreadable` |

Peer names are untrusted: the title is the alias or the id, the claimed name appears in quotes.

## 9. Environment, tests

### 9.1 Environment and flags

| Name | Effect |
|---|---|
| `GALMADESK_SERVER_URL` | Overrides the configured signaling server |
| `GALMADESK_USER_DATA` | User-data directory (also scopes the single-instance lock) |
| `GALMADESK_LANG` | `es` or `en`, overrides the language setting |
| `GALMADESK_E2E=1` | Section 9.3 |
| `GALMADESK_INPUT_BACKEND` | `auto` (default), `koffi`, `robotjs` |
| `GALMADESK_DEFAULT_SERVER` | Build time: default server URL of a distribution |
| `--hidden` | Started at login: no main window |

All of them are read once into `RuntimeEnv` (`src/main/env.ts`); no other file reads `process.env`.

### 9.2 Testing conventions

- **Unit tests** (vitest, node environment): `*.test.ts(x)` next to the source. Logic is written as
  pure functions or as objects with injected clocks, timers and I/O so that it can be tested without
  Electron. The bare module `electron` is aliased to `test/mocks/electron.ts` in vitest.
- **Main modules** test against fakes of the other modules' services (6.1) and `createFakeIpc()`:
  `fake.invoke(caller, channel, arg)` / `fake.emit(caller, channel, arg)` apply the real role and
  schema checks; `fake.sent` records events.
- **Renderer UI** tests and previews use `createFakeBridge` (`src/renderer/shared/bridge/fake.ts`).
- **Anything that needs a real browser, Electron or an X server** runs in a private harness
  (`tools/harness/<area>/`, `tools/preview/<area>/`), never imported by `src`.
- **E2E** (Playwright + Electron, `tests/e2e/*.spec.ts`): one Xvfb + openbox per app instance, real OS
  input through xdotool, `workers: 1`. Specs import `./fixtures.ts` and the helpers in
  `tests/e2e/helpers`. A spec never bypasses a security decision: it clicks the real button after
  its arm delay.
- While several people work in the same checkout: `npx vitest run <paths>`; `npx tsc -b` (read only the
  errors in your files); `npm run test:e2e:isolated -- tests/e2e/<spec>` (private build). Plain
  `npm run build`, `npm run test:e2e` and `npm run pack` overwrite shared output directories.
- No test may weaken a check. Windows and macOS code paths that were not executed are reported as
  such.

### 9.3 Behaviour under `GALMADESK_E2E=1`

The complete list; nothing else may depend on the flag:

1. No native dialogs. `files:pick` returns the entries of `<userData>/e2e-pick.json` (a JSON array of
   absolute paths; missing file → empty list). The quit confirmation is skipped (the app quits).
2. No focus stealing: a second instance and tray actions do not focus windows; windows are shown
   without being activated where the OS allows it.
3. `system:open` and `system:openOsPermission` open nothing; they log the target and report whether
   it exists.
4. No OS notifications are shown; they are logged (`kind` only).
5. No autostart entry is written.
6. Logs also go to stderr.
7. `AppInfo.e2e` is true so that renderers can disable animations. Renderers must not change
   behaviour otherwise.

Timeouts, arm delays, rate limits, guards and every security check are identical with and without
the flag.

## 10. Module map

Ownership is exact and disjoint. "Owns" means: only that module edits those files during the
parallel build. Paths ending in `/**` include tests next to the sources.

**Frozen for everyone** (changed only by the integration stage, on reported requests): the contract
files of section 3; `src/core/**`; `src/shared/geometry.ts`, `src/shared/keymap/**`,
`src/shared/i18n/index.ts`, `src/shared/i18n/{es,en}.json`; `package.json`, `package-lock.json`,
`tsconfig*.json`, `electron.vite.config.ts`, `vitest.config.ts`, `playwright.config.ts`;
`tests/e2e/fixtures.ts`, `tests/e2e/helpers/{app,index,sink,x11,xvfb}.ts`, `tests/e2e/smoke.spec.ts`,
`tests/e2e/session-basic.spec.ts`; `test/fixtures/**`; `docs/design/**`, `docs/research/**`;
`.reference/**` (reading only).

**Shared conventions**

- UI strings: `src/shared/i18n/additions/<module>.{es,en}.json` (`spine`, `m1` … `m8`; flat dotted
  keys, both languages, same placeholders). A module edits only its own pair.
- E2E: a module adds specs as `tests/e2e/<module>-<topic>.spec.ts` and helpers as
  `tests/e2e/helpers/<module>-<topic>.ts`.
- Electron mock: M2 owns `test/mocks/electron.ts`; other modules mock what they need inside their own
  tests.
- Root configuration changes (dependencies, scripts, build config) are proposed in the module report.

### M1 — signaling server

- **Owns** `src/server/**`, `docker/**`, `scripts/build-server.mjs`, `docs/SELF-HOSTING.es.md`,
  `src/shared/i18n/additions/m1.*`.
- **Implements** PROTOCOL.md section 1 with `ClientToServerSchema` / `ServerToClientSchema`,
  `SERVER_LIMITS`, `WS_CLOSE`; the CLI (`src/server/index.ts`: flags, environment, `--help`); the
  embedding API in `src/server/embed.ts`:

  ```ts
  export interface EmbeddedServerOptions {
    host: string                 // '0.0.0.0' in LAN mode
    port: number                 // 0 = any free port
    dataDir: string              // registry files
    publicNames?: string[]       // omitted: the Host header of each connection is accepted
    log?: (entry: { level: 'debug' | 'info' | 'warn' | 'error'; msg: string; [key: string]: unknown }) => void
  }
  export interface EmbeddedServer { readonly port: number; close(): Promise<void> }
  export function startServer(options: EmbeddedServerOptions): Promise<EmbeddedServer>
  ```

  `startServer` rejects with an `Error` whose `code` is `'EADDRINUSE'` when the port is taken. The
  module must not start anything at import time.
- **Consumes** `src/shared/protocol.ts`, `src/shared/constants.ts`, `src/core/encoding.ts`,
  `src/core/identity.ts`.
- **Tests** vitest against a real server on a random port with real `ws` clients: registration and
  name binding, `replaced`, presence, relay and every `relay-error`, limits, malformed and oversized
  frames, slow consumer, TURN credentials, shutdown.
- **Done** when a client written only from PROTOCOL.md interoperates, `npm run build:server` produces
  a bundle that starts and answers `/health`, and the Docker files build that bundle.

### M2 — main core

- **Owns** `src/main/index.ts`, `src/main/env.ts`, `src/main/app-protocol.ts` (+ test),
  `src/main/security/**`, `src/main/windows/**`, `src/main/tray/**`,
  `src/main/services/core-services.ts`,
  `src/main/services/{config,identity,peers,logger,appearance,autostart,local-server,notifier}/**`,
  `src/main/ipc/core.ts` (+ test), `test/mocks/electron.ts`, `src/shared/i18n/additions/m2.*`.
- **Implements** `RuntimeEnv`, `Logger`, `ConfigStore`, `IdentityService`, `PeerStore`,
  `AppearanceService`, `Notifier`, `WindowManager`, `LocalServerService`; `createCoreServices`,
  `registerCoreIpc`; the composition root (6.1), hardening and the capture handler (4), tray and
  lifecycle (6.5), persistence (6.6), `system:open` (6.7); the M2 rows of 5.2.
- **Consumes** `ctx.sessions`, `ctx.signaling`, `ctx.capability`, `ctx.displays`, `ctx.input`
  (interfaces only); `startServer` from `src/server/embed.ts`; `src/core/{identity,secret-store,atomic-file}`;
  `src/shared/config.ts`.
- **Tests** stores against a temporary directory (corrupt files, atomicity, pin and password rules);
  IPC handlers with `createFakeIpc`; window manager and tray logic against the Electron mock.
- **Done** when the app boots with fakes of M3/M4 services, every M2 channel answers per its types,
  events reach the main window through the queue of 5.3, and the lifecycle rules of 6.5 hold.

### M3 — main session

- **Owns** `src/main/services/session-services.ts`, `src/main/services/{signaling,session}/**`,
  `src/main/ipc/session.ts` (+ test), `src/shared/i18n/additions/m3.*`.
- **Implements** `SignalingClient`, `SessionManager`; `createSessionServices`, `registerSessionIpc`;
  PROTOCOL.md 1.8 and all of section 2 for both roles; 6.3, 6.4; the M3 rows of 5.2.
- **Consumes** `ctx.config`, `ctx.identity`, `ctx.peers`, `ctx.windows`, `ctx.notifier`,
  `ctx.localServer`, `ctx.capability`, `ctx.displays`, `ctx.input.capabilities()`; `src/core/{handshake,
  password-auth,srp,sdp-fingerprint,encoding}`.
- **Tests** the two handshake roles as pure state machines with injected clock and transport: both
  auth modes, password while the dialog is open, every admission check, every timeout, every tamper
  case (signature, commitment, MAC, `seq` replay, fingerprint change), races (accept vs timeout,
  password vs dialog, double end), pins on both sides; two in-process session managers through an
  in-memory relay; the signaling client against the real server library.
- **Done** when a full session runs between two managers in a unit test for both auth modes, every
  row of the tables in 6.3 is covered, and teardown follows 6.4 exactly.

### M4 — main platform

- **Owns** `src/main/input/**`, `src/main/displays/**`, `src/main/clipboard/**`, `src/main/files/**`,
  `src/main/power/**`, `src/main/capability/**`, `src/main/services/platform-services.ts`,
  `src/main/ipc/platform.ts` (+ test), `tools/harness/input/**`, `src/shared/i18n/additions/m4.*`.
- **Implements** `HostCapabilityService`, `DisplayService`, `InputService`, `ClipboardService`,
  `FileService`, `PowerService`; `createPlatformServices`, `registerPlatformIpc`; section 7 on the
  main side; `files:pick` under E2E (9.3); the M4 rows of 5.2.
- **Consumes** `ctx.sessions` (`get`, events `connected`, `permissions`, `ended`, `changed`),
  `ctx.windows` (`visibleBounds`, `anyFocused`, `isFocused`, `send`, events), `ctx.env`, `ctx.log`,
  `ctx.notifier`; `src/shared/geometry.ts`, `src/shared/keymap`.
- **Tests** pure coordinate mapping on single, multi-monitor and mixed-DPI fixtures; wheel
  accumulation; held-key table; guards; clipboard echo suppression; file service against a temporary
  directory (sanitising, `.part`, no overwrite, hash and size mismatch, cancel, listing bounds);
  Win32 / macOS event builders as pure functions. The X11 injector runs against a real observer
  window in the private harness.
- **Done** when every interface method is implemented or explicitly reported as unsupported on a
  platform, the guards of 7.1 are unit-tested, and no path leaves a key held.

### M5 — WebRTC layer and host engine

- **Owns** `src/renderer/rtc/**` except `types.ts`, `src/renderer/host/**`, `src/renderer/host.html`,
  `tools/harness/rtc/**`, `src/shared/i18n/additions/m5.*`.
- **Implements** `createViewerConnection`, `startHostEngine`, `readKeyboardLayout`; PROTOCOL.md
  sections 3 and 4 and the renderer side of 2.5 (apply the exact verified string, certificate check
  through `rtc:verify` before anything is enabled); section 7 on the renderer side; section 8.
- **Consumes** the bridge channels listed for M5 in section 8 and all host-role channels;
  `src/shared/protocol.ts`, `src/shared/constants.ts`.
- **Tests** control dispatcher, clipboard and paging logic, transfer state machines and flow control
  as pure logic with fake channels; a loopback page in the private harness (two peer connections,
  channels, 100 MiB transfer with hash check, cancel, back-pressure bounds).
- **Done** when both roles complete a session against main per 5.3 / 6.3, nothing is displayed or
  sent before `rtc:verify` returned ok and both `hello`s arrived, and `close()` leaves no track,
  channel, timer or handle behind.

### M6 — UI shell

- **Owns** `src/renderer/shared/**` except `bridge.d.ts`, `src/renderer/home/**`,
  `src/renderer/accept/**`, `src/renderer/indicator/**`, `src/renderer/{index,accept,indicator}.html`,
  `src/renderer/env.d.ts`, `tools/preview/shell/**`, `src/shared/i18n/additions/m6.*`.
- **Implements** the UI kit, i18n provider and theme handling; Home, Settings, the accept dialog and
  the indicator per `docs/design/` on the channels of roles `main`, `accept`, `indicator` (5.2), the
  start protocol of 5.3, and the mapping tables of section 8.
- **Consumes** `window.galma` through the bridge context; `src/shared/ipc.ts`, `src/shared/config.ts`,
  `src/shared/protocol.ts` (device-id helpers), `src/shared/i18n`.
- **Tests** stores and formatting as pure logic; screens rendered in real Chromium with
  `createFakeBridge` and compared with the mockup sheets.
- **Done** when every state of `MainInit`, `DeviceStatus`, `AcceptState` and `IndicatorInit` has a
  screen, in both themes and both languages, and no component touches `window.galma` directly.

### M7 — viewer UI

- **Owns** `src/renderer/session/**`, `src/renderer/session.html`, `tools/preview/session/**`,
  `src/shared/i18n/additions/m7.*`.
- **Implements** the viewer window: state cards from `ViewerState`, the stage (fit modes, pointer
  mapping with `src/shared/geometry.ts`, keyboard capture and modes), toolbar, chat, files and info
  panels, on `ViewerConnection`.
- **Consumes** the M7 channels of section 8; `ViewerConnection` (never WebRTC or `rtc:*` directly);
  the UI kit of M6 (`src/renderer/shared`).
- **Tests** mapping glue, key tracker, text-mode decision as pure logic; every state rendered with a
  fake connection and a fake bridge.
- **Done** when every `ViewerState` phase and every `SessionOutcome` has a card, input is sent only
  while the connection is `open` and the window focused, and all held keys are released on blur,
  visibility change, fullscreen exit and close.

### M8 — packaging, CI, user documentation

- **Owns** `electron-builder.yml`, `scripts/**` except `build-server.mjs`, `.github/**`,
  `README.md`, `README.en.md`, `CHANGELOG.md`, `THIRD-PARTY-NOTICES.txt`, `docs/*.es.md` except
  `SELF-HOSTING.es.md`, `build/**`, `resources/**`, `src/shared/i18n/additions/m8.*`.
- **Implements** installers per platform, fuses, the `GALMADESK_DEFAULT_SERVER` build default, native
  modules unpacked from the archive, the documents of 6.7 as `extraResources`, CI.
- **Consumes** the build as it is; works on a private copy of the tree.
- **Done** when the packaged Linux app starts and loads the native input module, the Windows
  artefacts build, and each claim in its report names the command that proved it.

### Walking skeleton (before the modules)

The thinnest real session is built first, inside this structure: `src/main/index.ts` and the
M2 / M3 files, `src/renderer/rtc/**`, `src/renderer/host/**`, the five `src/renderer/<window>/main.tsx`
entries with minimal `Skeleton*.tsx` screens, `tests/e2e/session-basic.spec.ts`,
`src/shared/i18n/additions/spine.*`. Interface methods the slice does not need throw
`new Error('not implemented: <name>')`. Afterwards each file belongs to the module that owns its
path; `Skeleton*.tsx` files are deleted by the owner of their directory when the real screen is
mounted.

## 11. Decisions recorded here

Choices made while writing the contracts, where the design brief was silent:

1. Snapshots come only from `<role>:getInit` and updates only from events; there are no separate
   "get" channels for config, device status, peers, sessions or chat.
2. One `PeerEntry` list serves recents, favourites, aliases of listed ids and known devices.
3. A viewer window keeps its `sessionId` across retries (`attempt` counts them).
4. `rtc:begin` both returns the ICE configuration and opens the gate for remote descriptions.
5. A session becomes `connected` in main only through `rtc:verify`.
6. `peers:remove` keeps the pin; `peers:forgetKey` drops the pin and what was bound to it.
7. "Remember these permissions" is offered only when the key is not changed; `control` is forced
   off wherever input cannot be injected.
8. First run = `config.json` did not exist at start; nothing is persisted for it.
9. Incoming-paused is runtime state.
10. `connect:start` waits 1.5 s for an immediate refusal so that common errors appear under the id
    field instead of in a new window.
11. View-only is a promise of the viewer (it sends no input); the host is not told.
12. The embedded server is reached at `ws://127.0.0.1:<port>/ws`; other devices use the LAN addresses
    in `LocalServerStatus.urls` (`ws://<address>:<port>`, shown in Settings). Each device scopes its peers by the name it dials.
