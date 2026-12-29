/**
 * Pure geometry of the viewer stage: where the remote picture is for each fit mode, pointer
 * position -> normalised coordinates (via @shared/geometry, sampled at pixel centres), mouse
 * button bookkeeping and wheel delta normalisation.
 */
import { WHEEL_MAX_DELTA } from '@shared/constants'
import { viewToNormalized, type VideoSize, type ViewBox } from '@shared/geometry'
import type { FitMode, MouseButton } from '@shared/protocol'

/** Integer coordinates name a pixel: sample its centre. Fractional ones are already exact. */
export function pixelCentre(value: number): number {
  return Number.isInteger(value) ? value + 0.5 : value
}

/** CSS size of the `<video>` element in `original` mode: one remote pixel = one device pixel. */
export function originalSize(video: VideoSize, devicePixelRatio: number): { width: number; height: number } {
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1
  return { width: video.width / dpr, height: video.height / dpr }
}

/**
 * Rectangle (client coordinates) covered by the remote picture inside the `<video>` element box.
 *  window    letterboxed (`object-fit: contain`)
 *  fill      stretched over the whole box (`object-fit: fill`)
 *  original  the element itself has the picture's size, so the picture is the box
 */
export function pictureRect(fit: FitMode, box: ViewBox, video: VideoSize): ViewBox {
  if (fit !== 'window' || !(video.width > 0 && video.height > 0 && box.width > 0 && box.height > 0)) return { ...box }
  const scale = Math.min(box.width / video.width, box.height / video.height)
  const width = video.width * scale
  const height = video.height * scale
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height }
}

export interface MappedPoint {
  /** Normalised to [0,1] over the remote display, clamped. */
  x: number
  y: number
  /** False when the pointer is on the letterbox bars (or outside the element). */
  inside: boolean
}

/** Pointer position (client CSS px, as in `PointerEvent.clientX/Y`) -> normalised coordinates. */
export function mapPointer(fit: FitMode, clientX: number, clientY: number, box: ViewBox, video: VideoSize): MappedPoint {
  if (!(video.width > 0 && video.height > 0)) return { x: 0, y: 0, inside: false }
  // In `fill` and `original` the picture covers the whole box: a box-shaped "video" makes the
  // letterbox computation of viewToNormalized the identity.
  const shape: VideoSize = fit === 'window' ? video : { width: box.width, height: box.height }
  const point = viewToNormalized(pixelCentre(clientX), pixelCentre(clientY), box, shape)
  return { x: point.nx, y: point.ny, inside: point.inside }
}

// ───────────────────────────── buttons ─────────────────────────────

/** `MouseEvent.buttons` bit -> `MouseEvent.button` number (the wire numbering). */
const BUTTON_BITS: readonly { bit: number; button: MouseButton }[] = [
  { bit: 1, button: 0 },
  { bit: 4, button: 1 },
  { bit: 2, button: 2 },
  { bit: 8, button: 3 },
  { bit: 16, button: 4 }
]
export const BUTTONS_MASK = 31

export interface ButtonChange {
  b: MouseButton
  down: boolean
}

/** Button transitions between two `buttons` bit masks (releases first). */
export function diffButtons(previous: number, next: number): ButtonChange[] {
  const out: ButtonChange[] = []
  for (const { bit, button } of BUTTON_BITS) if ((previous & bit) !== 0 && (next & bit) === 0) out.push({ b: button, down: false })
  for (const { bit, button } of BUTTON_BITS) if ((previous & bit) === 0 && (next & bit) !== 0) out.push({ b: button, down: true })
  return out
}

// ───────────────────────────── wheel ─────────────────────────────

const LINE_PX = 100 / 3
const clampDelta = (v: number): number => Math.max(-WHEEL_MAX_DELTA, Math.min(WHEEL_MAX_DELTA, v))

/** `WheelEvent` delta in any `deltaMode` -> CSS pixels, clamped to what the wire format accepts. */
export function wheelPixels(delta: number, deltaMode: number, pagePx: number): number {
  if (!Number.isFinite(delta)) return 0
  const px = deltaMode === 1 ? delta * LINE_PX : deltaMode === 2 ? delta * pagePx : delta
  return clampDelta(px)
}

export function addWheel(a: number, b: number): number {
  return clampDelta(a + b)
}
