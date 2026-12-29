import { describe, expect, it } from 'vitest'
import { framePixelSize, mapToDarwin, mapToDip, mapToOsPoint, mapToWin32, mapToX11, type DisplayGeometry, type Rect } from './coords'

const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height })

function display(over: Partial<DisplayGeometry> & { bounds: Rect; scaleFactor: number }): DisplayGeometry {
  const physicalBounds = over.physicalBounds ?? null
  return {
    id: over.id ?? '1',
    bounds: over.bounds,
    scaleFactor: over.scaleFactor,
    nativeOrigin: over.nativeOrigin ?? { x: 0, y: 0 },
    physicalBounds,
    pixelSize: over.pixelSize ?? framePixelSize(over.bounds, over.scaleFactor, physicalBounds)
  }
}
// pixel centre of pixel `i` of `n`, as the viewer samples it
const centre = (i: number, n: number): number => (i + 0.5) / n

describe('framePixelSize', () => {
  it('uses the physical rectangle on Windows and size x scale elsewhere', () => {
    expect(framePixelSize(rect(0, 0, 1536, 864), 1.25, rect(0, 0, 1920, 1080))).toEqual({ width: 1920, height: 1080 })
    expect(framePixelSize(rect(0, 0, 960, 540), 2, null)).toEqual({ width: 1920, height: 1080 })
    expect(framePixelSize(rect(0, 0, 1092, 614), 1.25, null)).toEqual({ width: 1365, height: 768 }) // known 1 px loss at fractional scales
    expect(framePixelSize(rect(0, 0, 0, 0), 1, null)).toEqual({ width: 1, height: 1 })
  })
})

describe('X11 (root-window pixels)', () => {
  const single = display({ bounds: rect(0, 0, 1920, 1080), scaleFactor: 1 })

  it('single display: every pixel centre maps to its pixel', () => {
    for (const i of [0, 1, 959, 960, 1918, 1919]) expect(mapToX11(single, centre(i, 1920), 0).x).toBe(i)
    for (const j of [0, 539, 1079]) expect(mapToX11(single, 0, centre(j, 1080)).y).toBe(j)
    expect(mapToX11(single, 0, 0)).toEqual({ x: 0, y: 0 })
    expect(mapToX11(single, 1, 1)).toEqual({ x: 1919, y: 1079 })
  })

  it('never leaves the display', () => {
    expect(mapToX11(single, 5, -3)).toEqual({ x: 1919, y: 0 })
    expect(mapToX11(single, NaN, 0.5).x).toBeGreaterThanOrEqual(0)
  })

  it('dual layout: the second display starts at its native origin', () => {
    const right = display({ id: '2', bounds: rect(1920, 0, 1280, 1024), scaleFactor: 1, nativeOrigin: { x: 1920, y: 0 } })
    expect(mapToX11(right, 0, 0)).toEqual({ x: 1920, y: 0 })
    expect(mapToX11(right, 1, 1)).toEqual({ x: 3199, y: 1023 })
    expect(mapToX11(right, centre(640, 1280), centre(512, 1024))).toEqual({ x: 2560, y: 512 })
    const above = display({ id: '3', bounds: rect(0, -1080, 1920, 1080), scaleFactor: 1, nativeOrigin: { x: 0, y: 0 } })
    expect(mapToX11(above, 0.5, 0.5)).toEqual({ x: 960, y: 540 }) // X has no negative origins: nativeOrigin decides
  })

  it('mixed DPI: pixels come from nativeOrigin and the frame size, never from DIP x scale of the origin', () => {
    // primary 3840x2160 at scale 2 (DIP 1920x1080); secondary 1920x1080 at scale 1 to its right.
    // Chromium places the secondary at DIP x = 1920, but in X pixels it starts at 3840.
    const hidpi = display({ id: 'a', bounds: rect(0, 0, 1920, 1080), scaleFactor: 2 })
    const normal = display({ id: 'b', bounds: rect(1920, 0, 1920, 1080), scaleFactor: 1, nativeOrigin: { x: 3840, y: 0 } })
    expect(hidpi.pixelSize).toEqual({ width: 3840, height: 2160 })
    expect(mapToX11(hidpi, 1, 1)).toEqual({ x: 3839, y: 2159 })
    expect(mapToX11(hidpi, centre(2000, 3840), centre(7, 2160))).toEqual({ x: 2000, y: 7 })
    expect(mapToX11(normal, 0, 0)).toEqual({ x: 3840, y: 0 })
    expect(mapToX11(normal, 1, 1)).toEqual({ x: 5759, y: 1079 })
  })
})

