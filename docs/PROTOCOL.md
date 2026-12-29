# GalmaDesk protocol, version 1

This document is normative. It describes exactly what `src/shared/protocol.ts` (message schemas),
`src/shared/constants.ts` (every number) and `src/core/*` (cryptography) implement. When this text
and those files disagree, the files are right and this text gets fixed in the same change.

Five layers:

| # | Layer | Carried by | Schemas |
|---|---|---|---|
| 1 | Signaling | WebSocket, app ⇄ server | `ClientToServerSchema`, `ServerToClientSchema` |
| 2 | Peer handshake | `relay` frames of layer 1, viewer ⇄ host | `PeerMessageSchema` |
| 3 | Control channel | WebRTC data channel `control` | `HostControlMessageSchema`, `ViewerControlMessageSchema` |
| 4 | Input channel | WebRTC data channel `input`, viewer → host | `InputMessageSchema` |
| 5 | File channels | WebRTC data channels `f:<id>` | binary frames + `FileAckFrameSchema` |

The signaling server is **untrusted**: it learns who talks to whom and when, and it can refuse
service, but it cannot read or alter a session without being detected (section 2).

## 0. Conventions

- **Version.** `PROTOCOL_VERSION = 1`. It appears as `v` in `hello`, `register`, `connect-request`
  and in the control `hello`s. A peer that receives another value refuses (`error{version}`,
  `reject{version}`, `bye{protocol-error}`).
- **JSON.** Every message is one JSON object with a string discriminant `t`. Objects are *strict*:
  an unknown key, a missing key, a wrong type or an out-of-range value makes the whole message
  invalid. Optional fields are either present with a value or absent (never `null`/`undefined`
  unless the schema says `nullable`). All strings and arrays are bounded.
- **Binary values** are base64url without padding, canonical (exactly one encoding per byte
  string; `isCanonicalB64u`, the decoder is `fromB64u` in `src/core/encoding.ts`). Sizes below are
  in bytes before encoding.
- **Device id.** Nine decimal digits, the first not zero (`/^[1-9][0-9]{8}$/`), displayed grouped
  `123 456 789`. It is a locator assigned by one signaling server, not an identity.
- **Identity.** One Ed25519 key pair per device. `pub` is the raw 32-byte public key. The
  *fingerprint* shown to users is `fingerprint(pub)` from `src/core/identity.ts` (5 groups of 4
  characters).
- **Signed and hashed inputs** are always `encodeFields(label, fields)`:
  `u32(len(label)) ‖ label ‖ u32(count) ‖ ( u32(len(field)) ‖ field )*`, big-endian; strings are
  UTF-8 (NFC), numbers are u64. Labels are `GalmaDesk/v1/<purpose>`.
- **Server name.** `host[:port]` of the signaling URL the client dials, lower case, default port
  omitted — `serverNameFromUrl(url)`, i.e. `URL.host`. Example: `wss://Signal.Example.org/ws` →
  `signal.example.org`; `ws://192.168.1.20:42562/ws` → `192.168.1.20:42562`.
- **Time.** Timeouts are measured with monotonic clocks. Timestamps inside messages (`ts`,
  `mtime`) are milliseconds since the Unix epoch on the sender's clock and are informational.

## 1. Signaling

### 1.1 Transport

WebSocket endpoint `GET /ws` (`SIGNALING_PATH`; a reverse proxy may publish it under another
path), default port **42562**, text frames only, one JSON message per frame, at most
`SIGNALING_MAX_FRAME_BYTES` = 65 536 bytes (larger frames close the socket with 1009),
`perMessageDeflate` off. `GET /health` answers `200` with a JSON object whose `status` is `"ok"`
(`503` and `"draining"` while shutting down), for monitoring.

No browser may talk to the signaling server: a WebSocket upgrade that carries an `Origin` header is
refused with HTTP `403`. GalmaDesk clients connect from the main process with Node's `ws`, which
sends none; they must not add one.

### 1.2 Messages

Client → server:

| `t` | Fields | Meaning |
|---|---|---|
| `register` | `v`, `pub` (32), `serverName`, `sig` (64), `appVersion`, `platform` | Proves possession of the identity key, bound to this server and connection |
| `ping` | — | Keep-alive; answered by `pong` |
| `presence-sub` | `ids`: device ids, at most 500 | **Replaces** the set of ids whose presence the client wants |
| `ice-refresh` | — | Asks for fresh ICE servers; answered by `ice` |
| `relay` | `to`, `sid` (16), `msg` | Forwards `msg` to the device `to` |

Server → client:

| `t` | Fields | Meaning |
|---|---|---|
| `hello` | `v`, `serverNonce` (32), `serverVersion` | First frame of every connection |
| `registered` | `id`, `iceServers`, `iceTtlSec` | Registration accepted; `id` is this device's id on this server |
| `replaced` | — | Another connection registered with the same key; the socket is then closed with 4001 |
| `pong` | — | |
| `presence` | `id`, `online` | State of a subscribed id |
| `ice` | `iceServers`, `iceTtlSec` | Answer to `ice-refresh` |
| `relay` | `from`, `fromPub` (32), `sid`, `msg` | A message relayed from device `from` |
| `relay-error` | `sid`, `code` | A `relay` of this client was not delivered |
| `error` | `code`, `retryAfterMs?` | See 1.7 |

`appVersion` / `serverVersion`: `[0-9A-Za-z.+-]{1,32}`. `platform`: `win32 | darwin | linux`.
`iceServers`: at most 8 objects `{ urls: [1..4 strings stun:|stuns:|turn:|turns:], username?, credential? }`
(structurally `RTCIceServer`). `msg` is any JSON object with a string `t` (1..32 characters); the
server does not look further into it.

