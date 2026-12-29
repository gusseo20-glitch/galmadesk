# Spike E — Crypto, authentication and signaling-server building blocks

Directory: `<spikes>/E-security-server`
Date: 2026-12-29. Machine: Ubuntu 24.04 container, 4 vCPU, 15 GB RAM.
Runtimes exercised: **Node 22.24.0** (OpenSSL 3.5.10, SQLite 3.54.1), **Electron 45.8.2 main process**
(Node 24.24.0, Chromium 156, BoringSSL — reports `openssl: "0.0.0"`), and **Node 24.24.0 via
`ELECTRON_RUN_AS_NODE=1`** for the server pieces.

How each fact is known is tagged: **[executed]**, **[read-source]**, **[read-docs]**, **[inferred]**,
**[recalled]** (from memory, could not be checked from this sandbox — treat as unverified).

Everything is TypeScript with erasable syntax only: it runs directly on Node >= 22.18 (`node file.ts`),
typechecks with `typescript@7.1.2` (`tsc --noEmit`, strict + `erasableSyntaxOnly`), is tested with
`vitest@5.1.2` and bundles with `esbuild@0.28.2`.

```
npm test        -> 10 test files, 101 tests, all passing        (out/vitest-full.txt)
npm run typecheck -> exit 0, TypeScript 7.1.2                    (out/tsc.txt)
```

## 0. File map

| File | What |
|---|---|
| `src/encoding.ts` | strict base64url, constant-time compare, injective `encodeFields(label, fields)` used for everything that is signed / MACed / hashed |
| `src/identity.ts` | Ed25519 identity: generate, raw 32-byte export/import, sign/verify, 100-bit fingerprint, 9-digit ids |
| `src/atomic-file.ts` | write-temp + fsync + rename + fsync-dir |
| `src/secret-store.ts` | safeStorage (async API) with honest Linux detection and 0600-file fallback |
| `src/srp-groups.ts`, `src/srp.ts` | RFC 5054 groups and SRP-6a arithmetic on BigInt (pure functions) |
| `src/password-auth.ts` | **recommended PAKE**: `createVerifier`, `clientStart`, `serverChallenge`, `clientProof`, `serverVerify`, `clientVerify`, `generateSessionPassword`, `AttemptLimiter` |
| `src/sdp-fingerprint.ts` | strict fail-closed DTLS fingerprint extraction, `sdpDigest` |
| `src/handshake.ts` | transcript hash, nonce commitment, 6-digit SAS, role-separated signatures, signed/MACed SDP envelopes with sequence numbers and fingerprint pinning |
| `src/rate-limiter.ts`, `src/client-ip.ts` | token bucket, keyed limiter with bounded memory, X-Forwarded-For with trusted hop count, IPv6 /64 keys |
| `src/registry-store.ts` | `RegistryStore` interface + `JsonFileRegistry` + `SqliteRegistry` (node:sqlite) |
| `src/turn-credentials.ts` | coturn REST-API credentials + `iceServers` JSON |
| `src/server.ts`, `src/server-main.ts` | signaling server skeleton (ws@8.23.4) and its entry point |
| `test/*.test.ts` | vitest suites for all of the above |
| `bench/*.ts` | `identity-bench`, `crypto-bench` (shared by Node and Electron), `load-test`, `registry-bench`, `runtime-smoke` |
| `electron/main-check.ts` | runs inside Electron main: safeStorage, crypto bench, real Chromium SDP experiments |
| `deploy/` | `turnserver.conf`, `docker-compose.yml`, `Dockerfile`, `Caddyfile`, `nginx-signaling.conf` — **written, not executed** (no Docker / coturn / Caddy / nginx here) |
| `pake-eval/opaque-roundtrip.mjs` | OPAQUE evaluation (separate `node_modules`) |
| `out/` | raw outputs: `vitest-full.txt`, `tsc.txt`, `crypto-bench-node22.json`, `electron-main-check.*.json`, `electron-main-check.full.log`, `load-test-2000-*.json`, `registry-bench.json`, `sdp/electron45-{offer,answer}.sdp`, `server.bundle.mjs` |
| `refs/dl/` | downloaded primary sources (data only): RFC 5054 vectors and groups as transcribed by mozilla/node-srp, coturn conf/README/userdb.c, node `sqlite.md` for v22.x / v24.x / main, Caddy and nginx sources |

Commands used throughout (note `env -u NODE_OPTIONS`: the ambient `--use-openssl-ca` breaks Electron):

```bash
env -u NODE_OPTIONS ./node_modules/.bin/vitest run --reporter=verbose
./node_modules/.bin/tsc --noEmit -p .
env -u NODE_OPTIONS node bench/crypto-bench-node.ts
./node_modules/.bin/esbuild electron/main-check.ts --bundle --platform=node --format=cjs --target=node22 --external:electron --outfile=out/main-check.cjs
Xvfb :150 -screen 0 1280x800x24 -nolisten tcp &          # stopped by PID afterwards
env -u NODE_OPTIONS DISPLAY=:150 SPIKE_TAG=full SPIKE_ONLY=safe,sqlite,crypto,sdp ./node_modules/.bin/electron --no-sandbox out/main-check.cjs
env -u NODE_OPTIONS node bench/load-test.ts 2000 200 json
env -u NODE_OPTIONS node --disable-warning=ExperimentalWarning bench/registry-bench.ts
env -u NODE_OPTIONS ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron out/runtime-smoke.cjs     # = Node 24.24.0
```

---

## 1. Device identity (Ed25519) and key storage

### 1.1 Ed25519 with node:crypto — `src/identity.ts`, `test/identity.test.ts`

- `generateKeyPairSync('ed25519')`; raw keys are obtained by stripping the fixed RFC 8410 DER headers
  (SPKI = 12-byte prefix `302a300506032b6570032100` + 32-byte key; PKCS#8 = 16-byte prefix
  `302e020100300506032b657004220420` + 32-byte seed). Import is the reverse. The DER route lets the seed
  stay in a `Buffer` that can be zero-filled (a JWK export puts it in an immutable JS string).
  **[executed]** identical results on OpenSSL (Node 22) and BoringSSL (Electron 45 main); test checks the
  raw export equals the JWK `x`/`d` fields and RFC 8032 §7.1 TEST 1 (seed → public key → signature).
- Sign: `crypto.sign(null, message, privateKey)` → 64 bytes, deterministic. Verify never throws
  (`verify()` returns false on malformed input).
