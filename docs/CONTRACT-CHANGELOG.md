# Contract changelog and normative amendments

Decisions taken after `docs/PROTOCOL.md`, `docs/ARCHITECTURE.md` and the contract files were written.
They are **normative**: where this file and those documents disagree, this file wins until the owning
module has folded the change into them (the owner does that while implementing the entry, then appends
"— folded" to its heading). Each entry names the module that implements it. An owner may touch the
contract files (`src/shared/**`, `src/main/services/types.ts`, `src/renderer/rtc/types.ts`,
`src/preload/index.ts`) **only for the symbols its entries name**, with tests, and must note it here.

Module names: M1 server · M2 main core · M3 main session · M4 main platform · M5 WebRTC · M6 UI shell ·
M7 viewer UI · M8 packaging. "Spine" is the agent that writes the first version of M2, M3 and M5.

## 1. Security review of the contracts (2026-12-29)

Source: `SECURITY-FINDINGS.md` in the build brief (ids SEC-01 … SEC-11). All were checked against the
documents and accepted, two of them in a reduced form (A7 deferred to the password stage, A11 softened).

### A1 (SEC-01) Pending handshakes do not occupy the session slot — owner M3 (spine) — implemented — folded

Replaces check 6 of PROTOCOL 2.3 and the matching rule in ARCHITECTURE 6.3. No message shape changes.

- New constant `MAX_PENDING_HOST_HANDSHAKES = 4` in `src/shared/constants.ts`.
- A host session is *pending* while no person and no password has authorised it and it has no accept
  dialog on screen (handshake steps before the dialog, or a password-only request waiting for its proof).
  The slot (`MAX_HOST_SESSIONS = 1`) is held only by a session that is authorised (`negotiating`,
  `connected`, `reconnecting`) or whose accept dialog is open.
- Admission of a new `connect-request`:
  1. a session is authorised → `reject{busy}`;
  2. an accept dialog is open for another viewer and this request would need a dialog itself
     (`want` is not `password`, or password access is not offered) → `reject{busy}`; a
     `want: 'password'` request is admitted as pending;
  3. at most one pending handshake per `viewerPub`: a newer request from the same key silently replaces
     the older one;
  4. when `MAX_PENDING_HOST_HANDSHAKES` are pending: a request from a pinned (`known`) key evicts the
     oldest pending handshake of an unpinned key (which gets `reject{busy}`); otherwise `reject{busy}`.
- When a session becomes authorised (Aceptar clicked, or password proof verified) every other pending
  handshake gets `reject{busy}`, and an accept dialog open for another viewer is closed through the
  existing accept-state path.
- Rate limits of check 2: the per-key limit applies to every key; requests from pinned keys neither
  count towards nor are dropped by the global limit.

### A2 (SEC-02) `accept.mode` is bound to what the viewer did — owner M3 (spine) — implemented — folded

Adds a viewer rule to PROTOCOL 2.4 and the viewer table of ARCHITECTURE 6.3. Schema unchanged.

- `accept{mode:'interactive'}` is honoured only if `connect-auth.dialog` was `true` **and**, when the
  host key's trust is not `known`, no `auth-start` was sent in this attempt. Otherwise the viewer ends
  with `end{security-error}`. With trust `known` either authorisation may win the race.
- A session is password-authorised (SDP MAC mandatory, remembered password saved) only when
  `mode === 'password'` **and** M2 verified. A password is never saved after an interactive accept.

### A3 (SEC-03) Presence subscriptions are rate limited — owner M1 (server), spine (client rule)

- `SERVER_LIMITS.presenceSubsPerMinute = 6` (per connection) and
  `SERVER_LIMITS.presenceNewIdsPerHour = 2000` (distinct ids never subscribed before by that identity,
  counted per identity and per rate-limit IP key) in `src/shared/constants.ts`.
- A `presence-sub` over either limit is answered with `error{rate-limited, retryAfterMs}` and the
  previous subscription set stays in force.
- Client rule (PROTOCOL 1.8): send `presence-sub` only after registration and only when the set of ids
  really changed, debounced by at least 2 s.
- M1 (done, folded into PROTOCOL 1.5 / 1.7 / 1.8): both constants added to `SERVER_LIMITS` in
  `src/shared/constants.ts`; server options `presenceSubRate` / `presenceNewIdRate`, flags
  `--presence-subs-per-minute` / `--presence-new-ids-per-hour`; tests in `src/server/limits.test.ts`.
  The client rule itself is still the spine's.
