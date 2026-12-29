# GalmaDesk

**Remote help, always with your permission.**

GalmaDesk is a consent-based remote desktop application: see another computer's screen and operate
its mouse and keyboard over the network. One desktop app does both jobs (being helped and helping),
and a small signaling server that you host yourself lets two devices find each other.

The full documentation is in Spanish: [README.md](README.md),
[user guide](docs/GUIA-DE-USO.es.md), [security](docs/SEGURIDAD.es.md),
[self-hosting](docs/SELF-HOSTING.es.md). Technical documents are in English:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/PROTOCOL.md](docs/PROTOCOL.md),
[scripts/README.md](scripts/README.md) (packaging).

## Project status

Version **0.1.0, in development. Nothing has been released yet.** The design of version 1 is
settled and the application is being built. Linux packages (AppImage, deb) are built and started on
Linux; Windows installers are cross-built on Linux but have **not been run on Windows**; the macOS
package is configured but has **never been built or run**.

## Principles

- **Nobody connects without consent.** Every connection is accepted on screen by the person at the
  computer, or uses an unattended-access password that the owner set up on purpose. There is no
  stealth mode: an always-on-top indicator stays visible during a session, with a one-click
  disconnect, and the remote side cannot operate GalmaDesk's own windows.
- **End-to-end encryption.** Screen, input, clipboard, files and chat travel over WebRTC between the
  two devices. Each device has its own identity key; a 6-digit security code shown on both sides
  proves that nobody, including the server, sits in the middle. Known devices are remembered and a
  changed identity is flagged.
- **Self-hosted, no telemetry.** There is no public GalmaDesk server. Use the built-in local server
  on a home or office network, or run your own signaling server (plus coturn for networks that block
  direct connections).

## Version 1 scope

Connect by 9-digit ID; accept dialog with permissions (control, clipboard, files); unattended access
with a password (SRP, only a verifier is stored); screen video with display selection, quality
presets, fit modes and fullscreen with keyboard capture; text clipboard sync; file transfer in both
directions; text chat; recents and favourites; settings; tray; autostart; Spanish and English UI.

Not in version 1: audio, auto-update, one-time passwords, session recording, blanking the remote
screen or blocking its local input, mobile apps, more than one incoming session at a time.

## Known limits

- No public server: LAN mode with the built-in server, or your own server.
- Windows: no control of elevated windows, UAC prompts or the lock screen; no Ctrl+Alt+Del.
- macOS: needs the Screen Recording and Accessibility permissions.
- Linux: being controlled requires an X11 session; under Wayland the app can only connect to others.
- The Windows and macOS code paths are written from primary documentation but have not been
  executed on real machines yet.
- Installers are not code-signed or notarized: Windows SmartScreen ("More info" > "Run anyway") and
  macOS Gatekeeper (System Settings > Privacy & Security > "Open Anyway") will warn. Only install
  files from a source you trust.

## Quick start on a home network

1. On one computer: Settings > Network > enable the built-in local server and copy the address it
   shows (like `ws://192.168.1.20:42562/ws`).
2. On the other computer: Settings > Network > paste that address as the server URL.
3. Each computer now shows its ID. On the helping computer type the other one's ID and press
   Connect; on the other computer compare the security code and press Accept.

## Development

Node.js 22.12 or newer (24 recommended).

```
npm ci
npm run dev            # run the app in development mode
npm run typecheck && npm test
npm run test:e2e       # Linux: needs xvfb, openbox, xdotool
npm run build:server   # signaling server bundle in dist-server/
npm run dist:linux     # AppImage + deb in release/
npm run dist:win       # NSIS installer + portable exe (also from Linux, no Wine needed)
npm run dist:mac       # dmg + zip (macOS only)
```

## Licence

No distribution licence has been chosen yet. Third-party licences:
[THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