- Wire/storage encoding: base64url without padding, 43 chars for 32 bytes. **Pitfall [executed]:**
  `Buffer.from(s, 'base64url')` is lenient (skips invalid characters, accepts `+ / =`, accepts
  non-canonical trailing bits: `'AR'` and `'AQ'` both decode to `0x01`). `fromB64u()` in
  `src/encoding.ts` rejects all of that, so every key has exactly one text form (matters for pinning,
  registry UNIQUE constraints and string comparison).
- Fingerprint: `SHA-256(encodeFields('GalmaDesk/v1/device-fingerprint',[pub]))`, top 100 bits as 20
  Crockford-base32 characters in 5 groups, e.g. `XFRE-HMH9-H7RS-XEJ0-4BCP` (RFC 8032 test key 1).
  100 bits because, unlike a SAS, a key fingerprint can be ground offline: do not go below 80 bits.
- 9-digit ids: `crypto.randomInt(100_000_000, 1_000_000_000)` (uniform, no leading zero).

Performance **[executed]** (`bench/identity-bench.ts`, `bench/crypto-bench.ts`):

| op | Node 22.24 / OpenSSL 3.5 | Electron 45 main / BoringSSL |
|---|---|---|
| generate key pair | 34.5 µs | — |
| generateIdentity (+ raw export) | 56.6 µs | — |
| import seed → KeyObject + public key | 61.2 µs | — |
| sign (256-byte message) | 33.8 µs | 23.2 µs |
| verify (raw key imported each time) | 100.7 µs | 46.6 µs |
| verify (KeyObject reused) | 93.3 µs | — |
| fingerprint | 3.0 µs | — |

Signing every SDP, every ICE candidate and every registration is free at these costs.

### 1.2 Electron safeStorage — what `electron.d.ts` (v45.8.2) says **[read-docs]**

`<scratch>/probe/node_modules/electron/electron.d.ts` lines 12864-12953:

- The **synchronous API is deprecated in v45**: `encryptString`, `decryptString`, `isEncryptionAvailable`
  are marked `@deprecated`, replaced by `encryptStringAsync(plainText): Promise<Buffer>`,
  `decryptStringAsync(encrypted): Promise<{ result: string; shouldReEncrypt: boolean }>` and
  `isAsyncEncryptionAvailable(): Promise<boolean>`. "Data encrypted with `encryptString` can be
  decrypted with `decryptStringAsync`." `shouldReEncrypt` = "the key has been rotated or a new key is
  available that provides a different security level".
- `isEncryptionAvailable()`: "On Linux, returns true if the app has emitted the `ready` event and the
  secret key is available. On MacOS, returns true if Keychain is available. On Windows, returns true
  once the app has emitted the `ready` event."
- `getSelectedStorageBackend()` (Linux only): `basic_text` (desktop environment not recognised or
  `--password-store="basic"`), `gnome_libsecret` (X-Cinnamon, Deepin, GNOME, Pantheon, XFCE, UKUI, unity
  or `--password-store="gnome-libsecret"`), `kwallet` / `kwallet5` / `kwallet6`, `unknown` (before `ready`).
- `setUsePlainTextEncryption(true)`: Linux only, "force the module to use an in memory password ... when
  a valid OS password manager cannot be determined"; no-op on Windows and macOS.

### 1.3 safeStorage under Xvfb here **[executed]** (`out/electron-main-check.*.json`)

No desktop environment, no keyring daemon, no session bus in this container.

| variant | backend | sync `isEncryptionAvailable` | sync `encryptString` | `isAsyncEncryptionAvailable` | async ciphertext | decrypts with public hard-coded key? |
|---|---|---|---|---|---|---|
| default | `basic_text` (`unknown` before ready) | false | **throws** "Encryption is not available" | **true** | 67 bytes, prefix `v10` | **yes** |
| `--password-store=basic` | `basic_text` | false | throws | true | `v10` | yes |
| `--password-store=gnome-libsecret` (no secret service) | **`gnome_libsecret`** | false | throws | **true** | **`v10`** | **yes** |
| `XDG_CURRENT_DESKTOP=GNOME` + `dbus-run-session` (bus, no secret service) | **`gnome_libsecret`** | false | throws | **true** | **`v10`** | **yes** |
| default + `setUsePlainTextEncryption(true)` | `basic_text` | true | works, `v10`, deterministic | true | `v10` | yes |

"Decrypts with public hard-coded key" was demonstrated in-process: AES-128-CBC, key =
PBKDF2-HMAC-SHA1(`"peanuts"`, `"saltysalt"`, 1 iteration, 16 bytes), IV = 16 spaces, applied to the
bytes after `v10` returned the exact plaintext (`v10DecryptedWithPublicHardcodedKey: true`).

Consequences:

1. **The new async API silently "works" without any keyring** and returns obfuscation (`v10`). The
   deprecated sync API was the honest one (false / throws).
2. **The backend name is not proof of protection**: with `gnome_libsecret` selected but no reachable
   secret service, the result is still `v10`. The only reliable test found is the **ciphertext prefix**:
   `v10` = hard-coded key. (That a real keyring yields `v11` is **[recalled]** from Chromium's os_crypt
   and could not be reproduced here — no keyring daemon. See open questions.)
3. A tampered ciphertext makes `decryptStringAsync` reject. Async-encrypted data cannot be read with the
   sync API in this state ("Decryption is not available").

### 1.4 Recommended storage — `src/secret-store.ts`, `test/secret-store.test.ts`

`SecretStore` takes an injected `SafeStorageLike` (so it is unit-testable in plain Node) and writes one
JSON envelope per secret, **always** mode 0600 inside a 0700 directory, atomically:

- Windows (DPAPI) / macOS (Keychain): safeStorage async API.
- Linux: safeStorage only if the backend is not `basic_text`/`unknown` **and** a probe encryption does
  not start with `v10`; otherwise `protection: 'file-0600'` (plaintext in the envelope — exactly as strong
  as `v10`, without pretending and without failure modes). Verified inside Electron: both the default and
  the fake-libsecret variants now report `file-0600` with an explanatory `reason`.
- `get()` re-encrypts when `shouldReEncrypt` is set, upgrades a plaintext envelope when a real backend
  appears, tightens permissions that drifted (e.g. 0644 → 0600).
