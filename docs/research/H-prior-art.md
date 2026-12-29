# SPIKE H - Prior-art study: lessons for GalmaDesk

Date: 2026-12-29 (UTC). Author: spike agent H. Scope: concept study of open-source remote-desktop
projects plus six small experiments (P1-P6) that check the conclusions against Electron 45.8.2.

**Licence hygiene.** Nothing in this directory's `scripts/` or `probe-electron/` is copied from
the studied projects; it is original code written for this spike. `src-cache/` holds third-party
checkouts for reading only (RustDesk and rustdesk-server are AGPL-3.0, Chromium is BSD-style,
noVNC is MPL-2.0, Guacamole is Apache-2.0). Do not copy from `src-cache/` into GalmaDesk; delete
it when no longer needed (146 MB). Paths below are citations, not material to reuse.

**Evidence labels.** `[executed]` = I ran code here and saw it. `[read-source]` = read in the
cited file at the cited commit. `[issue]` = GitHub issue text/metadata via the search API.
`[inferred]` = my reasoning, not verified.

## 0. Sources

| Project | Commit / ref | How fetched |
|---|---|---|
| rustdesk/rustdesk | `c3ba6f9b8e82` (2026-12-28) | sparse shallow clone -> `src-cache/rustdesk` |
| rustdesk/rustdesk-server | `27dc6db47ff6` (2026-12-29) | shallow clone -> `src-cache/rustdesk-server` |
| rustdesk/hbb_common | `78120dc3807b` (2026-12-28) | shallow clone -> `src-cache/hbb_common` |
| chromium/chromium `remoting/` (Chrome Remote Desktop, "CRD") | `96ab0d696bbf` (2026-12-28) | sparse clone -> `src-cache/chromium-sparse` |
| novnc/noVNC `core/input/keyboard.js` | master, 2026-12-29 | raw file -> `src-cache/others/novnc_keyboard.js` |
| apache/guacamole-client `Keyboard.js` | main, 2026-12-29 | raw file -> `src-cache/others/guac_Keyboard.js` |
| RustDesk wiki FAQ | 2026-12-29 | raw file -> `src-cache/others/rustdesk_wiki_FAQ.md` |
| GitHub issues (rustdesk, rustdesk-server) | search API, 2026-12-29 | raw JSON -> `notes/issues/*.json` |

Not reachable from this session: `gh api repos/...` and github.com HTML for other repositories
(403 "access not enabled"), so issue **comments** were not read, only titles/bodies/counts, and
neko (m1k1o/neko) and other Electron/WebRTC projects were not studied.

Note on RustDesk's current layout (differs from older descriptions): the session protocol is in
`libs/base/protos/message.proto`, file transfer in `libs/base/src/fs.rs`, and RustDesk now has
its **own WebRTC transport** (`hbb_common/src/webrtc.rs`) with SDP offer/answer and ICE carried
in the rendezvous messages (`hbb_common/protos/rendezvous.proto`: `webrtc_sdp_offer`,
`webrtc_sdp_answer`, `IceCandidate`). That makes its recent security work directly relevant.

## 1. Experiments run here (all Linux/X11 under private `xvfb-run -a` displays)

Reproduce: `cd probe-electron && xvfb-run -a ./run2.sh es probe2_es` (same for run3/run4/run5);
probe 1: `env -u NODE_OPTIONS xvfb-run -a <probe>/node_modules/.bin/electron --no-sandbox main.js`.
Raw results: `probe-electron/probe*.json`. Electron 45.8.2 / Chrome 156.0.8078.159 / Node 24.24.0.

### P1 - keyboard web APIs in an Electron renderer (`probe.json`) `[executed]`
- Page loaded with `loadFile` (file:): `isSecureContext === true`, `navigator.keyboard` exists,
  `getLayoutMap()` returns 48 entries, `keyboard.lock([...])` resolves.
- `webContents.sendInputEvent` does **not** track modifier state: a synthetic `Control` keydown
  had `ctrlKey:false` and `location:0`. Synthetic input is not a faithful test of real keyboards.

### P2 - real X11 key events, Spanish layout, focus in a `<textarea>` (`probe2_es.json`) `[executed]`
`setxkbmap es`, keys injected by keycode with xdotool. Result typed into the textarea:
`añá'ü"@{[èaaa`.

| Keys pressed | keydown `code` / `key` | Notes |
|---|---|---|
| AC10 | `Semicolon` / `ñ` | `code` is the US-named physical position, `key` the character |
| Shift+2 | `Digit2` / `"` | |
| AltGr+2 | `AltRight`/`AltGraph`, then `Digit2` / `@` | `getModifierState('AltGraph')` true, `ctrlKey`/`altKey` false |
| AltGr+AC11, AltGr+AD11 | `Quote` / `{`, `BracketLeft` / `[` | |
| dead acute, then a | `Quote` / **`Process`** (keyCode 229), `KeyA` / **`Process`** | text arrives only as `compositionupdate "´"` -> `compositionend "á"`; keyup of the dead key reports `key:"Dead"` |
| dead acute, then space | same shape | composed text is `'` (X11 Compose); Windows would give `´` `[inferred]` |
| hold a 700 ms | 1 keydown + 2 keydown with `repeat:true`, 1 keyup | |
| Shift held, then window blur, then Shift released | keydown, `blur`, **no keyup ever** | stuck-modifier source |

