/**
 * Display enumeration as pure functions over a structural view of Electron's `screen` module.
 *
 *   enumerateDisplays()  raw displays -> ordered entries (wire `DisplayInfo` + geometry for input mapping)
 *   matchCaptureSource() which `desktopCapturer` screen source shows a given display
 *
 * Order: primary first, then left-to-right, top-to-bottom (by DIP origin); at most MAX_DISPLAYS.
 * Display ids are the decimal form of Electron's `display.id`. They are stable while a display stays
 * connected and are never persisted.
 */
import { DISPLAY_ID_MAX, DISPLAY_LABEL_MAX, MAX_DISPLAYS } from '@shared/constants'
import type { DisplayInfo, Platform } from '@shared/protocol'
import { framePixelSize, type DisplayGeometry, type Point, type Rect } from '../input/pipeline/coords'

/** The fields of Electron's `Display` that are used. */
export interface RawDisplay {
  id: number
  label?: string
  bounds: Rect
  scaleFactor: number
  nativeOrigin?: Point
}

export type DisplayEvent = 'display-added' | 'display-removed' | 'display-metrics-changed'

/** The part of Electron's `screen` that is used (available after app ready). */
export interface ScreenLike {
  getAllDisplays(): RawDisplay[]
  getPrimaryDisplay(): RawDisplay
  /** Windows only (undefined elsewhere). */
  dipToScreenRect?: (window: null, rect: Rect) => Rect
  on(event: DisplayEvent, listener: () => void): unknown
  removeListener(event: DisplayEvent, listener: () => void): unknown
}

export interface DisplayEntry {
  info: DisplayInfo
  geometry: DisplayGeometry
  /** Position in `screen.getAllDisplays()`, the order `desktopCapturer` lists screens in. */
  rawIndex: number
}

const ID_PATTERN = /^[A-Za-z0-9:_-]+$/
const clamp = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo)

function cleanLabel(label: unknown): string {
  if (typeof label !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return label.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, DISPLAY_LABEL_MAX)
}

function displayId(raw: RawDisplay, index: number, used: Set<string>): string {
  let id = String(raw.id)
  if (!ID_PATTERN.test(id) || id.length > DISPLAY_ID_MAX || used.has(id)) id = `d${index}`
  while (used.has(id)) id += '_'
  used.add(id)
  return id
}

const sanitizeRect = (r: Rect): Rect => ({ x: Math.round(r.x) || 0, y: Math.round(r.y) || 0, width: Math.max(1, Math.round(r.width) || 1), height: Math.max(1, Math.round(r.height) || 1) })

export function enumerateDisplays(screen: Pick<ScreenLike, 'getAllDisplays' | 'getPrimaryDisplay' | 'dipToScreenRect'>, platform: Platform): DisplayEntry[] {
  const all = screen.getAllDisplays()
  let primaryId: number | null = null
  try {
    primaryId = screen.getPrimaryDisplay().id
  } catch {
    primaryId = null
  }
  if (!all.some((d) => d.id === primaryId)) primaryId = all[0]?.id ?? null
  const used = new Set<string>()
  const entries = all.map((raw, rawIndex): DisplayEntry & { isPrimary: boolean } => {
    const bounds = sanitizeRect(raw.bounds)
    const scaleFactor = clamp(raw.scaleFactor, 0.25, 8)
    let physicalBounds: Rect | null = null
    if (platform === 'win32' && typeof screen.dipToScreenRect === 'function') {
      try {
        physicalBounds = sanitizeRect(screen.dipToScreenRect(null, raw.bounds))
      } catch {
        physicalBounds = null
      }
    }
    const pixels = framePixelSize(bounds, scaleFactor, physicalBounds)
    const pixelSize = { width: clamp(pixels.width, 1, 32_768), height: clamp(pixels.height, 1, 32_768) }
    const id = displayId(raw, rawIndex, used)
    const isPrimary = raw.id === primaryId
    return {
      rawIndex,
      isPrimary,
      info: { id, label: cleanLabel(raw.label), primary: isPrimary, width: pixelSize.width, height: pixelSize.height, scaleFactor },
      geometry: {
        id,
        bounds,
        scaleFactor,
        nativeOrigin: { x: Math.round(raw.nativeOrigin?.x ?? 0) || 0, y: Math.round(raw.nativeOrigin?.y ?? 0) || 0 },
        physicalBounds,
        pixelSize
      }
    }
  })
  entries.sort(
    (a, b) =>
      Number(b.isPrimary) - Number(a.isPrimary) ||
      a.geometry.bounds.x - b.geometry.bounds.x ||
      a.geometry.bounds.y - b.geometry.bounds.y ||
      a.rawIndex - b.rawIndex
  )
  return entries.slice(0, MAX_DISPLAYS).map(({ info, geometry, rawIndex }) => ({ info, geometry, rawIndex }))
}

export function sameDisplayList(a: readonly DisplayInfo[], b: readonly DisplayInfo[]): boolean {
  if (a.length !== b.length) return false
  return a.every((d, i) => {
    const o = b[i]
    return o !== undefined && d.id === o.id && d.label === o.label && d.primary === o.primary && d.width === o.width && d.height === o.height && d.scaleFactor === o.scaleFactor
  })
}

/** True when anything the input mapping depends on differs (a display moved without changing size). */
export function sameGeometry(a: readonly DisplayEntry[], b: readonly DisplayEntry[]): boolean {
  if (a.length !== b.length) return false
  return a.every((e, i) => JSON.stringify(e.geometry) === JSON.stringify(b[i]?.geometry))
}

/** What is needed from a `DesktopCapturerSource`. */
export interface ScreenSourceLike {
  id: string
  display_id: string
}

export type SourceMatch<S> = { source: S; by: 'display-id' | 'order' } | { source: null; reason: 'no-sources' | 'unknown-display' | 'no-match' | 'ambiguous' }

/**
 * Picks the screen source that shows `displayId`:
 *   1. the source whose `display_id` equals the display id;
 *   2. when NO source carries a `display_id` (some Linux setups): by enumeration order, provided the
 *      number of screen sources equals the number of displays.
 * Anything else is unmatched: capturing the wrong screen would also send input to the wrong place.
 * Window sources (ids not starting with `screen:`) are never returned.
 */
export function matchCaptureSource<S extends ScreenSourceLike>(entries: readonly DisplayEntry[], displayId: string, sources: readonly S[], displayCount: number = entries.length): SourceMatch<S> {
  const entry = entries.find((e) => e.info.id === displayId)
  if (!entry) return { source: null, reason: 'unknown-display' }
  const screens = sources.filter((s) => typeof s.id === 'string' && s.id.startsWith('screen:'))
  if (screens.length === 0) return { source: null, reason: 'no-sources' }
  const byId = screens.find((s) => s.display_id !== '' && s.display_id === displayId)
  if (byId) return { source: byId, by: 'display-id' }
  if (screens.some((s) => s.display_id !== '')) return { source: null, reason: 'no-match' }
  if (screens.length !== displayCount) return { source: null, reason: 'ambiguous' }
  const byOrder = screens[entry.rawIndex]
  return byOrder ? { source: byOrder, by: 'order' } : { source: null, reason: 'ambiguous' }
}