- Spine (done): `PRESENCE_SUB_DEBOUNCE_MS = 2000` in `src/main/services/signaling/client.ts`; a
  `presence-sub` leaves only after registration, only when the set changed, and never sooner than 2 s
  after the previous one (later changes are coalesced). Test: `src/main/services/signaling/client.test.ts`.

### A4 (SEC-04) Paths and names from the peer — owner M4 — folded

Normative for PROTOCOL 3.6 / 3.7 and the `FileService` contract.

- A path received from the peer must be absolute after normalisation. On Windows only drive paths
  (`X:\…`) and `""` (the list of roots) are served; `\\…`, `//…`, `\\?\…`, `\\.\…` → `not-permitted`.
- `openRead` succeeds only for regular files: stat, open with `O_NONBLOCK`, `fstat().isFile()`, else
  `not-a-file`. Listings contain only regular files and directories (after resolving links); entries
  whose name does not pass the name schema are omitted.
- One name sanitiser on every OS for received files: remove C0/C1/DEL, format characters (`\p{Cf}`,
  which covers bidi controls), U+2028/U+2029 and `< > : " / \ | ? *`; no leading dot, no trailing dots
  or spaces; Windows device names (`CON`, `NUL`, `COM1`…, with or without extension) are prefixed with
  `_`; an empty result is `invalid-name`.
- `FileNameSchema`, `FsEntrySchema.name` and `DeviceNameSchema` in `src/shared/protocol.ts` reject
  `\p{Cc}`, `\p{Cf}`, U+2028 and U+2029 (same field names and length limits), with tests.

### A5 (SEC-05) A viewer window can only read files its user chose — owner M4 (+ spine for the gate) — M4 part folded

- Main keeps, per viewer session, the set of local paths the user really chose: the results of
  `files:pick`, and paths of dropped files. For drops, the preload's `getPathForFile()` (isolated
  world) also reports the path on a new send channel `files:grant`; the bridge's own `send()` refuses
  to forward that channel from the page (`PRELOAD_ONLY_CHANNELS` in `src/shared/ipc.ts`). M4 makes
  this change in `ipc.ts`, `ipc-schemas.ts` and `src/preload/index.ts`, with tests.
- In the viewer role, `files:openRead` answers `access-denied` for any other path and requires the
  session to be `connected`.
- M3 accepts `viewer:permissions` only while the session is `connected` (spine).

### A6 (SEC-06) The indicator cannot be hidden away — owner M2/M3 (spine) — implemented — folded

Adds to ARCHITECTURE 4 and 6.3. No contract shape change.

- While a host session is `negotiating`, `connected` or `reconnecting`, the window manager re-asserts
  the indicator on its `hide`, `minimize` and `move` events and on a 2 s timer: `showInactive()`,
  bounds inside a display work area, `setAlwaysOnTop(true)`.
- `closed` for role `indicator` during a live session (a crashed or killed renderer included): reopen
  it once; if it disappears again or cannot be shown, end the session with `internal-error`.

### A7 (SEC-07) Security settings on disk are sealed — owner M2, password stage — implemented — folded

- `ConfigStore` never re-reads `config.json` while running. A sidecar `config.seal` holds an
  HMAC-SHA-256 over the canonical JSON of the `security` section, keyed from `SecretStore`, rewritten
  with every legitimate change. On start, a missing or wrong seal while unattended access is enabled or
  a verifier is present fails closed: unattended access off, verifier dropped, lists kept, a warning
  logged and surfaced at Home. The same seal covers pins and remembered permissions in `peers.json`
  (on mismatch every pin counts as `new` and remembered permissions are dropped).
- ARCHITECTURE 7.1 and the security guide must say plainly that this makes tampering visible but that
  a controller with `control` has the rights of the host's OS user; the durable protections are the
  indicator and the `unattended-login` notification.

### A8 (SEC-08) The global password throttle exempts pinned keys — owner M3, password stage — implemented — folded

When `limiter.check(key)` refuses with `global-throttle` and
`peers.checkPin(server, viewerId, viewerPub) === 'known'`, the attempt is allowed (the per-key back-off
is tested first and still applies). This replaces "keys that authenticated successfully before" in
PROTOCOL 2.4; the exemption survives restarts and password changes because it derives from the pin.