`getLayoutMap()` under `es`: `Semicolon:"ñ"`, `BracketLeft:"`"`, `Backquote:"º"`, `Equal:"¡"`,
`Backslash:"ç"`, `Minus:"'"` - enough to tell `es` from `us` (`Semicolon:";"`).

### P3 - same keys, focus on a non-editable `<div tabindex=0>` (`probe3_es_noneditable.json`) `[executed]`
- Dead keys: keydown `key:"Dead"` then the **plain** letter (`a`, `u`, `e`). No composition
  events, so the composed character (á, ü, è) is never available to the page.
- Everything else as in P2 (`ñ`, `"`, `@`, `{`, `[`, `repeat`, no keyup after blur).

**Consequence:** `KeyboardEvent.code` is reliable in both configurations; composed *text* is only
obtainable through an editable element plus `beforeinput`/composition events.

### P4 - wheel events for X11 wheel clicks (`probe4_wheel.json`) `[executed]`
- One click of button 5/4 -> `WheelEvent` `deltaY = +120 / -120`, `deltaMode 0`, `wheelDeltaY = -120 / +120`.
- Buttons 7/6 -> `deltaX = +120 / -120`.
- Three fast clicks -> **two** events (`120`, then `240`): Chromium coalesces. Counting events
  as notches loses scroll distance.
- Shift+wheel stays vertical with `shiftKey:true`; Ctrl+wheel has `ctrlKey:true`.

### P5 - can the page receive Alt+Tab? (openbox window manager, `probe5_kblock.json`) `[executed]`

| Scenario | Tab keydown reached the page | After the shortcut |
|---|---|---|
| windowed, no lock | no | window blurred; page saw `keydown AltLeft` and **no keyup** |
| windowed + `navigator.keyboard.lock()` (resolves) | no | same |
| `BrowserWindow.setFullScreen(true)` + `keyboard.lock()` | no | same |
| `document.documentElement.requestFullscreen()` + `keyboard.lock()` | **yes** (`keydown Tab [alt]`, both keyups) | window kept focus |

So on X11 the Keyboard Lock API works in Electron only together with HTML fullscreen.
Windows and macOS were not tested.

### P6 - DTLS fingerprint known before any ICE gathering (`probe6_cert.json`) `[executed]`
- `RTCPeerConnection.generateCertificate({name:'ECDSA', namedCurve:'P-256'})` then
  `cert.getFingerprints()` returns one `sha-256` value; a connection created with
  `{certificates:[cert]}` puts the same value in the offer's `a=fingerprint:` line.
- The two differ in letter case (lower-case from the API, upper-case in SDP): compare
  case-insensitively.
- The offer returned by `createOffer()` contains 0 candidates and `iceGatheringState` is still
  `new`, so a side can sign or MAC its fingerprint before it reveals any address.

### Self-tested helper modules (original code, `env -u NODE_OPTIONS node scripts/<file>`) `[executed]`
- `scripts/coord_math.mjs` (10 tests): letterbox mapping, normalised coordinates, host clamping.
  Measured: sampling on pixel boundaries with `floor(nx * width)` at 1:1 lands on the wrong host
  pixel for 22 of 1920 columns (43/1366, 83/1440, 125/3440, 47/3840; 0 for 1280 and 2560);
  sampling at pixel centres (`+0.5`) is exact for all of them.
- `scripts/key_tracker.mjs` (11 tests): viewer-side pressed-key tracker (rules R1-R6 below).
- `scripts/host_guards.mjs` (7 tests): host-side held-key release, clipboard echo filter,
  attempt limiter.

Output of the three runs: `notes/selftests.txt`.

## 2. Keyboard (MUST)

### What the projects do
**RustDesk** `[read-source: src/keyboard.rs, src/server/input_service.rs, libs/base/protos/message.proto, wiki FAQ]`
- Three modes plus Auto. **Map** (default for peers >= 1.2.0): the viewer sends the physical key
  position, converted from its own OS code space to the host's (Windows scancode, Linux keycode,
  macOS virtual keycode, with a separate ISO/ANSI table for Mac). The host's layout decides the
  character. **Translate**: the viewer sends the characters its own layout produced as a text
  sequence; non-text keys and the numpad fall back to Map; dead keys and AltGr are consumed
  locally and never sent; Windows-to-Windows shortcuts send virtual-key + character. **Legacy**:
  control-key enum or character plus a modifier list (compatibility).
- Host side in Translate: releases Shift before typing a received character (the viewer already
  applied it), types by Unicode on Windows, by layout lookup on X11, and on Wayland types ASCII
  by keysym and pastes non-ASCII through the clipboard.
- Modifier sync: Legacy-mode key events and every mouse-down carry the viewer's modifier list;
  the host releases modifiers that are down locally but absent from the list (with an AltGr
  exception for Ctrl+Alt on Windows). Lock state (Caps/Num) travels with letter/numpad keys.
- Stuck keys: the viewer keeps a to-release table and replays releases on leave/blur (Alt gets an
  extra press+release because Alt+Tab leaves the host holding Alt); the host records every key
  it holds, a 10 s loop force-releases anything held longer than 360 s, and everything is
  released on disconnect and at exit.