### 1.3 Registration

1. The server sends `hello{v:1, serverNonce, serverVersion}` with 32 fresh random bytes.
2. The client answers within `SIGNALING_REGISTER_TIMEOUT_MS` (10 s, else close 4002) with
   `register`, where
   `sig = Ed25519(encodeFields('GalmaDesk/v1/register', [serverName, serverNonce, pub]))`
   (`serverName` as a string, the other two as raw bytes).
3. The server checks, in this order:
   `v` = 1 (else `error{version}`, close 1008); `serverName` equals one of its configured public
   names, or — when none is configured — the `Host` header of the upgrade request, lower case
   (else `error{bad-server-name}`, close 1008); the signature (else `error{bad-signature}`,
   close 1008); the per-IP limits (else `error{rate-limited, retryAfterMs}`, close 1013).
4. A key seen for the first time gets a **random** unused id; the pair (pub → id) is persistent,
   so a device keeps its id on that server. The server answers `registered{id, iceServers, iceTtlSec}`.
5. One live connection per key: an older connection of the same key receives `replaced` and is
   closed with 4001.

Binding the signature to the per-connection nonce means a registration cannot be replayed. Binding
it to `serverName` means it cannot be forwarded by one server to impersonate the device on another
server — **provided that other server has configured public names**. A server without configured
names accepts whatever `Host` the connection carries, so it offers no such protection; that is the
intended behaviour of the LAN server embedded in the app (devices dial it by address or by host
name), and the standalone server logs a warning at start when it runs that way.

Before `registered`, a connection may only send `register` and `ping`; anything else is answered
with `error{bad-message}` and the connection is closed with 1008.

### 1.4 Relay

`relay{to, sid, msg}` from a registered client is forwarded to the live connection of `to` as
`relay{from, fromPub, sid, msg}`, where `from` / `fromPub` are the sender's registered id and key.
The server keeps no session state: `sid` is opaque to it and only echoed in errors. `from` and
`fromPub` are assertions of the server; peers use them for routing and consistency checks only
(section 2), never as proof.

`relay-error{sid, code}` goes back to the sender when the message was not forwarded:

| `code` | When |
|---|---|
| `offline` | `to` is not connected — or does not exist (the two cases are indistinguishable on purpose) |
| `rate-limited` | The sender exceeded the `connect-request` limits (10 per minute, 60 per hour per sender; the server reads `msg.t` for this and nothing else) |
| `too-large` | The forwarded frame would exceed 65 536 bytes |
| `invalid` | `to` is the sender's own id |
| `busy` | More than 256 KiB are queued towards `to` |

Clients keep their `relay` frames at most `SIGNALING_MAX_FRAME_BYTES − SIGNALING_RELAY_HEADROOM_BYTES`
(65 280) bytes long, measured on the encoded frame.

### 1.5 Presence

`presence-sub{ids}` replaces the client's subscription set (at most 500 ids). Right after it the
server sends `presence{id, online:true}` for every subscribed id that is connected; nothing is sent
for the others. From then on it sends `presence{id, online}` whenever a subscribed id connects or
disconnects. Unknown and offline ids look the same. There is no bulk query. A client treats every
subscribed id as offline until told otherwise, and as *unknown* while it is itself not registered.

Subscriptions are rate limited so that presence cannot be used to find out which ids exist: at
most `SERVER_LIMITS.presenceSubsPerMinute` (6) `presence-sub` frames per connection and minute, and
at most `SERVER_LIMITS.presenceNewIdsPerHour` (2000) ids per hour that the identity never subscribed
to before — counted per identity and, separately, per client address (ids subscribed before cost
nothing, also after a reconnect). A `presence-sub` over either limit is answered with
`error{rate-limited, retryAfterMs}`, changes nothing, and the previous subscription set stays in
force.

### 1.6 ICE servers

`iceServers` come from the server's configuration (`--stun`, `--turn`); there is no default
third-party server. TURN entries carry time-limited credentials of the coturn REST scheme:
`username = "<unix expiry>:<device id>"`, `credential = base64(HMAC-SHA1(shared secret, username))`,
valid for `iceTtlSec` seconds (default 3600; `0` when the list has no credentials). A client that
needs servers when less than `ICE_REFRESH_MARGIN_SEC` (300 s) of validity remain sends `ice-refresh`
and uses the `ice` answer.

### 1.7 Limits, errors, close codes

Server defaults (`SERVER_LIMITS`, all configurable): 20 connections per IP; 10 new identities per
IP per hour; per connection a token bucket of 60 messages refilled at 20/s; the presence limits of
1.5; relay refused with
`busy` above 256 KiB queued on the target; a connection with more than 2 MiB queued is terminated;
the server sends a WebSocket ping every 25 s and terminates a connection that did not answer the
previous one; behind proxies the client address is taken from `X-Forwarded-For` according to
`trustedProxyHops`. A frame that exceeds the message budget is dropped unread and reported with
`error{rate-limited, retryAfterMs}` (at most once per second).

`error{code}`:

| `code` | Meaning | Connection |
|---|---|---|
| `bad-message` | Not JSON, binary frame, schema violation, or not allowed before registration | Stays open; closed with 1008 after 10 invalid frames (at once before registration) |
| `bad-signature` | Registration signature invalid | Closed 1008 |
| `bad-server-name` | `serverName` is not a name of this server | Closed 1008 |
| `version` | Unsupported `v` | Closed 1008 |
| `rate-limited` | A frame was dropped (message budget), a `presence-sub` was refused (1.5), or registration was refused (new identities per IP); `retryAfterMs` says when to retry | Stays open (closed 1013 for registration) |
| `internal` | Server fault | Stays open |

