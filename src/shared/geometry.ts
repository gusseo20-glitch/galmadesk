/**
 * Pointer coordinate mapping (normalised-coordinate math).
 *
 * Wire format idea: the viewer never sends host pixels. It sends a display id plus NORMALISED
 * coordinates in [0,1] relative to the captured display. The host turns them into whatever unit
 * its injector wants (physical px on Windows/X11, points on macOS) using its OWN display bounds.
 * This removes every client-side DPI / zoom / letterbox assumption from the protocol.
 *
 * Sample pointer positions at PIXEL CENTRES (clientX + 0.5 for integer coordinates): sampling on
 * pixel boundaries is off by one for some pixels at common widths (see the tests).
 *
 * Isomorphic and dependency-free: used by the viewer renderer and by the host main process.
 */

/** A rectangle in CSS px, same space as `getBoundingClientRect()`. */
export interface ViewBox {
  left: number
  top: number
  width: number
  height: number
}

/** Intrinsic size of the video stream (`videoWidth` / `videoHeight`). */
export interface VideoSize {
  width: number
  height: number
}

/** Bounds of one display in the virtual desktop, in the injector's unit (x / y may be negative). */
export interface DisplayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface NormalizedPoint {
  nx: number
  ny: number
}

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v)

/**
 * Viewer side. Pointer position (CSS px) -> normalised coords.
 * Assumes the <video> is rendered with `object-fit: contain` (letterbox / pillarbox);
 * `inside` is false when the pointer is on the bars (the result is then clamped to the edge).
 */
export function viewToNormalized(px: number, py: number, box: ViewBox, video: VideoSize): NormalizedPoint & { inside: boolean } {
  if (!(video.width > 0 && video.height > 0 && box.width > 0 && box.height > 0)) {
    return { nx: 0, ny: 0, inside: false }
  }
  const scale = Math.min(box.width / video.width, box.height / video.height)
  const shownW = video.width * scale
  const shownH = video.height * scale
  const offX = box.left + (box.width - shownW) / 2
  const offY = box.top + (box.height - shownH) / 2
  const nx = (px - offX) / shownW
  const ny = (py - offY) / shownH
  const inside = nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1
  return { nx: clamp01(nx), ny: clamp01(ny), inside }
}

/**
 * Host side. Normalised coords -> integer position inside one display, in the injector's unit.
 * Never returns a point outside the display: a hostile or buggy viewer cannot click elsewhere.
 */
export function normalizedToHost(nx: number, ny: number, display: DisplayRect): { x: number; y: number } {
  const fx = Number.isFinite(nx) ? clamp01(nx) : 0
  const fy = Number.isFinite(ny) ? clamp01(ny) : 0
  const ix = Math.min(display.width - 1, Math.floor(fx * display.width))
  const iy = Math.min(display.height - 1, Math.floor(fy * display.height))
  return { x: display.x + ix, y: display.y + iy }
}

/** Host side, for drawing a remote cursor on the viewer: host position -> normalised coords. */
export function hostToNormalized(x: number, y: number, display: DisplayRect): NormalizedPoint {
  return {
    nx: clamp01((x - display.x + 0.5) / display.width),
    ny: clamp01((y - display.y + 0.5) / display.height)
  }
}

/** Viewer side: normalised coords -> CSS px inside the letterboxed video (to draw an overlay cursor). */
export function normalizedToView(nx: number, ny: number, box: ViewBox, video: VideoSize): { px: number; py: number } {
  const scale = Math.min(box.width / video.width, box.height / video.height)
  const shownW = video.width * scale
  const shownH = video.height * scale
  return {
    px: box.left + (box.width - shownW) / 2 + nx * shownW,
    py: box.top + (box.height - shownH) / 2 + ny * shownH
  }
}