- Reserved shortcuts: a global keyboard grab (OS-level hook) is active only while the pointer is
  inside a focused session window; X11 needs a debounce because grabbing itself causes
  enter/leave feedback. Ctrl+Alt+Del is a menu action; on Windows it needs `SendSAS` and the
  `SoftwareSASGeneration` policy, i.e. the installed service (`src/platform/windows.rs`).
- Timing: macOS needs a pause between injected key events (12 ms) or modifiers are missed.

**Chrome Remote Desktop** `[read-source: remoting/proto/event.proto, remoting/host/linux/input_injector_x11.cc, remoting/protocol/input_event_tracker.cc]`
- One mode: `KeyEvent{usb_keycode, pressed, caps_lock_state, num_lock_state}` (physical keys),
  plus a separate `TextEvent{text}` for soft keyboards / IME.
- X11 host: disables X auto-repeat for the whole session "to avoid triggering auto-repeat if
  network congestion delays the key-up"; a repeated key-down for a held key is injected as
  release+press; repeats of modifier keys are ignored; all held keys are released before a
  `TextEvent` is typed; lock states are forced to the client's before each non-lock key.
- `InputEventTracker.ReleaseAll()` releases keys, mouse buttons and touch points on
  disconnect/blur.

**noVNC / Guacamole** (browser keyboards, the closest match to capturing in Chromium) `[read-source]`
- Windows reports AltGr as a fake Ctrl followed by Alt within < 50 ms; both merge it into one AltGr.
- macOS delivers no key-up for keys pressed while Cmd is held: release them when Cmd goes up.
- macOS Caps Lock sends only a down (on) or only an up (off): treat as a tap.
- Windows drops the key-up of one Shift while the other Shift is still down; some Japanese IME
  keys never send a key-up.
- keyCode 229 means composition in progress: not a key.
- Release everything on blur; resync modifier state from the flags on later mouse events.
- Use the same identity for the release as for the press.

### Recommended design
1. **Wire format** (ordered reliable data channel `input`):
   `key {code, down, repeat?, caps?, num?}` where `code` is the W3C `KeyboardEvent.code` string;
   `text {s}`; `releaseAll {}`; `action {name}` for things that cannot be typed (Ctrl+Alt+Del,
   lock screen).
2. **Default mode "Physical"**: forward `code` for every keydown/keyup. The host main process
   maps `code` to the native key (Windows scancode with the extended flag, X11 keycode =
   evdev + 8, macOS virtual keycode) and injects a key event, never a character. Same layout on
   both sides (Spanish to Spanish, English to English) is then correct for dead keys, AltGr,
   shortcuts and games with no layout logic at all. P2/P3 show `code` is stable in every case.
3. **"Text" mode, selected automatically when layouts differ**: both sides exchange
   `navigator.keyboard.getLayoutMap()` (P1, P2); if the maps differ the viewer shows
   "distribución distinta" and switches to Text. In Text mode a printable keystroke with no
   Ctrl/Alt/Meta is sent as `text`, everything else stays physical. The host releases the
   session's held Shift/AltGr and types the string by Unicode injection.
   Text must come from a focused, visually hidden editable element using
   `beforeinput`/`compositionend` (P2), not from `keydown.key` (P3: dead keys never compose on a
   non-editable target; P2: `key` is `"Process"`). While `isComposing` or `key === "Process"`,
   send no physical key.
4. **Manual override** in the toolbar: Automático / Físico (1:1) / Texto.
5. **Stuck-key defence in depth** (tested in `scripts/key_tracker.mjs`, `scripts/host_guards.mjs`):
   - R1 track downs by `code`, forward an up only for a tracked key;
   - R2 `releaseAll()` on window blur, `visibilitychange`, leaving fullscreen, channel close
     (non-modifiers first, modifiers last);
   - R3 Windows AltGr: withhold a lone `ControlLeft` for ~40 ms and drop it if
     `AltRight`/`AltGraph` follows;
   - R4 macOS: when Meta goes up, release every tracked non-modifier;
   - R5 on every pointer event compare tracked modifiers with the event's flags and release
     the ones the OS says are up;
   - R6 forward auto-repeat with `repeat:true`.
   - Host: per-session held-key table, released on channel close, permission revoke, session end
     and process exit; plus an input heartbeat (viewer sends its held set every 1-2 s; host
     releases everything after ~5 s of silence). Prefer the heartbeat to a fixed hold limit:
     modifiers do not auto-repeat on every platform, so a time limit would break long Shift-drags.
6. **Auto-repeat on the host**: Windows/macOS inject each repeat as another key-down; on X11
   follow CRD (release+press for a repeat, never repeat modifiers) and decide in the native
   input spike whether to switch X auto-repeat off for the session.
7. **Reserved shortcuts**: windowed = they stay local, and the toolbar offers "Enviar
   Ctrl+Alt+Supr / Alt+Tab / Win / Alt+F4 / Impr Pant". Fullscreen = `requestFullscreen()` on
   the session element, then `navigator.keyboard.lock()` (P5). `BrowserWindow.setFullScreen`
   alone is not enough.