- A secret that exists but cannot be decrypted **throws**. The caller must never silently mint a new
  identity (that would change the device's key and id and trigger key-change warnings on every peer);
  show a recovery dialog instead.
- Honest threat statement: 0600 protects against other local users, not against malware running as the
  same user. That is also all DPAPI/Keychain give against same-user code on Windows/macOS without
  per-app ACLs.

---

## 2. Password-authenticated unattended access

### 2.1 (a) `secure-remote-password@0.3.1` — evaluated, not recommended

- **Works** **[executed]**: full client/server round trip in Node 22.24 (222 ms), in Electron 45 main
  (247-261 ms), wrong password rejected.
- **Bundles for a Node target** **[executed]**: esbuild (`--platform=node --format=cjs`, 52 KB; pulls in
  `jsbn` 42 KB, `pad-start`, `crypto-random-hex` and the lib files — the `browser` field is ignored for
  node, so it uses `node:crypto`), and rolldown 1.6.0 (the bundler inside vite 8: 43.7 KB CJS; ran on Node
  22 and Node 24). **Pitfalls:** esbuild `--format=esm` output fails at runtime with
  `Dynamic require of "crypto" is not supported` unless a `createRequire` banner is added; and a plain Node
  ESM `import 'secure-remote-password/client'` fails with `ERR_MODULE_NOT_FOUND` (no `exports` map — must
  write `/client.js`), which is also what TypeScript 7 `NodeNext` reports.
- **What it implements** **[read-source]** (`node_modules/secure-remote-password/{client,server}.js`, `lib/`):
  fixed 2048-bit RFC 5054 group, SHA-256, `x = H(salt, H(username:password))` (one fast hash — an
  offline dictionary attack on a stolen verifier costs two SHA-256 per guess; you can substitute your own
  `derivePrivateKey`), `k = H(N, g)` with **unpadded** `g` (not RFC 5054's `H(N | PAD(g))` — the interop
  test reproduces this), `M1 = H(H(N) xor H(g), H(I), s, A, B, K)`, proofs compared with a
  non-constant-time `equals`, everything as hex strings, big numbers via `jsbn`. It checks `A % N != 0`
  and `B % N != 0`.
- **Maintenance** **[executed: npm view]**: 0.3.1 published 2018-06-05, no release since; 7 runtime
  dependencies published 2016-2020. MIT.
- Verdict: fine as a reference, not as the foundation: 2048-bit only, no transcript binding, weak default
  KDF, 8 years unmaintained, ~10x slower than BigInt (jsbn).

### 2.2 (b) Self-contained SRP-6a — **recommended** (`src/srp.ts`, `src/srp-groups.ts`, `src/password-auth.ts`)

Validation **[executed]** (`test/srp.test.ts` 11 tests, `test/password-auth.test.ts` 14 tests):

- **RFC 5054 Appendix B vectors** (SHA-1, 1024-bit group): `k`, `x`, `v`, `A`, `B`, `u` and the premaster
  secret on both sides match. Source of the vectors: mozilla/node-srp `test/test_rfc_5054.js`
  (`refs/dl/node-srp-test_rfc_5054.js`); rfc-editor.org is not reachable from the sandbox, so the RFC
  text itself was not read.
- **Groups**: constants generated from node-srp `lib/params.js`, cross-checked: the 2048-bit modulus is
  identical to the one in `secure-remote-password`; the 3072-bit modulus is identical to
  `crypto.getDiffieHellman('modp15').getPrime()` (RFC 3526 group 15) with generator 5 as RFC 5054 says;
  for all three groups `checkPrimeSync(N)` and `checkPrimeSync((N-1)/2)` are true and `g^q ≡ -1 (mod N)`
  (g is a primitive root).
- **Interop**: with the library's unpadded `k`, our `clientPremaster` / `serverPremaster` produce the same
  `K = SHA256(S)` as `secure-remote-password` in both roles (two independent implementations agree on the
  2048-bit arithmetic).
- `hkdf32` equals `crypto.hkdfSync` (RFC 5869).

Protocol (`src/password-auth.ts`): suite `rfc5054-3072/sha256/scrypt`, fixed for protocol v1 (no
negotiation → no downgrade).

```
viewer (SRP client)                                   host (SRP server; stores {salt, kdf, verifier})
clientStart()             -- PakeStart{suite, A} -->   serverChallenge(record, start, context)
clientProof(pw, ...)      <-- PakeChallenge{suite, kdf, salt, B} --
                          -- PakeProof{M1} -->         serverVerify(state, proof) -> {ok, sessionKey, PakeConfirm} | {ok:false}
clientVerify(state, ...)  <-- PakeConfirm{M2} --
```

- `createVerifier(password, kdf?) → { v:1, suite, kdf:{N,r,p}, salt (16 B, b64u), verifier (384 B, b64u) }`.
- `x = scrypt(NFKC(password), salt, N, r=8, p, dkLen=32)`; `v = g^x`; 256-bit ephemerals;
  `k = H(N | PAD(g))`, `u = H(PAD(A) | PAD(B))`; `A`, `B` must be exactly 384 bytes, in `[1, N-1]`.
- `th = SHA-256(encodeFields('GalmaDesk/v1/srp-transcript', [suite, N, r, p, salt, A, B, context]))`
  where **`context` = handshake transcript hash** (session id, both ids, both identity keys, both nonces).
- Keys: HKDF-SHA256(ikm = PAD(S), salt = th) with three labels → client-confirm key, server-confirm key,
  32-byte `sessionKey`. `M1 = HMAC(clientKey, th)`, `M2 = HMAC(serverKey, th)`; constant-time comparison.
- The host sends `M2` only after a valid `M1`; a challenge state is single-use (one guess per challenge).
- The viewer **bounds the KDF parameters it receives** (`N` power of two in 2^14..2^18, `r = 8`,
  `p` 1..4 → at most 256 MiB): otherwise a fake host makes the viewer allocate arbitrary memory.
- Tests cover: correct password (same key on both sides), fresh keys per run, wrong password, NFKC
  equivalence (precomposed vs decomposed input), context mismatch (MITM swapped identity keys),
  tampered salt / B / kdf / A / M1 / M2, replayed proof on a consumed challenge, A or B = 0 / N /
  wrong length, hostile KDF parameters, unknown suite.

Cost **[executed]**:

| | Node 22.24 (OpenSSL) | Electron 45 main (BoringSSL) |
|---|---|---|
| scrypt N=2^14, r=8, p=1 (16 MiB) | 32.5 ms | 59.8 ms |
| scrypt N=2^15 (32 MiB) | 68.3 ms | 136 ms |
| **scrypt N=2^16 (64 MiB) — default** | **142 ms** | **275-310 ms** |
| scrypt N=2^17 (128 MiB) | 286 ms | 559-590 ms |
| scrypt N=2^18 (256 MiB) | 581 ms | 1128 ms |
| `g^e mod N`, 3072-bit, 256-bit e (BigInt) | 1.7 ms | 1.7 ms |
| `clientStart` | 2.7 ms | 2.5-3.3 ms |
| `serverChallenge` (3 modexps) | 11.8 ms | 11.1-13.5 ms |
| `clientProof` incl. scrypt 2^16 | 153 ms | 288-312 ms |
| `serverVerify` | 0.12 ms | 0.11 ms |
| wire (JSON) | start 557 B, challenge 619 B, proof 52 B | |

- **BoringSSL's scrypt is ~2x slower than OpenSSL's** on this machine; the viewer (Electron) pays it once
  per login attempt, the host once when the password is set. `crypto.scrypt` (async) runs on the libuv
  pool, so the main process is not blocked.
- **`maxmem` must be passed**: with Node's default (32 MiB) scrypt throws at N=2^15, r=8 in both runtimes
  (`memory limit exceeded` / `MEMORY_LIMIT_EXCEEDED`). The code passes `128*N*r + 1 MiB`.
- Default chosen: `N=2^16, r=8, p=1` (64 MiB, ≈0.3 s in Electron here). The record stores the parameters,
  so raising to 2^17 later needs no protocol change. (2^17 is the figure of the OWASP password-storage
  cheat sheet as far as I remember — **[recalled]**, not checked.)
- The KDF only matters when the verifier file is stolen from the host. It does **not** matter against an
  active attacker: SRP gives exactly one online guess per run regardless of KDF strength **[inferred]**
  (a fake host that embeds a guess `v'` in `B = k·v' + g^b` can only compute `S` when the guess is right).

Residual caveats: BigInt arithmetic is not constant-time (single-use ephemerals; remote timing on one
handshake is not practical, local side channels are out of scope); BigInt/strings cannot be zeroised.

`AttemptLimiter` (same file) — host-side lockout that is not a free DoS: per-viewer-key exponential
back-off after 3 failures (30 s doubling to 1 h) **plus** a global cap (10 failures / 10 min) because
identity keys are free to mint; keys that authenticated successfully before are exempt from the global
cap, so an attacker cannot lock the owner out. Worst case ≈1440 guesses/day against a host.
`generateSessionPassword()`: 8 characters from a 31-symbol unambiguous alphabet (39.6 bits).

### 2.3 (c) Other PAKEs on npm

| package | finding |
|---|---|
| `@serenity-kit/opaque@1.1.0` (published 2026-02-01, MIT, 15 versions) | **[executed]** OPAQUE round trip in Node 22: registration 201 ms, login 185 ms (argon2id "memory-constrained" default), wrong password → `finishLogin` returns undefined, tampered `finishLoginRequest` rejected. One 435 KB JS file with embedded WASM (Rust `opaque-ke`), ristretto255 **[read-docs: its README]**. Wire: 128 / 427 / 86 chars. Credible alternative; a WASM black box rather than ~500 auditable lines. |
| `@cloudflare/opaque-ts@0.7.5` | pins `@noble/hashes@0.4.4`, which npm flags "Upgrade to v1.0.0 or higher for audited package" **[executed: npm install warning]**, plus `sjcl`. Not chosen. |
| `spake2@1.0.2`, `@niomon/spake2@1.0.4` | elliptic + bn.js + scrypt-js, registry metadata last touched 2022. Not evaluated further. |
| `@noble/curves@2.5.2` (2026-12-22) | ships `abstract/oprf` and `frost`, **no** SPAKE2 / CPace / OPAQUE **[executed: package listing]**; building one on top is more custom crypto than SRP. |
| `tssrp6a@3.0.0`, `fast-srp-hap@2.0.5` | SRP implementations; not evaluated (time). |

### 2.4 Recommendation

Use the self-contained SRP-6a in `src/password-auth.ts`: zero dependencies, RFC-vector-validated,
cross-checked against a second implementation, transcript-bound, identical behaviour on OpenSSL and
BoringSSL. Keep `@serenity-kit/opaque` as the documented upgrade path if an externally audited PAKE is
required later (the four-message shape is the same).

---

## 3. Review of the handshake draft

Attacker models: **(S)** the signaling server is malicious or compromised — it reads, drops, reorders,
replays and forges every signaling message, controls the id↔key table, the `from` field, presence and
the ICE-server list; **(N)** a network attacker on the path to the server (TLS stops it unless it has a
certificate) or on the media path (DTLS-SRTP stops it).

### 3.1 Concrete flaws

**F1 — Interactive mode: first contact is fully MITM-able by (S). [critical]**
Nothing authenticates the identity keys the first time two devices meet. The server replaces `viewerPub`
towards the host and `hostPub` towards the viewer, terminates DTLS on both sides with its own
certificates and proxies video and input. Every signature verifies, because each side verifies against
the substituted key. TOFU only helps on later connections, and in the draft only the viewer pins.
The SAS as drafted does not save this: it exists only after offer/answer (after the user already clicked
Accept) and it is grindable (F2).

**F2 — A short SAS "derived from both fingerprints" is grindable. [high]**
The MITM chooses values on both sides (its keys, nonces, certificates) after seeing the victims' values
and searches for a collision: birthday cost `2^(bits/2)`. Demonstrated in `test/handshake.test.ts`: a
6-digit SAS collision was found after **747 tries per side** **[executed]**; a 40-bit SAS needs ~2^20.
A short SAS is only sound with a commitment so that nobody can adapt.

**F3 — The accept dialog shows an identity only the server vouches for. [high]**
A 9-digit id is a locator, not an identity: the server can bind any key to any id, and 30 bits cannot be
self-certifying. Showing "123 456 789 wants to connect" as if it were verified invites social engineering.

**F4 — Renegotiation / ICE restart is unspecified, and unauthenticated re-offers are a hijack vector. [high]**
**[executed in Electron 45.8.2]**: after a connected session, `setRemoteDescription()` **accepted** an
ICE-restart offer whose `a=fingerprint` had been replaced; the receiver's `RTCDtlsTransport` went from
`connected` back to `connecting` and the data channel closed — i.e. libwebrtc tears DTLS down and will
re-handshake with whatever certificate the new SDP names. Whoever can inject one later offer or answer
can redirect the session unless later descriptions are authenticated exactly like the first.

**F5 — One identity key, two purposes, no domain separation: the registration signature is a signing oracle. [high]**
"Registration = signature over a server nonce": the server picks the bytes that get signed. If the
session signatures are over `H(transcript) || fingerprint` with no fixed prefix, a malicious server can
hand a device a "nonce" that *is* such a byte string and obtain a valid session signature from it, then
impersonate that device (also against peers that pinned its key). Same for a cross-server relay: server A
forwards server B's nonce and registers at B as the victim.

**F6 — What is signed is under-specified. [medium]**
`H(transcript: ...) || fingerprint(s)` with plain concatenation is ambiguous; the device ids are missing;
the protocol version and the authentication modes offered are missing (downgrade / UI confusion); the
message type (offer vs answer) is missing; there is no sequence number; and only the fingerprints are
covered — everything else in the SDP (setup role, ICE credentials, inline candidates, directions,
m-lines) is malleable, and the verifier depends on its SDP parser agreeing with Chromium's.

**F7 — No proof of possession before the host prompts. [medium]**
The viewer first proves its key when it signs the *answer*: after the user accepted and after the host
produced an offer (ICE gathering started, candidates exposed). A replayed or forged `connect-request`
naming a pinned viewer key shows "known device wants to connect"; accepting leaks the host's candidates
to the forger even though no session results, and it trains users to accept.

**F8 — Password mode: the HMAC must be mandatory, and SRP should be bound to the transcript. [medium]**
The design is sound only if (a) the session's mode is local state and a description *without* a valid MAC
is rejected (not "verify the HMAC if present"), in both directions, before `setRemoteDescription`; and
(b) the MAC covers the same full transcript as the signature. Binding the transcript into the SRP proofs
themselves (as `src/password-auth.ts` does via `context`) makes a key-substituting relay fail at the PAKE
step instead of relying on a later step.

**F9 — Lockout as drafted is a denial-of-service lever. [medium]**
Ids are enumerable (9 digits) and keys are free, so "lock after N wrong passwords" lets anyone disable a
host's unattended access. Server-side limits do not count against (S).

**F10 — ICE candidates and SDP are visible to and malleable by the server. [medium/low]**
Not a confidentiality break (DTLS is pinned), but: the server learns LAN and public addresses of both
ends; injected candidates make a peer send connectivity checks to attacker-chosen addresses and can
steer the media path through attacker relays (traffic analysis) or blackhole it.

**F11 — Weak fingerprints and odd SDPs. [low]**
**[executed]** Chromium 156 accepts an SDP whose only fingerprint is `sha-1`, and accepts `SHA-256` with
lowercase hex; it rejects an SDP with no fingerprint ("Called with SDP without DTLS fingerprint").
`RTCCertificate.getFingerprints()` returns lowercase hex, RTCStats uppercase.

**F12 — Consent UI hazards. [low, product]**
Request flooding ("accept fatigue"), and a dialog that appears while the user is typing or clicking and
takes focus (an Enter / Space / click lands on Accept).

### 3.2 Answers to the specific questions

**Is fingerprint binding sufficient to stop a relaying MITM?**
Yes for confidentiality and integrity of media and input, *provided* (1) the keys that sign the
fingerprints are themselves authenticated (pin, SAS or PAKE — F1), (2) the exact verified SDP string is
what is applied, (3) every later description is protected the same way and the fingerprint may not
change within a session (F4), (4) weak fingerprints are refused (F11). A pure relay (e.g. via TURN) that
forwards DTLS unchanged learns nothing; an attacker cannot sit inside DTLS without a certificate that
matches a signed fingerprint. Observed negotiation **[executed]**: DTLS 1.3 (`tlsVersion: FEFC`),
`TLS_AES_128_GCM_SHA256`, `SRTP_AES128_CM_HMAC_SHA1_80`. Fingerprint binding does not stop first-contact
key substitution, a user accepting the wrong peer, traffic analysis or DoS.

**Replay / reflection / unknown-key-share?**
- Replay: both sides contribute a fresh 32-byte nonce to the transcript, so signatures are never valid
  for another run; SDP envelopes carry a strictly increasing `seq`; registration signatures include the
  per-connection server nonce.
- Reflection: role (`viewer` / `host`) and type (`offer` / `answer`) are inside the signed data
  (tests: a host signature does not verify as a viewer signature, an offer not as an answer).
- Unknown key share / identity misbinding: both identity keys **and** both ids are in the transcript, the
  transcript hash is in every signature, MAC and in the SRP proofs.
- Cross-protocol: one domain-separation label per purpose (F5).

**What exactly should be signed?** (`src/handshake.ts`, `src/encoding.ts`)
All inputs go through `encodeFields(label, fields)` (length-prefixed, label first):

```
TH       = SHA-256(encodeFields('GalmaDesk/v1/handshake',
             [1, sessionId(16), viewerId, hostId, viewerPub(32), hostPub(32), viewerNonce(32), hostNonce(32), authModes]))
hello    : Ed25519 over encodeFields('GalmaDesk/v1/transcript-signature', [role, TH])        (both sides, before any prompt)
sdp      : Ed25519 over encodeFields('GalmaDesk/v1/sdp', [TH, role, type, seq, SHA-256(exact sdp string), canonical fingerprint])
           + HMAC-SHA256(K_pake, same bytes) when the session was authorised by password (mandatory then)
register : Ed25519 over encodeFields('GalmaDesk/v1/register', [serverName, serverNonce(32), devicePub])
```

Sign the digest of the **whole SDP string** and pass that same string, unmodified, to
`setRemoteDescription`. Then nothing security-relevant depends on SDP parsing.

**Should ICE candidates be protected?**
Not needed for media security. Recommended anyway, cheaply: (a) do not create the offer / start gathering
before authorisation (the draft already does this); (b) either wait for gathering to finish (or a 1-2 s
cap) and ship candidates inside the signed SDP, or trickle each candidate in an envelope signed like the
SDP (33 µs per signature); (c) better, encrypt all post-hello signaling end to end (ephemeral X25519
authenticated by the hello signatures → AEAD), so the server sees neither SDP nor addresses — a clean
hardening step, optional for v1. Offer `iceTransportPolicy: 'relay'` as a privacy setting.

**What should the SAS cover and how long?**
It should cover `TH` — protocol version, session id, both ids, both identity keys, both nonces, offered
auth modes — not the DTLS fingerprints (those are signed by the keys the SAS authenticates, and are not
known before authorisation). With the nonce commitment below, **6 decimal digits** (`shortAuthString`,
shown as `123 456`) give a blind 10^-6 success chance per attempt, each failure being visible to both
users. Without a commitment no human-sized code is safe (F2). Show it **inside the accept dialog and on
the viewer's waiting screen, before the decision**.

**ICE restarts / renegotiation — how are they signed?**
- Preferred: once the control data channel is open, carry all later offers/answers/candidates over it
  (already authenticated and encrypted end to end; the server is out of the loop).
- When the peer connection is dead and an ICE restart must go through the server: same envelope with
  `seq = last + 1`, same `TH`, same MAC rule. `openSdp()` rejects `seq <= lastSeq` and **any change of
  the DTLS fingerprint** (an `RTCPeerConnection` keeps its certificate for life, so a legitimate restart
  never changes it). Tests: restart with new ufrag accepted, replay refused, correctly signed
  certificate swap refused.
- A brand-new `RTCPeerConnection` is a new session: new session id, nonces, hello signatures and
  authorisation (see open questions for silent re-authorisation).

**How to extract fingerprints robustly?** (`src/sdp-fingerprint.ts`, 12 tests incl. the real Chromium SDPs)
Real Chromium 156 offers/answers **[executed]**: CRLF line endings, `a=group:BUNDLE 0 1 2`, the same
`a=fingerprint:sha-256 <UPPERCASE:HEX>` at **media level in every m-section**, none at session level.
The parser is deliberately stricter than RFC 8122 and fails closed:
- lines split on CRLF or LF; bare CR, NUL, other control characters and U+2028/2029 reject the SDP
  (two parsers must not see different line structures);
- effective fingerprint of an m-section = its media-level lines, else the session-level lines; every
  active section (port ≠ 0) must have one and must use `UDP/TLS/RTP/SAVPF` or `UDP/DTLS/SCTP`;
- **exactly one distinct fingerprint** in the whole SDP, `sha-256` (or `sha-384`/`sha-512`) with the right
  length; `sha-1`/`md5` refused; algorithm and hex case are canonicalised;
- anything that merely *looks like* a fingerprint line (`a=Fingerprint:`, extra spaces, leading space,
  missing colons) rejects the SDP — Chromium would ignore some of these, we refuse them.
Belt and braces after connect: compare the pinned fingerprint with the certificate DTLS really used.
**[executed]** both `getStats()` (`transport.remoteCertificateId` → `certificate.fingerprint`) and
`SHA-256(sender.transport.getRemoteCertificates()[0])` equal the fingerprint in the peer's SDP.

**How to stop a malicious server from showing a wrong viewer id in the accept dialog?**
Cryptography cannot make a 9-digit id authentic; the dialog must stop presenting it as such:
1. Never render the server's `from`. Render the id the viewer **signed** (it is in `TH`) plus the status
   of its key: *known device "Ana's laptop" (key matches pin)* / ***NEW device*** / ***KEY CHANGED***
   (blocked by default), plus the key fingerprint and the 6-digit code.
2. Pin on **both** sides (host keeps an address book of viewer keys), not only viewer → host.
3. First contact is verified out of band: the two people compare the 6-digit code (they are normally on
   the phone already), **or** use a one-time session password shown on the host (PAKE gives mutual
   authentication with no code to compare) — make that the default support flow.
4. Unattended access: optionally require the viewer key to be on a paired-devices allowlist in addition
   to the password.
5. Optional for power users: accept the full key fingerprint instead of the id as the address.

### 3.3 Proposed handshake (draft + fixes)

```
V→S→H  connect-request { v:1, sessionId(16B, random by viewer), viewerId, hostId, viewerPub,
                         commitV = SHA-256(encodeFields('GalmaDesk/v1/nonce-commit',[nonceV])), want:'interactive'|'password' }
        host: rate-limit / block-list per viewerPub BEFORE anything else
H→S→V  connect-ack     { hostPub, nonceH(32B), authModes:'interactive,password' }
V→S→H  connect-open    { nonceV, sigV = Sign_V('viewer', TH) [, pake-start{A}] }
        host: check commitV, sigV; look up pin for viewerPub; SAS = shortAuthString(TH)
H→S→V  connect-auth    { sigH = Sign_H('host', TH) [, pake-challenge{salt,kdf,B}] }
        viewer: check sigH and its pin for (hostId → hostPub); show the same SAS
   interactive : host dialog (signed id, pin status, fingerprint, SAS) → Accept / Deny
   password    : V→H pake-proof{M1};  H→V pake-confirm{M2}   → K, bound to TH; AttemptLimiter on the host
H→S→V  sdp{ type:'offer',  seq:1, sdp, sig [, mac] }     (only now does the host create the offer / gather ICE)
V→S→H  sdp{ type:'answer', seq:1, sdp, sig [, mac] }
   both: openSdp() → setRemoteDescription(exact string); after 'connected' compare the real remote
         certificate fingerprint with the pinned one; start media / accept input only after that
later : renegotiation over the data channel, or seq+1 envelopes through the server for ICE restart
```

Why the commitment works: the MITM must send its own commitment to the host before it sees `nonceH`, and
must send its `nonceH'` to the viewer before the viewer reveals `nonceV`; neither side's SAS can be
steered, so the two codes match with probability 10^-6 **[inferred]** (standard commit-then-reveal SAS
argument; the implementation is tested for binding and field coverage, the bound itself is not something
a test can prove).

Additional rules: reject `v` ≠ 1; pending requests expire (30-60 s); one pending dialog per viewer key
and a global cap; the Accept button is never the default button and is enabled after a short delay;
"block this device"; notify the host user about failed password attempts; SRP counts a failure only on a
wrong `M1`; on key change the viewer blocks (not merely warns) for unattended sessions.

---

## 4. Signaling server building blocks

### 4.1 Skeleton — `src/server.ts` (ws@8.23.4), `test/server.test.ts` (12 integration tests)

- One `http.Server`: `GET /health` → 200 JSON (`503` + `status: "draining"` during shutdown), `/ws`
  without upgrade → 426, anything else → 404; `headersTimeout` 10 s, `requestTimeout` 15 s.
- `WebSocketServer({ noServer: true, maxPayload: 64 KiB, perMessageDeflate: false, clientTracking: false })`
  with a manual `upgrade` handler: path check, shutting-down check, global connection cap, **per-IP
  concurrent-connection cap**, **per-IP connect token bucket** → `429` with `Retry-After` before the
  WebSocket handshake is even accepted. ws 8.23.4 also has `maxBufferedChunks`, `maxFragments`,
  `maxPendingAutoPongs`, `closeTimeout`, `autoPong` **[read-source: lib/websocket-server.js]**.
- Protocol (JSON text frames): `hello{v, server, nonce, heartbeatMs, maxPayload}` →
  `register{pub, sig}` (signature over `encodeFields('GalmaDesk/v1/register',[serverName, nonce, pub])`)
  → `registered{id, created}`; `relay{to, data, ref?}` → `relay{from, data}` (the server sets `from` from
  the authenticated connection); `ice{}` → `ice{iceServers, ttlSec}`; `error{code}` with `offline`,
  `busy`, `rate-limited`, `bad-message`, `bad-signature`. Close codes: 1001 shutdown, 1008 policy,
  1009 too big (ws does this itself), 1013 try later, 4001 replaced by a newer connection, 4002 register timeout.
- **Heartbeat**: every 25 s each connection that has not ponged since the previous ping is
  `terminate()`d, the others are pinged → dead sockets disappear within 50 s. Test: a client created with
  `autoPong: false` is closed with 1006 while a normal client stays connected.
- **Rate limiting**: per-connection message bucket (burst 60, 20/s) — excess messages are dropped (never
  queued), the client is told at most once per second, persistent flooding closes with 1008; per-IP
  connect bucket (burst 30, 1/s); per-IP **new-device** bucket (10 new keys per hour; known keys are not
  limited); 64 concurrent connections per IP. Keys are the IPv4 address or the IPv6 /64.
- **Trust proxy**: `trustedProxyHops` = number of proxies you operate; the client address is the n-th
  `X-Forwarded-For` entry **from the right**; with 0 the header is ignored. Test: a spoofed left entry
  (`6.6.6.6, 203.0.113.1`) is ignored.
- **Backpressure**: a relay towards a socket whose `bufferedAmount` exceeds 256 KiB is refused with
  `busy` (per-connection send memory ≤ highWaterMark + maxPayload); a receiver that stays stuck stops
  answering pings and is removed by the heartbeat; a 2 MiB hard cap terminates as a safety net. Test
  **[executed]**: 1961 × 48 KiB sent to a receiver that stopped reading → 88 relayed (kernel buffers),
  1853 `busy`, receiver terminated by the heartbeat, server RSS 73 → 95 MiB.
- **Graceful shutdown**: stop accepting, `close(1001)` to every client, wait up to `graceMs`, terminate
  the rest, close the store. `src/server-main.ts` wires SIGTERM/SIGINT; exit code 0 observed.
- New registrations are answered only after `store.flush()` (the id is durable before the client sees it).
- A new connection for an already-connected device id replaces the old one (reconnect after a half-dead TCP).
- The server bundles into one 165 KB ESM file (`out/server.bundle.mjs`) — the `createRequire` banner is
  needed because `ws` is CommonJS; started, answered `/health`, shut down on SIGTERM **[executed]**.

Two bugs found by the tests/benchmarks and fixed (both are instructive):
1. A "hard watermark → terminate" branch after the `busy` branch was unreachable by construction
   (refusing relays keeps the queue below it); the heartbeat is what removes a stuck receiver.
2. `JsonFileRegistry.flush()` arriving while a write was in flight was left to an `unref()`ed debounce
   timer: slow under load and, in a process with no other handles, never resolved. Now the follow-up
   write starts immediately (group commit) — regression test added.

### 4.2 Load test **[executed]** — `bench/load-test.ts`, `out/load-test-2000-json.json`

Server as a separate process (Node 22.24, `node src/server-main.ts`), one client process driving 2000
WebSocket clients over loopback, each with its own Ed25519 identity and its own simulated address
(`X-Forwarded-For` + `TRUST_PROXY_HOPS=1`, default per-IP limits in force; the per-connection message
limit was raised for the throughput phase only).

| metric | JSON store | SQLite store |
|---|---|---|
| connect + signature check + new registration (durable) for 2000 clients | 0.98 s (≈2030/s) with the final code; 1.95 s before the group-commit fix of §4.1 | 1.32 s (≈1520/s) |
| latency at low rate, 1.2 KiB relay, p50 / p99 (two runs) | 1.9-3.4 ms / 6.5-18 ms | 1.3 ms / 5.6 ms |
| throughput, window of 8 in flight per client (two runs) | 400 000 msgs in 5.47 s / 4.48 s = **73 100 - 89 300 msg/s** (84-102 MiB/s) | 100 000 msgs in 1.13 s = 88 700 msg/s |
| server CPU during the blast | 0.69-0.80 of one core | — |
| `busy` / rate-limited | 0 / 0 | 0 / 0 |

Memory (server RSS): 83 MiB idle when running the `.ts` sources directly (52 MiB for the esbuild
bundle), **110 MiB with 2000 registered idle connections (≈14 KiB per connection)**, 209 MiB after
relaying 509 MB (not returned to the OS afterwards; heap 20-25 MiB). The single client process was the
bottleneck, so 73-89 k msg/s is a lower bound for the server. Run-to-run variation is large because other
agents share this machine; `out/load-test-2000-json.before-registry-fix.json` keeps the first run. Real signaling load is a few messages per
session; one small instance is far beyond what this product needs.

### 4.3 Registry persistence — `src/registry-store.ts`, `bench/registry-bench.ts`

node:sqlite status:
- Node 22.24.0 **[executed]**: `require('node:sqlite')` works **without a flag**, exports
  `DatabaseSync, StatementSync, constants, backup`, prints
  `ExperimentalWarning: SQLite is an experimental feature and might change at any time` once
  (suppress with `--disable-warning=ExperimentalWarning`). SQLite 3.54.1.
- **[read-docs]** nodejs/node `doc/api/sqlite.md`: v22.x "Stability: 1.1 - Active development", unflagged
  since v22.13.0; v24.x "Stability: 1.2 - Release candidate" since v24.15.0; `main`: "Stability: 2 -
  Stable" as of v27.
- Node 24.24.0 (Electron as Node) **[executed]**: works, **no warning**; same store code, same results.
  It also loads inside Electron 45's main process.

| store (devices) | bulk register | one durable registration (median) | lookup by key | reopen | file |
|---|---|---|---|---|---|
| JSON (10 k) | 2.6 µs each + 53 ms flush | 7.8 ms | 0.04 µs | 28 ms | 0.84 MiB |
| JSON (100 k) | 2.6 µs each + 80 ms flush | **82 ms** | 0.07 µs | 213 ms | 8.4 MiB |
| SQLite `synchronous=FULL` (10 k) | 112 µs each | 0.08 ms | 3.5 µs | 6.5 ms | 1.3 MiB |
| SQLite `synchronous=NORMAL` (10 k) | 31 µs each | 0.01 ms | 3.2 µs | 4.2 ms | 1.3 MiB |
| SQLite `synchronous=NORMAL` (100 k) | 43 µs each | 0.01 ms | 4.4 µs | 1.4 ms | 12.9 MiB |

Caveat: fsync is suspiciously cheap on this container's filesystem (0.08 ms per FULL commit), so absolute
durable-write numbers are optimistic; the structural result stands — the JSON snapshot rewrites the
whole file per durable registration (linear in registry size, `JSON.stringify` on the event loop),
SQLite does not.

Both stores pass the same parametrised suite (idempotent per key, id-collision retry, restart
persistence, malformed keys rejected). JSON extras: group commit (500 registrations → ≤ 3 writes), file
0600, a half-written temp file is ignored and removed, **a corrupt or inconsistent file makes the server
refuse to start** (starting empty would hand existing ids to new keys).

**Recommendation:** ship both behind `RegistryStore`. Run the server on **Node 24 LTS (≥ 24.15)** and
default to **`SqliteRegistry`** (WAL, `synchronous=FULL`, `STRICT` table, `INTEGER PRIMARY KEY` id,
`UNIQUE` key): O(log n) durable inserts, no full rewrites, room for more tables (bans, audit, pairing).
Keep `JsonFileRegistry` as the no-surprise fallback for Node 22 or very small installs (fine up to a few
tens of thousands of devices). Make the choice an explicit setting (`STORE=sqlite|json`), never
auto-switch formats. Ids must never be reassigned to another key.

---

## 5. TURN and deployment

### 5.1 coturn REST-API credentials — `src/turn-credentials.ts`, `test/turn-credentials.test.ts`

**[read-source]** coturn master (4.19.2) `src/apps/relay/userdb.c` (`refs/dl/coturn-userdb.c` lines
331-360, 539-606), `examples/etc/turnserver.conf` lines 330-373, `README.turnserver` lines 871-879:

```
username   = "<unix seconds at which the credential EXPIRES>:<user id>"
credential = base64( HMAC-SHA1( key = static-auth-secret, message = username ) )
```

- the part before the separator is the timestamp when it is all digits; the server refuses when
  `timestamp < now`; `SHATYPE_DEFAULT = SHATYPE_SHA1`; the key is `strlen(secret)` bytes of the secret
  **as text** (do not hex-decode it; no NUL/newline in it).
- Known answer **[executed]**: secret `north`, username `1700003600:123456789` →
  `7weQw0kBEyjXYqF9N9xZljRuBfU=`, identical from the Node code and from
  `printf '%s' '1700003600:123456789' | openssl dgst -sha1 -hmac north -binary | base64`.
- **Not verified against a running coturn** (no binary, no Docker in the sandbox).

```ts
import { createHmac } from 'node:crypto';
const expiresAt = Math.floor(Date.now() / 1000) + 3600;
const username = `${expiresAt}:${deviceId}`;
const credential = createHmac('sha1', TURN_SECRET).update(username).digest('base64');
```

ICE-server JSON handed to clients (`iceServersFor()`), passed verbatim to `new RTCPeerConnection({ iceServers })`:

```json
{ "t": "ice", "ttlSec": 3600, "iceServers": [
  { "urls": ["stun:turn.example.org:3478"] },
  { "urls": ["turn:turn.example.org:3478?transport=udp", "turn:turn.example.org:3478?transport=tcp", "turns:turn.example.org:5349?transport=tcp"],
    "username": "1700003600:123456789", "credential": "7weQw0kBEyjXYqF9N9xZljRuBfU=" } ] }
```

Issue credentials only to registered devices, rate-limited, TTL ≈ 1 h (an allocation made before expiry
keeps working; fetch fresh credentials before an ICE restart).

### 5.2 coturn config and compose — `deploy/turnserver.conf`, `deploy/docker-compose.yml`, `deploy/Dockerfile`

Minimal config: `listening-port=3478`, `tls-listening-port=5349`, `min-port=49160`/`max-port=49200`,
`fingerprint`, `use-auth-secret`, `static-auth-secret=...`, `realm=...`, `cert`/`pkey`, quotas
(`user-quota`, `total-quota`, `max-bps`), `no-multicast-peers`, and `denied-peer-ip` for all private /
link-local ranges so the relay cannot be used to reach the hosting network. Every option name was
checked against the upstream example config; two that I first wrote from memory were wrong for current
coturn and were removed: `no-loopback-peers` (replaced by the opt-in `allow-loopback-peers`) and `no-cli`
(the CLI is now opt-in via `cli`). Compose uses `coturn/coturn:4.19` (a tag listed in coturn's docker
README) with `network_mode: host`, as that README recommends for the relay port range.

### 5.3 TLS termination and WebSocket idle timeouts

- Terminate TLS in front (Caddy / nginx / PaaS edge); the Node process speaks plain HTTP on a private
  port and must be reachable **only** through the proxy (otherwise `X-Forwarded-For` is forgeable). Set
  `TRUST_PROXY_HOPS` to the exact number of proxies (1 for Caddy or nginx alone, 2 behind a CDN + proxy).
- **nginx** **[read-source: `ngx_http_proxy_module.c`]**: `proxy_read_timeout` and `proxy_send_timeout`
  default to 60 000 ms — an idle proxied WebSocket is cut after 60 s. `deploy/nginx-signaling.conf` sets
  75 s and overwrites `X-Forwarded-For` with `$remote_addr`.
- **Caddy** **[read-source: `reverseproxy.go`, `directives.go`]**: `stream_timeout` default "no timeout";
  streams **are closed on config reload** unless `stream_close_delay` is set; `X-Forwarded-For` from
  untrusted clients is dropped and the peer address appended. In the default directive order `respond`
  runs before `reverse_proxy`, so `deploy/Caddyfile` uses mutually exclusive `handle` blocks.
- Other edges **[recalled, not verifiable here]**: Cloudflare ≈100 s idle, AWS ALB 60 s default idle
  timeout, Heroku router 55 s, Azure load balancer 4 min, many home NATs 30-120 s for idle TCP.
- **Heartbeat: server ping every 25 s** (with the automatic pong this is traffic in both directions).
  It survives all of the above with a 2x margin; dead peers are reaped within 50 s. Clients should
  additionally reconnect with jittered exponential back-off (1 s → 30 s) and treat close code 1001 /
  1013 as "retry soon", 4001 as "another instance of this device connected".

---

## 6. Things not done / limits of this spike

- No real keyring (libsecret / KWallet), Windows DPAPI or macOS Keychain run: only the Linux
  no-keyring behaviour was executed.
- coturn, Docker, Caddy and nginx configs were written and cross-read against upstream sources, not run.
- RFC 5054 itself was not reachable; vectors and group constants come from mozilla/node-srp and were
  cross-validated (second library, node's modp15, primality tests).
- The load test drives all clients from one process on the same machine (lower bound; no TLS, no proxy).
- No third-party review of the handshake; the SAS security bound is an argument, not a proof.
- Observed in passing: Electron made background requests to `redirector.gvt1.com` and `www.google.com`
  during the runs (blocked by the sandbox proxy) — not investigated here.

## 7. Test inventory (out/vitest-full.txt)

| suite | tests |
|---|---|
| `test/identity.test.ts` | 10 |
| `test/srp.test.ts` | 11 |
| `test/password-auth.test.ts` | 14 |
| `test/sdp-fingerprint.test.ts` | 12 |
| `test/handshake.test.ts` | 10 |
| `test/secret-store.test.ts` | 8 |
| `test/rate-limiter.test.ts` | 8 |
| `test/registry-store.test.ts` | 12 |
| `test/turn-credentials.test.ts` | 4 |
| `test/server.test.ts` | 12 |
| **total** | **101 passed, 0 failed** (vitest 5.1.2, Node 22.24.0, 3.1 s) |