### A9 (SEC-09) A `sid` is never reused — owner M3 (spine) — implemented — folded

- Before check 1 of PROTOCOL 2.3: a `connect-request` whose `sid` equals a session that is live, not
  yet fully torn down, or seen in the last 10 minutes (bounded LRU, 256 entries) is dropped silently.
- `armedAt` is set by M3 when the session gets its accept dialog and is refreshed whenever the accept
  window is (re)shown. A pending delayed close for a (role, sessionId) pair is cancelled when `open*`
  is called for the same pair.

### A10 (SEC-10) No browser may talk to the signaling server — owner M1 — folded

The server refuses with HTTP 403 any WebSocket upgrade that carries an `Origin` header (GalmaDesk
clients use Node's `ws`, which sends none). With a test. PROTOCOL 1.1 says so.

### A11 (SEC-11) Server-name binding, softened — owner M1 — folded

- The Host-header fallback stays (a hard refusal to start would make simple self-hosting harder), but
  the standalone server logs a clear warning at start when no public name is configured; the Docker
  files always set it from the domain; `docs/SELF-HOSTING.es.md` explains why it matters.
- The embedded (LAN) server keeps the fallback on purpose: devices may dial it by IP or by host name.
- PROTOCOL 1.3 is reworded: forwarding a registration to another server is prevented only when that
  server has configured names.

### Smaller items

- S1 — M5 (files stage): the host engine accepts only data channels labelled `f:<id>` with an id the
  viewer may allocate (odd); anything else is closed.
- S2 — M4: at start, orphan `*.part` files older than 24 h in `<Downloads>/GalmaDesk/` are deleted. — folded
- S3 — M4: a button or key **release** is never dropped by the own-window guard: whatever was pressed
  is released (button-up at the last injected position). — folded
- S4 — M5/M7 (files stage): the viewer stops accumulating `fs-list-result` pages for one request at
  `ceil(FS_LIST_MAX_ENTRIES / page size)`.

## 2. Contract changes

Newest first. One line each: what changed, why, what a builder must do.

- MAIN2-6 — M2/M3 (docs): A1, A2, A6, A7, A8 and A9 are now part of the prose (PROTOCOL.md 2.3 and
  2.4; ARCHITECTURE.md 4, 6.3, 6.5, 6.6, 7.1, 7.5) and marked "— folded"; for them the documents are
  the normative text again. The note S-2 below describes the state before this.
- MAIN2-5 — M3: chat on the host is implemented in main as ARCHITECTURE 7.5 says (`chat:send`,
  `host:chat`, `chat:message`, `session:command{chat}`, `IndicatorInit.chat`). No shape changed.
  `SessionManagerHandle` gained `chatSend`, `chatReceived`, `viewerSubmitPassword`; the manager now
  needs `ctx.config.on` (fake contexts must provide it) and accepts `newChatId` for tests.
- MAIN2-4 — M2 (A7): `DeviceStatus.securityNotice?: 'unattended-reset' | 'pins-reset' | null` in
  `src/shared/ipc.ts` (optional: existing fixtures need no change). Home should show a warning for
  it (strings `home.securityNotice.unattendedReset` / `.pinsReset` in `src/shared/i18n/additions/spine.*.json`); until it does,
  the reset is only logged. New files in the profile: `config.seal`, `seal-key.json`, `passwords/`;
  `peers.json` gained `seal` and per-record `savedPassword`. `createConfigStore` / `createPeerStore`
  take an optional `sealer` (without one nothing is sealed or checked: unit tests of other modules).
- MAIN2-3 — M3 (password stage): `security:setUnattendedPassword`, `viewer:submitPassword` and
  `viewer:retry{want:'password'}` are implemented; no shape changed. Setting a password does not
  switch `allowUnattended` on (the Settings UI does that with `config:update`, as before). Length is
  counted in code points of the NFKC form. A password-only request that is never proven ends with
  `reject{timeout}` and no `request-missed` notification (nobody could have answered it).
- MAIN2-2 — M2: `AppNotification` in `src/main/services/types.ts`: `session-ended` gained
  `durationMs: number`, `chat-message` gained `text: string` (needed for the notification body; the
  text is never logged). Callers of `ctx.notifier.show` with those kinds must pass them (only M3 does).
- MAIN2-1 — M2: `createSignalingClient` takes an optional `localServer` dependency: while the URL
  source is `local-server` it stays `unconfigured` until the embedded server runs on that port.
  `createLocalServer` takes `{ config, log, userDataDir, appVersion }`. `CoreHandle.tray` exists;
  `src/main/lifecycle.ts`, `src/main/tray/**`, `src/main/services/{autostart,notifier,seal}/**` are new.
- S-2 — spine, state of the amendments after the walking skeleton. "implemented" in a heading of
  section 1 means: in the code with unit tests, but the prose of PROTOCOL.md / ARCHITECTURE.md has NOT
  been rewritten yet, so this file stays the normative text for them (whoever next edits those
  documents folds them). A1: `src/main/services/session/manager.ts` (admission, `dropPending`), tests
  "admission (PROTOCOL 2.3 with A1)". A2: `onAccept` in the same file; only the interactive half exists
  (a password `accept` is always refused because no password exchange exists yet; the password stage
  must add the M2 check). A5 gate: `viewerPermissions` ignores the announcement unless the session is
  `connected` / `reconnecting`. A6: `reassertIndicator` in `src/main/windows/window-manager.ts`
  (hide / minimize / moved events and every `INDICATOR_REASSERT_MS`) and the reopen-once rule in the
  session manager. A9: sid LRU in the session manager, `armedAt` refreshed by `accept:getInit`,
  delayed window close cancelled on re-open. Tests: `manager.test.ts`, `window-manager.test.ts`.
- S-1 — spine (A1, A6, A9): new constants in `src/shared/constants.ts`: `MAX_PENDING_HOST_HANDSHAKES = 4`,
  `SID_REPLAY_WINDOW_MS = 600000`, `SID_REPLAY_MAX = 256`, `INDICATOR_REASSERT_MS = 2000`. Nothing for
  other builders to do. Because of G1 the fixture in `src/renderer/accept/accept-store.test.ts` gained
  `lastConnectedAt: null` and `RequestWithHistory` in `AcceptApp.tsx` became a plain alias (M6 files,
  one line each).

- M4-3 — M4 (A4): `FileNameSchema`, `FsEntrySchema.name` and `DeviceNameSchema` in `src/shared/protocol.ts`
  now refuse `\p{Cc}`, `\p{Cf}`, U+2028 and U+2029 (`NO_INVISIBLE`). Senders must not put such names on
  the wire: `files:openRead` already returns a sanitised `name` (use it for `file-offer`), listings omit
  such entries. Device names with format characters (for example emoji joined with U+200D) no longer
  parse: whoever builds `viewerName` / `hostName` (M3) must strip them, e.g. with
  `name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '')`.
- M4-2 — M4 (A5): new send channel `files:grant{path}` (viewer role; `FileGrantArgsSchema`) and
  `PRELOAD_ONLY_CHANNELS` / `PreloadOnlyChannel` in `src/shared/ipc.ts`. Only the preload sends it, from
  `getPathForFile()`; `galma.send('files:grant', …)` throws and `GalmaBridge.send` does not accept the
  channel in its type. UI code keeps calling `galma.getPathForFile(file)` for dropped files and needs no
  other change. Fake bridges need no new method.
- M4-1 — M4: `test/mocks/electron.ts` gained inert `screen`, `desktopCapturer`, `systemPreferences`,
  `shell`, `clipboard`, `dialog`, `powerSaveBlocker` (additions only).
- G4 — M2 (spine): Ctrl/Cmd+W (close the main window as `general.onClose` says) and Ctrl/Cmd+Q (quit,
  with the usual confirmation when a session is active) are handled in main with `before-input-event`
  on the main window. No new channel.
- G2 — spine: `AppInfo.arch: string` (`process.arch`) is added; Settings › Acerca de shows it.
- G1 — spine: `IncomingRequest.lastConnectedAt: number | null` (epoch ms, from the peer store when
  trust is `known`) is added; the accept dialog already reads it.
- Not changed: `ServerStatus` gets no latency field (the badge shows the latency only after "Probar
  conexión"); no `remoteCursor` setting in v1 (the row stays hidden); the keyboard-mode row in
  Settings › Pantalla is wanted.