8. **Lock keys**: forward CapsLock as a physical key and attach `caps`/`num` from
   `getModifierState` to key events so the host can correct a mismatch before injecting.

### Pitfalls to test
- Spanish (es and latam), US, and mixed pairs: `ñ á ü ¿ ¡ @ # { } [ ] \ | ~ €`, AltGr+E/AltGr+5 for €.
- Alt+Tab away while holding Alt/Ctrl/Shift (P5: no keyup arrives); Win+L; closing the lid.
- Windows viewer AltGr to Linux/macOS host (must not arrive as Ctrl+Alt) and to a Windows host.
- Cmd-shortcuts from a Mac viewer (missing key-ups); Caps Lock from a Mac viewer.
- Fast typing on a macOS host (inter-event delay), Shift released right after a letter.
- Key repeat with 200 ms of added latency (runaway repeat on X11 hosts).
- Windows hosts with several input languages: the foreground window's layout, not the app's,
  decides what a scancode types.
- Ctrl+Alt+Del, UAC prompts and the lock screen on Windows: not reachable without a service.

## 3. Mouse and cursor (MUST)

### What the projects do
- **RustDesk** `[read-source: flutter/lib/models/input_model.dart, model.dart, src/server/input_service.rs]`:
  the viewer converts to absolute host pixels itself (canvas offset, scale, scroll, display
  origin), clamps to the display rectangle with a 5 px snap, treats Windows hosts specially so
  window snapping works at the last pixel, and nudges coordinates near the right/bottom edge
  when the view is scaled down. Cursor: shape messages cached by id and drawn locally; cursor
  shape, position and window focus are polled every 33 ms; optional "show remote cursor";
  a per-display `cursor_embedded` flag tells the viewer the cursor is already in the image. Relative mode exists for games (deltas clamped
  to +-10000, exit shortcut). Wheel: the viewer sends only the sign (+-1 per event, x2-x3 on fast
  bursts toward Mac hosts), the host multiplies by 120 on Windows; trackpad is a separate
  event type. Local-user priority: the host broadcasts cursor moves it did not cause (skipping
  the connection that injected within the last 300 ms); a viewer that receives one stops
  sending moves for 1000 ms and must then move 12 px to take control back. A host-side
  blocking variant exists but is disabled in source as buggy and adding latency.
- **CRD** `[read-source: event.proto, control.proto, protocol/fractional_input_filter.h, host/remote_input_filter.cc, input_injector_x11.cc]`:
  `MouseEvent` carries **fractional coordinates (0..1) plus a screen id**; the host scales them,
  clamps to that monitor and **discards** events whose screen id is unknown. One video track per
  display (`VideoTrackLayout` with position, size, DPI); "all" is an explicit request. Cursor
  shape is sent as BGRA + hotspot + DPI and drawn by the client; when the host detects local
  input it sends `HostCursorPosition` so the client draws the host's cursor instead. Local
  input blocks remote input for 2000 ms, with echo detection against the last 50 injected
  positions / 20 keys (1 px tolerance). Wheel: both pixels and ticks are sent; the X11 host
  accumulates pixels at 3/160 ticks per pixel and guarantees at least one tick per 500 ms of
  scrolling because pixels-per-notch differ by client OS.

### Recommended design
1. **Normalised coordinates + display id**, mapped on the host
   (`scripts/coord_math.mjs`): viewer computes the letterboxed video rectangle, samples the
   pointer at pixel centres, sends `(displayId, nx, ny)`; host clamps, maps into that display's
   bounds in its injector's unit, and drops events for a display that is not the one being
   shared. Every button event carries its own position.
2. **Buttons**: left/middle/right/back/forward; `setPointerCapture` on press so drags that leave
   the video still deliver move/up; release tracked buttons on blur and on channel close.
3. **Wheel**: send signed magnitude (`deltaX/deltaY`, pixel mode), not one unit per event (P4);
   host accumulates into notches (120 units = one notch on X11 here) with remainder, clamps per
   message, and emits at least one notch for the first event of a gesture. Register the wheel
   listener with `{passive:false}` and `preventDefault()` so Ctrl+wheel does not zoom the app.
4. **Cursor, v1**: keep the cursor embedded in the captured video and keep a small local pointer
   visible over the view so the user has immediate feedback. Shape sync needs native code per
   OS: electron.d.ts 45.8.2 offers only `screen.getCursorScreenPoint()` and the page-level
   `cursor-changed` event, no system-cursor image `[read-docs]`. Schedule it for v2 and reserve
   `cursorShape {id, w, h, hotX, hotY, png}` and `cursorPos {displayId, nx, ny}` messages now.
5. **Local user wins**: host polls `screen.getCursorScreenPoint()`; a position that differs from
   the last injected one with no recent injection means the local user is moving; pause remote
   pointer injection for 1-2 s and tell the viewer. No native hook needed.
6. **Multi-monitor v1**: one display at a time, switcher in the toolbar, switch with
   `RTCRtpSender.replaceTrack`; "all monitors" later as one track per display.
7. **Relative mode** (Pointer Lock + `movementX/Y`): v2; reserve `moveRel {dx, dy}`, clamp deltas.