Close codes (`WS_CLOSE`): 1001 server shutting down, 1008 policy, 1009 frame too big, 1013 try
again later, 4001 replaced, 4002 registration timeout.

Server logs are structured and never contain message contents, only types, ids and sizes.

### 1.8 Client behaviour

- Keep-alive: `ping` every `SIGNALING_PING_INTERVAL_MS` (25 s); if no frame arrives within
  `SIGNALING_PONG_TIMEOUT_MS` (10 s) of a `ping` the socket is considered dead.
- Reconnect after a network failure, 1001 or 1013: delay
  `min(30 s, 1 s · 2^attempt) · random(0.5 … 1)`, attempt counter reset after a successful
  registration.
- After `replaced` / 4001: no automatic reconnect for `SIGNALING_REPLACED_BACKOFF_MS` (60 s).
- After `error{bad-server-name | bad-signature | version}`: no automatic reconnect until the
  configuration changes or the user asks.
- After every registration the client re-sends its `presence-sub`. Otherwise it sends one only when
  the set of ids really changed, debounced by at least 2 s (limits of 1.5).
- `server:test` (probe): connect, wait for a valid `hello` with `v` = 1, close; never registers.
  Budget `SIGNALING_PROBE_TIMEOUT_MS` (8 s).

## 2. Peer handshake

All messages of this section travel as `msg` inside `relay` frames. Every exchange between a viewer
and a host is identified by `sid`: 16 random bytes chosen by the viewer for each connection attempt.

Roles: the **viewer** wants to see and control; the **host** is the controlled device. Notation:
`V→H` means sent by the viewer.

### 2.1 Messages

| `t` | Dir | Fields |
|---|---|---|
| `connect-request` | V→H | `v`, `viewerId`, `hostId`, `viewerPub` (32), `commitV` (32), `want`, `viewerName`, `platform`, `appVersion` |
| `connect-ack` | H→V | `hostPub` (32), `nonceH` (32), `authModes`, `hostName`, `platform`, `appVersion` |
| `connect-open` | V→H | `nonceV` (32), `sigV` (64) |
| `connect-auth` | H→V | `sigH` (64), `timeoutSec` (1..600), `dialog` (boolean) |
| `auth-start` | V→H | `A` (384) |
| `auth-challenge` | H→V | `salt` (8..64), `kdf` `{N, r, p}`, `B` (384) |
| `auth-proof` | V→H | `M1` (32) |
| `auth-failed` | H→V | `attemptsLeft` (0..100), `retryAfterSec` (0..86 400) |
| `accept` | H→V | `mode`, `permissions` `{control, clipboard, files}`, `M2` (32) exactly when `mode` = `password` |
| `reject` | H→V | `reason` (2.3, 2.4) |
| `sdp` | both | `type` (`offer`\|`answer`), `seq` (≥ 1), `sdp` (≤ 48 000 chars), `sig` (64), `mac` (32, optional) |
| `ice` | both | `candidate`: `{candidate, sdpMid, sdpMLineIndex, usernameFragment}` or `null` (end of candidates) |
| `end` | both | `reason` (2.7) |

`want` and `mode`: `interactive | password`. `authModes`: exactly one of `interactive`, `password`,
`interactive,password`. `viewerName` / `hostName`: at most 64 characters, no control characters,
self-reported and **unauthenticated** (user interfaces show them in quotes, never as the identity).
`kdf`: `N` a power of two in 2^14..2^18, `r` = 8, `p` in 1..4.

A message whose `t` belongs to the other role's set (`VIEWER_PEER_MESSAGES`, `HOST_PEER_MESSAGES`),
that does not parse, or whose `relay.from` / `relay.fromPub` differ from the peer of the session
`sid`, is dropped without an answer. A valid message that is not expected in the current phase ends
the session with `end{protocol-error}`. Messages for an unknown `sid` (other than `connect-request`)
are ignored.

### 2.2 Key agreement on the transcript

```
V→H  connect-request   commitV = SHA-256(encodeFields('GalmaDesk/v1/nonce-commit', [nonceV]))
H→V  connect-ack       nonceH fresh; authModes = what the host offers right now
V→H  connect-open      reveals nonceV;  sigV = Sign_V(encodeFields('GalmaDesk/v1/transcript-signature', ['viewer', TH]))
H→V  connect-auth      sigH = Sign_H(encodeFields('GalmaDesk/v1/transcript-signature', ['host', TH]))

TH  = SHA-256(encodeFields('GalmaDesk/v1/handshake',
        [1, sid, viewerId, hostId, viewerPub, hostPub, nonceV, nonceH, authModes]))
SAS = decimal(first 48 bits of SHA-256(encodeFields('GalmaDesk/v1/sas', [TH])) mod 10^6), 6 digits, shown "123 456"
```

(`transcriptHash`, `signTranscript`, `verifyTranscriptSignature`, `shortAuthString`,
`commitNonce`, `verifyNonceCommitment` in `src/core/handshake.ts`.)

Viewer, on `connect-ack`:
1. `relay.from` must be the id it dialled (`hostId`) and `relay.fromPub` must equal `hostPub`.
2. Pin check (2.8) for (server name, `hostId`): on a mismatch the viewer sends `end{cancelled}`,
   never sends `connect-open`, and reports *identity changed* to its user.
3. If `want` = `password` and `authModes` does not contain `password`: `end{cancelled}`, the attempt
   ends locally as *unattended access disabled*.
4. Otherwise it computes `TH` and sends `connect-open`.

Host, on `connect-open`: checks the commitment against `commitV`, computes `TH`, verifies `sigV`
with `viewerPub`. Any failure: `end{security-error}`. On success it answers `connect-auth` with

- `dialog` = `authModes` contains `interactive` **and** `want` = `interactive` (the host user is
  being asked now);
