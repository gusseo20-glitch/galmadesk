/**
 * (display, nx, ny) -> coordinates for the injector, as pure functions.
 *
 * The viewer sends the id of the display it is looking at and a position normalised to [0,1] over
 * that display's frame (sampled at pixel centres, src/shared/geometry.ts). The host converts with its
 * OWN geometry, per platform:
 *
 *   win32   physical pixels of the virtual desktop. The physical rectangle of a display comes from
 *           `screen.dipToScreenRect(null, display.bounds)`; it is never computed as DIP x scale factor
 *           (Chromium re-flows the DIP layout of secondary monitors).
 *   darwin  global display points = Electron DIP (`display.bounds`), fractional values allowed.
 *   linux   X11 root-window pixels: `display.nativeOrigin` + pixel offset inside the frame.
 *
 * The result never leaves the display: a hostile or buggy viewer cannot click elsewhere.
 */
import { clamp01, normalizedToHost } from '@shared/geometry'
import type { Platform } from '@shared/protocol'

export interface Point {
  x: number
  y: number
}
export interface Rect extends Point {
  width: number
  height: number
}

/** What the input pipeline needs to know about one display of this machine. */
export interface DisplayGeometry {
  id: string
  /** `display.bounds`: DIP. */
  bounds: Rect
  scaleFactor: number
  /** X11: origin of the display in root-window pixels (`display.nativeOrigin`). */
  nativeOrigin: Point
  /** Windows: `screen.dipToScreenRect(null, bounds)`; null on the other systems. */
  physicalBounds: Rect | null
  /** Size of the captured frame in physical pixels (what `DisplayInfo` announces). */
  pixelSize: { width: number; height: number }
}

/** Physical frame size of a display. Windows: the size of the physical rectangle; elsewhere size x scale. */
export function framePixelSize(bounds: Rect, scaleFactor: number, physicalBounds: Rect | null): { width: number; height: number } {
  if (physicalBounds) return { width: Math.max(1, Math.round(physicalBounds.width)), height: Math.max(1, Math.round(physicalBounds.height)) }
  return { width: Math.max(1, Math.round(bounds.width * scaleFactor)), height: Math.max(1, Math.round(bounds.height * scaleFactor)) }
}

/** Windows: physical virtual-desktop pixel. */
export function mapToWin32(display: DisplayGeometry, nx: number, ny: number): Point {
  const phys = display.physicalBounds
  if (!phys) throw new Error('win32 mapping needs the physical bounds of the display')
  return normalizedToHost(nx, ny, phys)
}

/** macOS: global display point (DIP). Fractional, kept strictly inside the display. */
export function mapToDarwin(display: DisplayGeometry, nx: number, ny: number): Point {
  const b = display.bounds
  const step = 1 / Math.max(1, display.scaleFactor) // one physical pixel, in points
  const inside = (n: number, size: number): number => Math.min(clamp01(n) * size, Math.max(0, size - step))
  return { x: b.x + inside(nx, b.width), y: b.y + inside(ny, b.height) }
}

/** X11: root-window pixel. */
export function mapToX11(display: DisplayGeometry, nx: number, ny: number): Point {
  return normalizedToHost(nx, ny, {
    x: display.nativeOrigin.x,
    y: display.nativeOrigin.y,
    width: display.pixelSize.width,
    height: display.pixelSize.height
  })
}

/** Coordinates to pass to `InputInjector.moveTo` on `platform`. */
export function mapToOsPoint(platform: Platform, display: DisplayGeometry, nx: number, ny: number): Point {
  if (platform === 'win32') return mapToWin32(display, nx, ny)
  if (platform === 'darwin') return mapToDarwin(display, nx, ny)
  return mapToX11(display, nx, ny)
}

/**
 * The same position in DIP screen coordinates, the space `BrowserWindow.getBounds()` uses on every
 * platform. Used by the own-window guard only.
 */
export function mapToDip(display: DisplayGeometry, nx: number, ny: number): Point {
  const b = display.bounds
  return { x: b.x + clamp01(nx) * b.width, y: b.y + clamp01(ny) * b.height }
}
