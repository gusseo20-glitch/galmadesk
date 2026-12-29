# Design reference

The visual specification of the five windows.

- `mockups/*.html` — static mockups (open in a browser; states via URL parameters, see the comment at
  the top of each file, e.g. `home.html?theme=dark&state=offline`). They load `../design/*.css`,
  `../brand/logo.svg` and `assets/*.js` relatively, so keep this layout.
- `mockups/sheets/*.png` — contact sheets with every state of each window in both themes.
- `design/tokens.css`, `design/ui.css`, `design/icons.svg` — the design tokens, UI kit and icon set
  as delivered by the design spike. The app's own copies live in `src/renderer/shared/styles/` and
  `src/renderer/shared/icons/`; those are the ones to edit.
- `design/contrast.md` / `contrast.json` — WCAG contrast ratios of the token pairs.
- `brand/*.svg` — logo, wordmark and tray glyph sources (same files as `build/brand/`).