- `timeoutSec` = the host's `security.requestTimeoutSec` (30, 60 or 120) when `dialog`, else
  `PASSWORD_ONLY_TIMEOUT_SEC` (120): how long the host will wait before `reject{timeout}`.

If `want` = `password` and the host does not offer `password`, the host answers `connect-open` with
`reject{incoming-disabled}` instead.

Viewer, on `connect-auth`: verifies `sigH` with `hostPub` (failure: `end{security-error}`).

Now both sides hold `TH`, proven by both identity keys, and the same `SAS`. Because the viewer
committed to `nonceV` before seeing `nonceH`, a man in the middle (a malicious server substituting
keys) gets one blind 10⁻⁶ chance per attempt of producing equal codes. The code is shown on the
host's accept dialog and on the viewer's waiting screen; comparing it over another channel
authenticates a first contact.

### 2.3 Admission by the host

On `connect-request` the host requires `relay.from` = `viewerId`, `relay.fromPub` = `viewerPub` and
`hostId` = its own id (otherwise the message is dropped). A request whose `sid` equals a session that
is live, not yet fully torn down, or was seen in the last 10 minutes (`SID_REPLAY_WINDOW_MS`; bounded
memory of `SID_REPLAY_MAX` = 256 entries) is dropped silently: a `sid` is never reused. Then the host
applies, **in this order**, before anything is shown or computed:

| # | Check | Result |
|---|---|---|
| 1 | `v` ≠ 1 | `reject{version}` |
| 2 | More than 6 requests per minute from this `viewerPub`, or more than 30 per minute in total (requests from pinned keys neither count towards nor are dropped by the total) | dropped silently |
| 3 | `viewerId` is on the block list | `reject{blocked}` |
| 4 | The allow list is not empty and does not contain `viewerId` | `reject{not-allowed}` |
| 5 | Incoming connections are paused, the device cannot host (Wayland session), or no auth mode is offered | `reject{incoming-disabled}` |
| 6 | The session slot or the pending handshakes do not admit it (rules below) | `reject{busy}` |
| 7 | The request would open a dialog (`want` = `interactive` and it is offered) and this `viewerPub` was declined less than `DECLINE_COOLDOWN_MS` (60 s) ago | `reject{declined-recently}` |

Otherwise it answers `connect-ack`. `authModes` contains `interactive` when
`security.allowInteractive` is on, and `password` when `security.allowUnattended` is on **and** a
password is set.

**Check 6: the slot and pending handshakes.** A host session is *pending* while no person and no
password has authorised it and it has no accept dialog on screen (the handshake steps before the
dialog, or a password-only request waiting for its proof). Anyone who knows the id can start a
pending handshake, so a pending handshake holds nothing: the slot (`MAX_HOST_SESSIONS` = 1) is held
only by a session that is authorised (negotiating, connected, reconnecting) or whose accept dialog is
open. Pending handshakes are not shown to the local user and are not in the session list.

1. A session is authorised → `reject{busy}`.
2. An accept dialog is open for another viewer and this request would need a dialog itself (`want`
   is not `password`, or password access is not offered) → `reject{busy}`. A `want: 'password'`
   request is admitted as pending.
3. At most one pending handshake per `viewerPub`: a newer request from the same key silently
   replaces the older one.
4. When `MAX_PENDING_HOST_HANDSHAKES` (4) are pending: a request from a pinned key evicts the oldest
   pending handshake of an unpinned key (which gets `reject{busy}`); otherwise `reject{busy}`.

When a session becomes authorised (accept clicked, or password proof verified) every other pending
handshake gets `reject{busy}` and an accept dialog open for another viewer is closed. A password
proof that verifies after the slot was taken is answered `reject{busy}`.

### 2.4 Authorisation

After `connect-auth` the session awaits authorisation, for at most `timeoutSec`
(then `reject{timeout}`; the viewer waits `VIEWER_DECISION_GRACE_MS` = 5 s longer before giving up
with `end{timeout}`).

