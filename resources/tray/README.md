# Tray icons

PNG exports of `build/brand/tray.svg` (idle), `tray-active.svg` (session active, state carried by
shape: a solid dot) and `tray-active-color.svg` (same, amber dot for trays that keep colours).
Electron cannot load SVG tray images, so only these PNGs are used at runtime.

Naming: `tray-<state>-<ink>-<size>.png`

- state: `idle` | `active` | `active-color`
- ink: `black` (light panels) | `white` (dark panels)
- size: 16, 20, 24, 32, 48, 64 px. `-16@2x`, `-24@2x` and `-32@2x` are the 32 / 48 / 64 px renders
  under Electron's HiDPI naming, so `nativeImage.createFromPath('tray-idle-black-16.png')` picks up
  the 2x representation by itself.

macOS template images (black + alpha, tinted by the system): `trayTemplate.png`,
`trayActiveTemplate.png`, each with an `@2x` sibling.

These files are checked-in assets; `npm run icons` does not regenerate them.