describe('Windows (physical virtual-desktop pixels)', () => {
  it('single display at 150 %', () => {
    const d = display({ bounds: rect(0, 0, 1280, 720), scaleFactor: 1.5, physicalBounds: rect(0, 0, 1920, 1080) })
    expect(mapToWin32(d, 0, 0)).toEqual({ x: 0, y: 0 })
    expect(mapToWin32(d, 1, 1)).toEqual({ x: 1919, y: 1079 })
    expect(mapToWin32(d, centre(1000, 1920), centre(500, 1080))).toEqual({ x: 1000, y: 500 })
  })

  it('dual layout with a monitor on the left: negative coordinates', () => {
    const left = display({ id: 'l', bounds: rect(-1920, 0, 1920, 1080), scaleFactor: 1, physicalBounds: rect(-1920, 0, 1920, 1080) })
    expect(mapToWin32(left, 0, 0)).toEqual({ x: -1920, y: 0 })
    expect(mapToWin32(left, 1, 1)).toEqual({ x: -1, y: 1079 })
  })

  it('mixed DPI: uses the physical rectangle given by the OS, not DIP x scale', () => {
    // primary 2560x1440 at 100 %, secondary 3840x2160 at 200 % on its right.
    // DIP layout: secondary at x = 2560, 1920x1080 DIP. Physical: x = 2560, 3840x2160.
    const secondary = display({ id: 's', bounds: rect(2560, 0, 1920, 1080), scaleFactor: 2, physicalBounds: rect(2560, 0, 3840, 2160) })
    expect(mapToWin32(secondary, 0, 0)).toEqual({ x: 2560, y: 0 })
    expect(mapToWin32(secondary, 1, 1)).toEqual({ x: 6399, y: 2159 })
    expect(mapToWin32(secondary, centre(1920, 3840), 0)).toEqual({ x: 4480, y: 0 })
    // a 125 % monitor on the LEFT of a 100 % primary: DIP x = -1536, physical x = -1920
    const leftScaled = display({ id: 'm', bounds: rect(-1536, 0, 1536, 864), scaleFactor: 1.25, physicalBounds: rect(-1920, 0, 1920, 1080) })
    expect(mapToWin32(leftScaled, 0, 0)).toEqual({ x: -1920, y: 0 })
    expect(mapToWin32(leftScaled, 1, 1)).toEqual({ x: -1, y: 1079 })
  })

  it('refuses to guess without physical bounds', () => {
    expect(() => mapToWin32(display({ bounds: rect(0, 0, 100, 100), scaleFactor: 1 }), 0, 0)).toThrow(/physical bounds/)
  })
})

describe('macOS (global display points)', () => {
  it('single Retina display: points, fractional, strictly inside', () => {
    const d = display({ bounds: rect(0, 0, 1440, 900), scaleFactor: 2 })
    expect(mapToDarwin(d, 0, 0)).toEqual({ x: 0, y: 0 })
    expect(mapToDarwin(d, 0.5, 0.5)).toEqual({ x: 720, y: 450 })
    expect(mapToDarwin(d, 1, 1)).toEqual({ x: 1439.5, y: 899.5 })
    expect(mapToDarwin(d, centre(1, 2880), 0).x).toBeCloseTo(0.75, 10)
  })

  it('dual and mixed DPI: the display origin in points is added as is', () => {
    const external = display({ id: 'e', bounds: rect(1440, -180, 1920, 1080), scaleFactor: 1 })
    expect(mapToDarwin(external, 0, 0)).toEqual({ x: 1440, y: -180 })
    expect(mapToDarwin(external, 1, 1)).toEqual({ x: 3359, y: 899 })
    const leftRetina = display({ id: 'r', bounds: rect(-1280, 0, 1280, 800), scaleFactor: 2 })
    expect(mapToDarwin(leftRetina, 0.25, 0.25)).toEqual({ x: -960, y: 200 })
    expect(mapToDarwin(leftRetina, 7, -7)).toEqual({ x: -0.5, y: 0 })
  })
})

describe('mapToOsPoint / mapToDip', () => {
  const d = display({ bounds: rect(100, 50, 800, 600), scaleFactor: 2, nativeOrigin: { x: 200, y: 100 }, physicalBounds: rect(200, 100, 1600, 1200) })
  it('dispatches on the platform', () => {
    expect(mapToOsPoint('linux', d, 0.5, 0.5)).toEqual({ x: 1000, y: 700 })
    expect(mapToOsPoint('win32', d, 0.5, 0.5)).toEqual({ x: 1000, y: 700 })
    expect(mapToOsPoint('darwin', d, 0.5, 0.5)).toEqual({ x: 500, y: 350 })
  })
  it('mapToDip is the same on every platform (the space of window bounds)', () => {
    expect(mapToDip(d, 0, 0)).toEqual({ x: 100, y: 50 })
    expect(mapToDip(d, 0.5, 0.5)).toEqual({ x: 500, y: 350 })
    expect(mapToDip(d, 2, 2)).toEqual({ x: 900, y: 650 })
  })
})