**Interactive** (when `dialog`): the host shows its accept dialog with the signed `viewerId`
(never the server's `from`), the claimed name in quotes, the pin status (known / new / key changed),
the security code and the permission switches. Outcome: `accept{mode:'interactive', permissions}`,
`reject{declined}` or `reject{timeout}`. Hygiene: one dialog at a time; the accept action is not
default-focused and is honoured only `ACCEPT_ARM_DELAY_MS` (1 s) after the dialog appeared; the
delay starts again whenever the dialog is shown again.

A request that cannot get a dialog (`want: 'password'`, or the dialog is switched off) and to which
the password is offered waits for the password exchange without showing anything:
`connect-auth{dialog: false, timeoutSec: PASSWORD_ONLY_TIMEOUT_SEC}` (120 s), then `reject{timeout}`.

**Password** (when `authModes` contains `password`; may start at any time while awaiting
authorisation, also while the dialog is open). SRP-6a over the RFC 5054 3072-bit group with SHA-256
and scrypt (`SRP_SUITE_NAME` = `rfc5054-3072/sha256/scrypt`; `src/core/password-auth.ts`), every
proof bound to `TH` (passed as the `context` of `serverChallenge` / `clientProof`). The suite name is
not transmitted: version 1 has exactly one.

```
V→H auth-start{A}
H→V auth-challenge{salt, kdf, B}        or auth-failed (limiter refused; no challenge was made)
V→H auth-proof{M1}
H→V accept{mode:'password', permissions, M2}   or auth-failed{attemptsLeft, retryAfterSec}
```

- The host counts a failure only for a wrong `M1`. `AttemptLimiter` (`ATTEMPT_LIMITS`): 3 free
  consecutive failures per viewer key, then delays of 30 s doubling up to 1 h; additionally at most
  10 failures from all keys per 10 minutes. The per-key delay is tested first and always applies.
  The global limit does not apply to a viewer key that is pinned for its device id
  (`checkPin(server, viewerId, viewerPub)` = known): a plain lockout would let anyone disable
  unattended access for its owner. The exemption derives from the pin, so it survives restarts and
  password changes. A success clears the failures of that key; setting or removing the password
  clears all of them.
- `auth-failed.attemptsLeft` = attempts possible before a delay applies; `retryAfterSec` > 0 means
  the next `auth-start` is refused until then. The session keeps awaiting authorisation.
- A new `auth-start` discards an unfinished exchange; each challenge takes one proof. `auth-start`
  when `password` is not in the `authModes` of this handshake, and `auth-proof` without a pending
  challenge, are protocol errors. An `A` or `B` outside the group ends the session with
  `end{security-error}`. If the password stopped being offered since the handshake, the host answers
  `auth-failed` (dialog open) or `reject{incoming-disabled}` (no dialog).
- The viewer verifies `M2` (`clientVerify`); a wrong or missing `M2` ends the session with
  `end{security-error}`.
- Both sides keep the SRP session key `K` for the SDP MACs (2.5).
- Permissions of a password session are the host's `security.unattendedPermissions`.

**What the viewer accepts.** `accept.mode` is bound to what the viewer did in this attempt:

- `accept{mode:'interactive'}` is honoured only if `connect-auth.dialog` was `true` **and**, when
  the host key is not pinned yet (trust is not *known*), no `auth-start` was sent in this attempt.
  Otherwise the viewer ends with `end{security-error}`: whoever relays the messages must not be able
  to turn a password login into a session that no password and no verified person authorised. With a
  pinned key either authorisation may win the race.
- A session is password-authorised (SDP MAC mandatory, remembered password saved once it connects)
  only when `mode` is `password` **and** `M2` verified. A password is never saved after an
  interactive accept.

Whichever authorisation completes first wins; later ones are ignored. If the host cannot inject
input (missing OS permission or no injector backend, ARCHITECTURE.md 7.1), `permissions.control` is `false`
in every `accept`.

### 2.5 Session description and ICE

After `accept` the **host is always the offerer** and only now creates its `RTCPeerConnection`.

```
H→V sdp{type:'offer',  seq:1, sdp, sig[, mac]}
V→H sdp{type:'answer', seq:1, sdp, sig[, mac]}

data = encodeFields('GalmaDesk/v1/sdp', [TH, role, type, seq, SHA-256(sdp), fingerprint])
sig  = Ed25519(sender identity key, data)
mac  = HMAC-SHA-256(K, data)          present, and required, exactly in password sessions
```

`role` is `viewer` or `host` (the sender), `sdp` is hashed as the exact UTF-8 string, `fingerprint`
is the canonical form of the DTLS fingerprint in the SDP (`sealSdp`, `openSdp`,
`src/core/sdp-fingerprint.ts`). Receiver rules:

1. The SDP must contain exactly one distinct fingerprint, `sha-256` or stronger.
2. `sig` must verify with the peer's identity key; in a password session `mac` must verify too.
3. `seq` must be greater than the last `seq` accepted from that peer; an answer must carry the
   `seq` of the offer it answers.
4. The fingerprint of the first accepted description is **pinned** for the life of the session; a
   later description with another fingerprint is rejected.
5. The renderer applies **the exact verified string** (`setRemoteDescription`), nothing re-serialised.
6. When DTLS is up, each side compares the fingerprint of the certificate actually used by the
   remote end (`getStats` → transport → remote certificate) with the pinned one. Until this check
   passes nothing is displayed and no input is accepted.

Any failure of 1–4 or 6 ends the session with `end{security-error}`.

**ICE.** Candidates trickle as plain `ice{candidate}` (they are not security relevant: the
certificate is what is authenticated), at most `ICE_MAX_CANDIDATES` (200) per direction and
description. Each side stops sending candidates once its connection is established.

**ICE restart** (host only, when its ICE state is `failed`): a new offer with `seq` = last + 1,
answered with the same `seq`; same fingerprint required. There is no other renegotiation in
version 1 (display switching replaces the track, section 4).

### 2.6 Timeouts

| What | Value | On expiry |
|---|---|---|
| `connect-request` → `connect-ack`; `connect-ack` → `connect-open`; `connect-open` → `connect-auth`; `auth-start` → `auth-challenge`; `auth-proof` → `accept` / `auth-failed` | `HANDSHAKE_STEP_TIMEOUT_MS` 15 s | waiting side: `end{timeout}` |
| Decision (dialog or password) | `timeoutSec` | host: `reject{timeout}` |
| Viewer waiting for the decision | `timeoutSec` + 5 s | viewer: `end{timeout}` |
| `accept` → certificate verified on the own side | `ICE_CONNECT_TIMEOUT_MS` 30 s | `end{ice-failed}` |
| Connectivity lost after the session connected | `RECONNECT_TIMEOUT_MS` 30 s | `end{connection-lost}` |
| Signaling connection lost before the session connected | at once | session ends locally (the peer runs into its own timeout) |

After a session is connected it no longer depends on the signaling connection, except for ICE
restarts.

### 2.7 Ending

`end{reason}` may be sent by either side at any time after its first message of the `sid`:

| `reason` | Meaning |
|---|---|
| `hangup` | The sender's user ended the session |
| `cancelled` | The viewer gave up before the session was authorised |
| `quit` | The sender's application is exiting |
| `timeout` | A step timed out |
| `protocol-error` | Malformed or unexpected message |
| `security-error` | A signature, commitment, MAC or fingerprint check failed |
| `ice-failed` | No connectivity within 30 s |
| `connection-lost` | Connectivity lost and not recovered within 30 s |
| `capture-failed` | The host could not capture its screen |
| `internal-error` | Anything else |

`reject{reason}` is the host's refusal before a session exists: `blocked`, `not-allowed`,
`incoming-disabled`, `busy`, `version`, `declined-recently` (2.3), `declined`, `timeout` (2.4).

Once the control channel is open, the ending side sends `bye{reason}` there **and** `end{reason}`
through signaling; whichever arrives first ends the session, the other is ignored. On every end
path each side releases all held keys and buttons, stops capture, cancels transfers (deleting
`.part` files), stops clipboard sync and closes the session's windows.

### 2.8 Pins (trust on first use)

Each device keeps, per (server name, device id), the public key it saw there — whether the other
device was host or viewer. A pin is written when a session reaches *connected*.

- Viewer: a host key different from the pin blocks the attempt (2.2 step 2). Only an explicit
  decision of the user ("trust the new key") replaces the pin; then a new attempt is made. There is
  no exception for password sessions.
- Host: the accept dialog shows *key changed*, all permissions off and accept as the secondary
  action; accepting replaces the pin when the session connects. A password session from a viewer
  whose key does not match the pin is authorised normally (the password is the credential) and the
  pin is replaced.
- Forgetting a pin also forgets what was bound to it (saved password, remembered permissions).

### 2.9 Phases

```
viewer   requesting → awaiting-auth ⇄ authorizing → negotiating → connected ⇄ reconnecting → ended
host     incoming → awaiting-decision → negotiating → connected ⇄ reconnecting → ended
```

| Viewer phase | From … until |
|---|---|
| `requesting` | `connect-request` sent … `connect-auth` verified |
| `awaiting-auth` | … `accept`, or `auth-start` sent |
| `authorizing` | `auth-start` sent … `accept` (→ `negotiating`) or `auth-failed` (→ `awaiting-auth`) |
| `negotiating` | `accept` … own certificate check passed |
| `connected` / `reconnecting` | connectivity lost / regained |

| Host phase | From … until |
|---|---|
| `incoming` | `connect-ack` sent … `connect-open` verified |
| `awaiting-decision` | `connect-auth` sent … authorised (dialog or password) |
| `negotiating` | `accept` sent … own certificate check passed |
| `connected` / `reconnecting` | as above |

Any phase can go to `ended`.

## 3. Session data channels

The host creates two channels before its first offer, both `ordered: true` and reliable:
`control` and `input`. File channels (3.6) are created later by whichever side sends a file. A data
channel with any other label is closed by the receiver.

### 3.1 Control channel: framing and start

- Text frames, one JSON message each, at most `CONTROL_MAX_FRAME_BYTES` (200 000) bytes. (The
  SCTP message limit of the WebRTC stack is 262 144 bytes.)
- The host sends `HostControlMessage`s, the viewer `ViewerControlMessage`s. A frame that is binary,
  too large, not JSON, or not a valid message **for that direction** is a *violation*: it is
  dropped and counted; `CONTROL_MAX_VIOLATIONS` (20) violations end the session with
  `bye{protocol-error}`.
- Each side sends `hello` as its first message, after its own certificate check (2.5 rule 6) has
  passed. Nothing else is processed before the peer's `hello`; both must have arrived
  `HELLO_TIMEOUT_MS` (10 s) after the channel opened.

| `hello` of | Fields |
|---|---|
| host | `v`, `platform`, `displays`, `current`, `permissions`, `keyboardLayout`, `capabilities` |
| viewer | `v`, `platform`, `keyboardLayout`, `capabilities` |

`displays`: 1..16 of `{id, label, primary, width, height, scaleFactor}` (`width`/`height` =
captured frame in physical pixels); `current` = id of the display being captured.
`keyboardLayout`: the contents of `navigator.keyboard.getLayoutMap()` as an object
`KeyboardEvent.code → character` (at most 128 entries), or `null` when unavailable.
`capabilities`: string tokens; unknown ones are ignored. Host tokens: `input` (input can be
injected), `action:ctrl-alt-del`, `action:lock`. The viewer sends `[]` in version 1.

### 3.2 Control messages

Host → viewer only:

| `t` | Fields | Meaning |
|---|---|---|
| `displays` | `list`, `current` | Display set or captured display changed; also the answer to every `select-display` |
| `permissions` | `permissions` | Sent on **every** change by the host user |
| `pong` | `n` | Answer to `ping{n}` |
| `fs-list-result` | `reqId`, `path`, `parent`, `entries`, `seq`, `last`, `truncated` | 3.7 |
| `fs-error` | `reqId`, `code` | 3.7 |

Viewer → host only:

| `t` | Fields | Meaning |
|---|---|---|
| `select-display` | `id` | Capture another display |
| `quality` | `preset`, `fps` | `auto \| sharp \| smooth \| saver`; `fps` (15 \| 30 \| 60) is the viewer's cap (section 4) |
| `keyboard-mode` | `mode` | `physical \| text`: the mode in effect on the viewer (informational) |
| `action` | `name` | `ctrl-alt-del \| lock`; needs the `control` permission and the matching capability |
| `ping` | `n` | Heartbeat, every `HEARTBEAT_INTERVAL_MS` (2 s), `n` counting up |
| `fs-list` | `reqId`, `path` | 3.7 |
| `fs-get` | `reqId`, `path` | 3.7 |

Both directions:

| `t` | Fields | Meaning |
|---|---|---|
| `clipboard` | `id`, `index`, `count`, `text` | 3.4 |
| `chat` | `id`, `text`, `ts` | 3.5 |
| `file-offer` | `id`, `name`, `size`, `reqId?` | 3.6 |
| `file-accept` | `id` | |
| `file-reject` | `id`, `reason` | |
| `file-done` | `id`, `sha256` (32) | |
| `file-result` | `id`, `ok`, `error?` | |
| `file-cancel` | `id` | |
| `bye` | `reason` | Same reasons as `end` (2.7) |

**Heartbeat.** The host does not end a session for missing pings; when no `ping` arrived for
`HEARTBEAT_TIMEOUT_MS` (5 s) it releases every key and button the session holds (as if `{t:'r'}`
had arrived). It does the same when the `input` channel closes.

**Permissions** (`control`, `clipboard`, `files`; viewing is implied) are enforced by the host
process: input is dropped, clipboard is neither sent nor applied, file and `fs-*` messages are
refused. The viewer mirrors them in its interface.

### 3.3 Input channel

Viewer → host only. Text frames of at most `INPUT_MAX_FRAME_BYTES` (4 096) bytes, one JSON message
each; invalid frames count as violations (3.1).

| `t` | Fields | Meaning |
|---|---|---|
| `m` | `d`, `x`, `y` | Pointer move |
| `b` | `d`, `x`, `y`, `b`, `down` | Button `b` pressed / released at that position: 0 left, 1 middle, 2 right, 3 back, 4 forward |
| `w` | `d`, `x`, `y`, `dx`, `dy` | Wheel in CSS pixels, signs as `WheelEvent.deltaX/deltaY`, each within ±10 000 |
| `k` | `code`, `down`, `repeat?`, `mods` | Physical key by `KeyboardEvent.code` |
| `x` | `s` | Literal text, 1..512 UTF-16 units |
| `r` | — | Release every key and button this session holds |

- `d` is the id of the display the viewer is showing; `x`, `y` are in [0, 1] over that display's
  frame, sampled at pixel centres (`src/shared/geometry.ts`). The host drops pointer messages whose
  `d` is not the display currently captured.
- Wheel: the host accumulates pixels per axis and emits one notch per `WHEEL_NOTCH_PX` (100). A
  message that starts a new gesture (no wheel message for `WHEEL_GESTURE_GAP_MS` = 200 ms) and
  would emit nothing emits one notch in its direction.
- Keys: `mods` is the modifier state after the event as a bit mask (`MOD`: shift 1, ctrl 2, alt 4,
  meta 8, altGraph 16, capsLock 32, numLock 64). A `down` with `repeat: true` is **not** injected
  (the host OS repeats held keys itself); it only tells the host the key is still held. A
  non-modifier key held for `INPUT_MAX_HOLD_MS` (60 s) without such a refresh is released.
- Keyboard modes (viewer side): *physical* sends `k`; *text* sends printable input as `x` and
  everything else as `k`; *auto* is *physical* when both `hello`s carried equal layout maps
  (`sameKeyboardLayout`), otherwise *text*.
- The host drops input unless the session is connected and has the `control` permission, and it
  never lets remote input reach GalmaDesk's own windows (ARCHITECTURE.md 7.1).

### 3.4 Clipboard

Plain text only, at most `CLIPBOARD_MAX_BYTES` (1 MiB) of UTF-8; larger contents are not sent.
One content travels as `count` messages `clipboard{id, index, count, text}` with the same `id`
(a per-sender counter), `index` = 0 … `count` − 1 in order, each `text` at most 16 384 UTF-16 units,
`count` ≤ 64; surrogate pairs are never split (`splitClipboardText`, `createClipboardAssembler`).
A chunk that does not continue the content in progress discards it.

Rules: needs the `clipboard` permission on the host (checked by the host for both directions);
nothing is sent when a session starts; the host sends when its clipboard changes; the viewer sends
only while its session window is focused, and once when it gains focus if the content changed
meanwhile; a side never sends back a content it just received (comparison by SHA-256 digest).

### 3.5 Chat

`chat{id, text, ts}`: `id` unique per sender within the session (`[A-Za-z0-9_-]{1,32}`), `text`
1..4 000 characters, `ts` the sender's clock. Receivers ignore a repeated `id`. Conversations live
in memory only (at most `CHAT_HISTORY_MAX` = 500 lines per session).

### 3.6 File transfer

One transfer = one id + one data channel. Ids are positive integers ≤ 2³¹ − 1: **odd** when
allocated by the viewer, **even** by the host (`nextTransferId`); the allocator is the sender of
the file. The viewer may offer any file (upload). The host offers a file only as the answer to a
`fs-get` of the viewer (download), and marks the offer with that `reqId`.

```
S→R  control  file-offer{id, name, size[, reqId]}
R→S  control  file-accept{id}                      or file-reject{id, reason}
S    opens data channel "f:<id>" (ordered, reliable)
S→R  f:<id>   binary frames, each ≤ 65 536 bytes, `size` bytes in total
R→S  f:<id>   text frames {"t":"ack","n":<bytes written to disk so far>}
S→R  control  file-done{id, sha256}
R→S  control  file-result{id, ok:true}              or file-result{id, ok:false, error}
S    closes the data channel
```

- **Limits.** `size` ≤ 50 GiB; `name` 1..200 characters. Each side has at most
  `FILE_MAX_CONCURRENT` (2) of its own offers outstanding (from `file-offer` to the end of that
  transfer); further files wait in the sender's queue (at most 200).
- **Receiver checks before accepting**: the `files` permission (host side) → `not-permitted`;
  viewer side, an offer without a `reqId` of one of its pending `fs-get` requests → `unexpected`;
  more than 2 concurrent offers from the peer → `busy`; size and free space → `too-large`,
  `no-space`; an unusable name → `invalid-name`; anything else → `io-error`.
- **Flow control.** The sender stops writing while the channel's `bufferedAmount` exceeds 1 MiB
  and resumes at 256 KiB (`bufferedAmountLowThreshold`). The receiver acknowledges at least every
  `FILE_ACK_INTERVAL_BYTES` (1 MiB) written and at the end; the sender never has more than
  `FILE_ACK_WINDOW_BYTES` (8 MiB) unacknowledged. This bounds memory on a receiver whose disk is
  slower than the network.
- **Completion.** `file-done` and the last bytes travel on different channels and may arrive in
  either order: the receiver finishes when it has `size` bytes **and** `file-done`. It verifies the
  size and the SHA-256, then gives the file its final name.
- **Receiver storage.** Data is written to `<name>.part` in `<Downloads>/GalmaDesk/`; the final
  name never overwrites (` (1)`, ` (2)` … are appended). One sanitiser on every OS: control and
  format characters (`\p{Cc}`, `\p{Cf}`, which covers bidi controls), U+2028/U+2029 and
  `< > : " / \ | ? *` are removed, as are leading dots and trailing dots and spaces; Windows device
  names (`CON`, `NUL`, `COM1`…, with or without extension) are prefixed with `_`; an empty result is
  `invalid-name`. `file-offer.name`, entry names of listings and device names that contain
  `\p{Cc}`, `\p{Cf}`, U+2028 or U+2029 do not parse. `*.part` files older than 24 h are deleted
  when the app starts.
- **Errors.** `file-result.error`: `hash-mismatch`, `size-mismatch`, `no-space`, `io-error`. More
  than `size` bytes, an `f:` channel without an accepted transfer of that peer, or a channel not
  opened within `FILE_CHANNEL_OPEN_TIMEOUT_MS` (15 s) of `file-accept` cancel the transfer.
- **Cancel.** `file-cancel{id}` from either side at any time after the offer; both close the
  channel and the receiver deletes the `.part` file. A channel that closes before completion is a
  failed transfer (no message needed). Revoking the `files` permission cancels every transfer.

### 3.7 Remote file browser

Both requests need the `files` permission (else `fs-error{not-permitted}`) and are served by the
host's main process with the rights of the host's OS user. `reqId` is a per-viewer counter.

`fs-list{reqId, path}` — `path: null` is the host user's home directory; on Windows `""` is the
list of drives. Answer: one or more `fs-list-result{reqId, path, parent, entries, seq, last, truncated}`
in order (`seq` = 0, 1, …; at most `FS_LIST_PAGE` = 100 entries each; the last one has `last: true`),
or `fs-error{reqId, code}`. `path` is the resolved absolute path, `parent` the path to go up
(`null` at the top). `entries`: `{name, kind: 'file' | 'dir', size, mtime}`, directories first, then
by name; symbolic links are resolved; unreadable entries are skipped. At most
`FS_LIST_MAX_ENTRIES` (5 000) entries are returned per directory, then `truncated: true`.

`fs-get{reqId, path}` — the host answers with `file-offer{id, name, size, reqId}` (3.6) or
`fs-error{reqId, code}`.

Paths: a path from the viewer must be absolute after normalisation. On Windows only drive paths
(`X:\…`) and `""` are served; `\\…`, `//…`, `\\?\…` and `\\.\…` are answered with `not-permitted`.
`fs-get` serves regular files only (`not-a-file` otherwise); listings contain only regular files and
directories (after resolving links), and entries whose name does not pass the name rule above are
omitted.

`fs-error.code`: `not-permitted`, `not-found`, `not-a-directory`, `not-a-file`, `access-denied`,
`too-large`, `busy`, `io-error`. A request without any answer for `FS_REQUEST_TIMEOUT_MS` (15 s)
has failed.

## 4. Media

- One video track, host → viewer; no audio in version 1. The host captures one display at a time.
- Codec: the host offers AV1, VP9, VP8, H264 in that order (`CODEC_ORDER`). A viewer with a codec
  preference moves that codec first in its answer.
- The viewer chooses a quality preset and a frame-rate cap (`quality{preset, fps}`, sent after the
  `hello`s and on every change); the host applies `QUALITY_PROFILES[preset]` with
  `fps = min(profile.maxFps, fps)`, always setting `maxBitrate` explicitly:

| Preset | Content hint | Max bitrate | Max fps | Degradation preference | Scaling |
|---|---|---|---|---|---|
| `auto` | detail | 8 Mbit/s | 30 | balanced | — |
| `sharp` | detail | 20 Mbit/s | 30 | maintain-resolution | — |
| `smooth` | motion | 12 Mbit/s | 60 | maintain-framerate | — |
| `saver` | detail | 1 Mbit/s | 15 | balanced | ÷2 above 1280 px wide |

- Display switch: `select-display{id}` → the host captures the other display and replaces the
  track of the existing sender (no renegotiation), then announces `displays{list, current}`. If the
  id is unknown the answer repeats the unchanged `current`.
- The mouse cursor is part of the captured video.

## 5. Changes with respect to the design brief

Decisions taken while writing the contracts (the brief left these open or the tested code differs):

1. `connect-auth` also carries `timeoutSec` and `dialog`, so the viewer can show the right waiting
   screen and countdown.
2. `auth-start` / `auth-challenge` do not carry the SRP suite name (single suite in version 1).
3. `clipboard` is chunked and `fs-list-result` is paged, because a data-channel message is limited
   to 262 144 bytes.
4. File channels carry receiver → sender `ack` frames (application-level window of 8 MiB).
5. `quality` carries the viewer's `fps` cap; `keyboard-mode` is informational; `hello` carries the
   whole keyboard layout map and capability tokens.
6. Pointer messages carry the display id `d` and are dropped when it is not the captured display.
7. The host does not inject `repeat` key-downs.
8. Host-initiated file offers exist only as answers to `fs-get`.