### Pitfalls to test
- Viewer window on a 150 % monitor, host at 100 %, and the reverse; host with mixed-DPI monitors.
- Secondary monitor left of / above the primary (negative origin); monitor unplugged mid-session.
- Click exactly on the last row/column (window snapping, taskbar corner) and at 4K shown in a
  small window.
- Drag that ends outside the video; button held while the window loses focus.
- Fast wheel spin (coalesced events), trackpad two-finger scroll and pinch, horizontal wheel,
  Shift+wheel, "natural scrolling" on a Mac viewer.
- Switching display while moving the mouse (stale events must not click on the other monitor).
- Host user moving the mouse during control.

## 4. Session security and permissions UX (MUST)

### What the projects do
**RustDesk** `[read-source: src/server/connection.rs, src/ui_cm_interface.rs, hbb_common/src/password_security.rs, src/auth_2fa.rs, src/client.rs]`
- Approve modes: password, click, or both. Passwords: one-time (default length 6, rotated after
  10 consecutive wrong tries) and/or permanent (stored as a salted hash; an older plaintext
  storage format is still accepted).
- Password proof is challenge-response inside the encrypted stream: host sends salt +
  per-connection challenge, viewer answers `SHA256(SHA256(password+salt)+challenge)`, compared
  in constant time. It is **not a PAKE**: whoever sees the exchange can test guesses offline.
- Throttling by source address: more than 6 failures in one minute -> "try 1 minute later";
  more than 30 -> "Too many wrong attempts"; IPv6 /64, /56, /48 prefixes have their own
  budgets (60/80/100). Before authorisation: at most 64 connections in total and 16 per
  address, 180 s to authorise, 128 KiB per message. A reconnect of the same session within 30 s
  is accepted without a new password or 2FA prompt. WebRTC offers arrive before any authentication, so concurrent answerers
  are capped at 16 and pending ICE candidates at 64 per session.
- Connection-manager window on the host lists each session (peer id, name, type) with live
  toggles: keyboard, clipboard, audio, file, restart, recording, block input, privacy mode;
  the host enforces them and tells the viewer (`PermissionInfo`). A wrong-password attempt
  still appears there.
- Optional TOTP 2FA, "trust this device" tokens, IP allow-list, ID allow-list, lock after
  session end, privacy mode, block local input.
- Identity: the rendezvous server signs `(id, public key)` with its own key; viewers that have
  the server's public key verify that, then the host signs `(id, ephemeral key, DTLS
  fingerprint)` with its identity key. For WebRTC a fingerprint mismatch **fails closed**. The
  trust root is the server key, so the server operator can substitute keys.

**CRD** `[read-source: protocol/spake2_authenticator.cc, protocol/pairing_registry.h, host/pin_hash.cc, host/it2me/*, host/host_secret.cc]`
- PIN is stored as a hash keyed by the host id (format tag `hmac:`), not in clear.
  Authentication is **SPAKE2**; the confirmation hash covers the role ("host"/"client") and
  both peer ids, and the host's certificate travels in the same exchange.
- "Paired" clients get a random per-client secret that replaces the PIN in the same PAKE.
- Attended support: access code = server-issued support id + 5 random digits, limited lifetime;
  the 5th failed attempt disconnects the host; the confirmation dialog names the remote user,
  can disable its buttons, and after 1 minute without an answer closes as "not accepted".

**Issues** `[issue]`: #1675 / #3668 (scam abuse, led to a warning dialog); #2680 (a connected
controller could operate the host's own RustDesk window and change settings it had no
permission for); rustdesk-server #123, #344, #678 (key misconfiguration ending in unencrypted
sessions or unexplained "key mismatch").

### Recommended design
1. **Accept dialog** (native window owned by the host main process, always on top): viewer's
   ID, viewer's self-declared name marked as unverified, "dispositivo conocido / primera vez",
   a short verification code derived from both DTLS fingerprints, the requested permissions
   as checkboxes, a one-line scam warning, **Rechazar** as default button, Accept disabled for
   the first 2 s, auto-reject after 60 s, one pending request at a time.
2. **Remote input must never drive GalmaDesk's own privileged UI** (lesson of #2680): before
   injecting, the host drops pointer events that fall inside any GalmaDesk window and key
   events while a GalmaDesk window has focus; accept/permission/password windows additionally
   use `setContentProtection(true)` (Windows and macOS only `[read-docs: electron.d.ts]`), which
   also keeps them out of the captured video.
3. **Permissions** enforced in the host main process, switchable during the session from an
   always-visible session panel with a one-click "Desconectar": input, clipboard (each
   direction), file transfer, audio. The viewer is told and greys out its controls.
4. **Unattended access**: off by default; permanent password stored only as a PAKE verifier;
   optional one-time code shown on the host. Run the PAKE **before** creating the
   RTCPeerConnection, through the signaling relay, and use its session key to MAC both DTLS
   fingerprints, both device IDs and the role. That gives authentication plus channel binding
   even on first contact, and a caller who merely knows the ID learns no IP address and costs
   the host no WebRTC resources. P6 shows the fingerprint is available early enough
   (`generateCertificate()` + `getFingerprints()`).
5. **Throttle** (tested `AttemptLimiter`): per viewer ID *and* one global bucket per host,
   because IDs are cheap to mint: 5 failures per minute, lock unattended access for 30 minutes
   after 20, rotate the one-time code after 10, notify the local user.
6. **Identity**: the 9-digit ID is an alias; the key is the identity. Pin ID -> key on both
   sides on first use, block with a loud warning when a pinned key changes, and show the
   verification code so two people can compare it by voice. Never fall back to an
   unauthenticated or unencrypted mode: fail closed with an actionable message.
7. **Not in v1, by principle**: privacy mode (blanked host screen) and blocking local input
   contradict "sessions are always visible"; offer "bloquear al terminar" for unattended
   sessions instead.
8. Allow-list of viewer IDs and "recordar este dispositivo" as explicit, default-off options.

### What the servers can see
- RustDesk rendezvous: IDs, public keys, addresses, presence, who asks for whom, and (now) SDP.
  Relay: ciphertext, sizes, timing. `[read-source]`
- GalmaDesk signaling `[inferred]`: device IDs, public keys, client addresses, presence, pairing
  metadata and, unless hidden, SDP with ICE candidates (private and public addresses). TURN:
  ciphertext and volume. Neither sees media or data as long as fingerprints are authenticated
  end to end (item 4/6). Treat ICE candidates as personal data: exchange them only after
  accept or after the PAKE succeeds.

### Pitfalls to test
- Accept dialog while a session is active (second viewer); request flood from one ID and from
  many IDs; dialog timeout; double click on a button that just appeared.
- Wrong password loops; lock-out and its recovery; one-time code rotation.
- Substituted key / substituted fingerprint in signaling must abort the session.
- Permission switched off mid-drag and mid-transfer (release buttons/keys, stop the stream).
- Every message before authorisation: size cap, schema check, state-machine check.

## 5. ID / rendezvous server (MUST)

### What rustdesk-server does `[read-source: src/rendezvous_server.rs, src/peer.rs, src/database.rs, src/relay_server.rs; client: src/rendezvous_mediator.rs, hbb_common/src/config.rs]`
- Client chooses its ID (derived from the MAC address, random on mobile); server enforces
  uniqueness. `RegisterPk{id, uuid, pk}` binds ID to machine uuid + public key: unknown uuid for
  an existing ID -> `UUID_MISMATCH`; same uuid but both address and key changed -> refused.
- Persisted (sqlite `peer`): guid, id, uuid, pk, created_at, user, status, note, info (last IP).
  Live address and last-registration time are memory only.
- Heartbeat: client re-registers every 15 s; a peer counts as online if seen within 30 s.
- Online query: a list of IDs in, a bitmask out, from memory only (sized for 5000 IDs).
- NAT: UDP hole punching with a NAT-type test, local-address exchange when both sit behind the
  same public address, TCP fallback, relay for symmetric NAT or on request, IPv6, and now ICE.
- Abuse limits: 30 key registrations per address per 60 s; 300 distinct IDs per address per
  day; more than 2 registrations of one ID in 6 s -> `TOO_FREQUENT`; ID length 6-253; 64 KB
  message cap; punch requests de-duplicated for 60 s; UDP punch/relay messages are no longer
  answered. Relay: pairs two sockets by a random id, per-connection and total bandwidth
  limits, address block lists.
- Issues `[issue]`: rustdesk-server #670 (unauthenticated UDP request used for
  reflection/amplification, 150k requests/hour on one self-hosted server), #675 (elapsed
  milliseconds narrowed to 32 bits: peers offline for 24.9-49.7 days reported online),
  #123 / #344 (access key not enforced on every path).

### Lessons for a small WebSocket signaling server
1. **WebSocket over TLS only.** No UDP endpoint, nothing to reflect.
2. **Registration** = proof of key possession: client sends its Ed25519 public key, server sends
   a random nonce, client signs `"galmadesk-register-v1" || nonce`. The **server assigns** a
   random 9-digit ID bound to that key (unique index). Persist only `id, pubkey, created_at,
   last_seen`.
3. **One live socket per key**; a new one replaces the old with a distinct close code.
4. **Presence** = the socket: ping every 15-20 s, offline after two missed pongs or on close.
   Monotonic clock, no narrowed integers (#675).
5. **Presence is not public**: no bulk online query for arbitrary IDs; a connect attempt answers
   "no disponible" for both unknown and offline; rate-limit connect attempts per socket and per
   address.
6. **Relay opaque, bounded envelopes** between exactly two paired sockets for a limited setup
   window (e.g. 120 s, <= 200 messages, <= 64 KiB each); the server never parses SDP.
7. **Order of operations**: connect request -> accept (or PAKE) -> only then SDP/ICE.
8. **Limits everywhere**: `maxPayload` 64 KiB (the `ws` 8.23.4 default is 100 MiB; its
   `perMessageDeflate` default is already `false` - keep it so) `[read-source: ws-8.23.4
   lib/websocket-server.js]`, handshake deadline
   for unauthenticated sockets, per-address socket cap and registration rate, per-socket token
   bucket, drop sockets whose `bufferedAmount` keeps growing, optional server access key
   enforced on **every** message type.
9. **TURN**: coturn with time-limited credentials derived from a shared secret, issued by the
   signaling server only to an accepted pair; deny relaying to private ranges; quotas. Show
   "directa / retransmitida" in the UI and offer relay-only as a "hide my IP" option.

### Pitfalls to test
- Two clients with the same key; reconnect storm after server restart (jittered backoff).
- Laptop sleep/wake and network change (stale presence, replaced socket).
- Envelope flood, oversized message, message for a peer that is not paired.
- Enumeration: scanning IDs must be slow and uninformative.

## 6. Clipboard, file transfer, chat, audio (SHOULD)

**Clipboard**
- RustDesk `[read-source: src/clipboard.rs]`: text, RTF, HTML, images, files (separate service);
  checks every 333 ms; marks its own writes with a private clipboard format so they are not
  sent back; waits for Windows OLE copies to settle; retries a busy clipboard; decompressed
  size limit 544 MiB per message; skips empty text.
- CRD `[read-source: protocol/clipboard_echo_filter.cc, clipboard_filter.cc]`: MIME type + bytes;
  echo filter compares with the last item received from the other side; optional max size.
- **GalmaDesk v1**: plain text only; main process polls `clipboard.readText()` (300-500 ms)
  only while a session with that permission is active; echo suppression by content digest
  (`ClipboardEcho`, tested); 1 MiB cap with a visible "demasiado grande" notice; each direction
  has its own toggle; do not send what was already on the clipboard when the session starts.
- Pitfalls: ping-pong between two sessions, CRLF/LF differences defeating the digest, clipboard
  busy on Windows, password managers, very large copies, Wayland focus rules.

**File transfer**
- RustDesk `[read-source: libs/base/src/fs.rs, message.proto]`: per-file jobs; 128 KiB blocks,
  optionally compressed (skipped for already-compressed extensions); receiver writes
  `<name>.download` plus a `.digest` sidecar (size + mtime) and renames at the end; resume by
  block offset when the sidecar matches; overwrite needs confirmation (identical = same size
  and mtime in seconds); folders, empty folders, hidden files; names validated against
  traversal, absolute/UNC paths and symlinked components; unreadable files are skipped and
  reported. No content hash. Issue #3508: overwrite confirmation behaved unexpectedly.
- CRD `[read-source: proto/file_transfer.proto, host/file_transfer/file_transfer_message_handler.cc]`:
  one data channel per transfer; `Metadata{filename,size}` -> `Data` (8 KiB) -> `End` ->
  receiver `Success`, or a typed `Error` from either side; receivers must not trust the
  announced size.
- **GalmaDesk v1**: one ordered reliable data channel per transfer; `meta {name, size, mtime}`,
  16 KiB chunks with `bufferedAmountLowThreshold` back-pressure, `end {sha256}`, receiver
  `ok`/`error`; write to a temporary name and rename at the end; never overwrite (auto
  "nombre (1).ext"); sanitise names (separators, `..`, reserved Windows names, trailing dots);
  stream from disk, never buffer the file; cancel from either side; both directions gated by
  permission. Resume and folders: v2.
- Pitfalls: channel closed mid-file, disk full, 0-byte file, 4 GB+ file, Unicode/NFD names,
  1000 small files, permission revoked mid-transfer.

**Chat**: RustDesk has a plain `ChatMessage{text}` shown in the session and on the host panel.
GalmaDesk: text only, rendered as text (never HTML), length and rate capped.

**Audio**: RustDesk streams host audio (Opus) with a disable option; open issues #534 (latency
keeps growing) and #3762 (no sound). GalmaDesk: optional, off by default, as a WebRTC audio
track so the jitter buffer bounds latency; platform support is for the capture spike.

## 7. Quality and latency controls (SHOULD)

- RustDesk `[read-source: src/server/video_qos.rs, message.proto]`: presets Low / Balanced / Best
  plus custom quality and custom FPS; default 30 fps (range 1-120), every viewer starts at 15
  and ramps; delay probes with a 150 ms threshold drive bitrate first, frame rate second; with
  several viewers the stream follows the slowest; codec preference Auto/VP8/VP9/AV1/H264/H265.
- CRD `[read-source: base/constants.h, protocol/webrtc_transport.cc, control.proto]`: target 30
  fps, WebRTC bandwidth estimation, client-preferred min/max bitrate, 100 Mbps ceiling, lower
  cap when relayed, ICE restart and renegotiation on request without re-authentication.
- **GalmaDesk** `[inferred - numbers need measuring in the media spike]`: let WebRTC congestion
  control adapt; `track.contentHint = 'detail'` and `degradationPreference =
  'maintain-resolution'`; three presets through `RTCRtpSender.setParameters`
  (Nítido / Equilibrado / Fluido-conexión lenta: maxBitrate, maxFramerate,
  scaleResolutionDownBy); lower cap when the path is relayed; software codec by default; a
  stats line (fps, bitrate, RTT, codec, directa/retransmitida) from `getStats()`; a first-frame
  watchdog that explains instead of showing black; `restartIce()` on network change.

## 8. Most common user-facing problems `[issue]`

Keyword hit counts in rustdesk/rustdesk issues (search API `total_count`, 2026-12-29; keyword
matches, not a classification): wayland 391, clipboard 189, file transfer 174, login screen
154, black screen 147, keyboard layout 126, UAC 69, multi monitor 60, stuck key 44,
scroll wheel 34, dead key 19, AltGr 14.

| Problem (examples) | Likely cause (issue text and source comments; partly inferred) | Day-one answer |
|---|---|---|
| Black screen / "waiting for image" (#5609 open, 88 comments; #222, #230, #4533) | no capturable display (headless, sleeping, lock/login screen), missing OS permission, hardware codec trouble (#3434 "hwcodecs slow") | permission checklist at start; keep display awake during a session; software codec default; first-frame watchdog with a cause |
| Wayland (#56, 134 comments; #6116; #15601 open) | capture and input need portals; coordinate spaces differ per compositor | state the support matrix; detect the session type and say so; do not pretend |
| UAC / login screen / Ctrl+Alt+Del (#70, #1244, #3928) | secure desktop and elevated windows are unreachable from a user process | document as a v1 limit; "send" menu; privileged helper on the roadmap |
| Wrong characters (#406 "cannot type {} and \|", 107 comments; **#1892 Spanish accents typed as `'a'e'i'o'u`**; #1371, #793) | character-based modes break on AltGr and dead keys across layouts | physical mode by default, automatic text mode on mismatch (section 2) |
| Sticky modifiers (#14447; #16869 open) | key-up lost on focus change or under rapid shortcuts | tracker + host held-key table + heartbeat (section 2) |
| Click offset, multi-monitor (#10173 open; #16139; #13831; #14267 open) | viewer-side pixel math across DPI and monitor layouts | normalised coordinates mapped on the host (section 3) |
| Scroll (#1474 too fast on Mac; #2655 open; #17756 open Shift+wheel) | per-OS wheel units and special cases | send magnitude, accumulate on host (section 3) |
| Reconnect loses state (#5864) | re-login after a network blip | ICE restart within the same authorised session |
| Scams (#1675, #3668) | social engineering | warning in the accept dialog, visible session panel, unattended access off by default |
| Remote user changes host settings (#2680) | input reaches the app's own window | never inject into GalmaDesk windows |

## 9. Open questions

Keyboard
1. Keyboard Lock on **Windows and macOS** in Electron 45: does HTML fullscreen +
   `navigator.keyboard.lock()` deliver the Win key, Alt+Tab, Cmd+Tab? (P5 is X11 only.)
2. `getLayoutMap()` on Windows/macOS: does it follow a layout switch at run time, and what does
   it report on a Windows host where each window can have its own input language?
3. Dead-key and IME event shape on Windows and macOS (P2/P3 are X11 only).
4. Hidden editable sink for Text mode: which keys must get `preventDefault()` (shortcuts, Tab,
   arrows) without suppressing `beforeinput`/composition for printable keys? Needs a prototype.
5. Windows host: is injecting only Right Alt (scancode E0 38) treated as AltGr on layouts that
   have it, as it is for hardware?
6. X11 host auto-repeat: switch it off for the session like CRD (affects the local user too) or
   handle repeats another way?

Mouse
7. Wheel units from real devices on Windows and macOS viewers (P4 measured X11 only), trackpad
   momentum, pinch.
8. Mapping between `desktopCapturer` sources, `screen.getAllDisplays()` and the injector's
   coordinate unit on mixed-DPI Windows and on macOS.
9. Can screen capture exclude the cursor (needed before drawing a synced cursor shape locally)?
10. Is polling `screen.getCursorScreenPoint()` accurate enough to detect the local user? RustDesk
    switched its host-side variant off for false positives and latency. electron.d.ts 45.8.2
    `[read-docs]`: the value is a DIP point, not physical pixels, and the call is "not supported
    on Wayland".

Security / server
11. Dropping input aimed at GalmaDesk's own windows needs "topmost window at this point", not
    just window bounds; how to get that per OS? `setContentProtection` is `@platform darwin,win32`
    in electron.d.ts 45.8.2 `[read-docs]`, so Linux has no equivalent.
12. PAKE through signaling before ICE: which library/handshake, how the session key MACs the
    fingerprints, and how many round trips it adds.
13. Presence privacy versus a helpful "ID no existe" message.
14. TURN credential lifetime versus long sessions.
15. During the Electron probes the proxy rejected connections to `www.google.com` and
    `redirector.gvt1.com`; other agents were running, so attribution to these runs is likely but
    not proven. Check what a packaged GalmaDesk contacts at start-up and switch it off.

Coverage gaps of this study
16. Issue comments could not be read (API/HTML blocked); causes in section 8 rest on issue
    bodies, titles and source comments.
17. neko and other Electron/WebRTC remote desktops were not studied.
18. Quality presets in section 7 are not measured.

## 10. Files
- `REPORT.md` - this file.
- `scripts/coord_math.mjs`, `scripts/key_tracker.mjs`, `scripts/host_guards.mjs` - original,
  self-testing reference modules.
- `scripts/issue_search.sh`, `scripts/issue_summary.py`, `scripts/issue_body.py` - issue queries.
- `probe-electron/` - probes P1-P5 (`main*.js`, `index*.html`, `run*.sh`) and their raw results.
- `notes/issues/*.json` - raw issue search results; `notes/selftests.txt` - self-test output.
- `src-cache/` - third-party sources for reading only.
