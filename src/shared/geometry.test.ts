import { describe, expect, it } from 'vitest'
import { hostToNormalized, normalizedToHost, normalizedToView, viewToNormalized, type DisplayRect, type VideoSize } from './geometry'

const video: VideoSize = { width: 1920, height: 1080 }
const disp: DisplayRect = { x: 0, y: 0, width: 1920, height: 1080 }

describe('coordinate math (normalised pointer coordinates)', () => {
  it('exact fit: corners and centre', () => {
    const box = { left: 0, top: 0, width: 1920, height: 1080 }
    const tl = viewToNormalized(0, 0, box, video)
    expect(normalizedToHost(tl.nx, tl.ny, disp)).toEqual({ x: 0, y: 0 })
    const c = viewToNormalized(960, 540, box, video)
    expect(normalizedToHost(c.nx, c.ny, disp)).toEqual({ x: 960, y: 540 })
    const br = viewToNormalized(1920, 1080, box, video)
    expect(normalizedToHost(br.nx, br.ny, disp)).toEqual({ x: 1919, y: 1079 }) // last pixel reachable, never 1920
  })

  it('pillarbox (viewer wider than stream): bars are outside, image edge maps to host edge', () => {
    const box = { left: 10, top: 20, width: 2000, height: 540 } // scale 0.5 -> 960x540 shown, bars 520 px each side
    expect(viewToNormalized(10 + 100, 20 + 100, box, video).inside).toBe(false)
    const l = viewToNormalized(10 + 520, 20, box, video)
    expect(l.inside).toBe(true)
    expect(normalizedToHost(l.nx, l.ny, disp)).toEqual({ x: 0, y: 0 })
    const r = viewToNormalized(10 + 520 + 960, 20 + 540, box, video)
    expect(normalizedToHost(r.nx, r.ny, disp)).toEqual({ x: 1919, y: 1079 })
  })

  it('letterbox (viewer taller than stream)', () => {
    const box = { left: 0, top: 0, width: 960, height: 1000 } // shown 960x540, bars 230 px top/bottom
    expect(viewToNormalized(480, 100, box, video).inside).toBe(false)
    const m = viewToNormalized(480, 230 + 270, box, video)
    expect(normalizedToHost(m.nx, m.ny, disp)).toEqual({ x: 960, y: 540 })
  })

  it('stream downscaled by the encoder does not matter (normalised, not pixels)', () => {
    const smallStream = { width: 1280, height: 720 } // host is still 1920x1080
    const box = { left: 0, top: 0, width: 640, height: 360 }
    const p = viewToNormalized(320, 180, box, smallStream)
    expect(normalizedToHost(p.nx, p.ny, disp)).toEqual({ x: 960, y: 540 })
  })

  it('secondary monitor with negative origin and different size', () => {
    const left = { x: -2560, y: -200, width: 2560, height: 1440 }
    expect(normalizedToHost(0, 0, left)).toEqual({ x: -2560, y: -200 })
    expect(normalizedToHost(1, 1, left)).toEqual({ x: -1, y: 1239 })
    expect(normalizedToHost(0.5, 0.5, left)).toEqual({ x: -1280, y: 520 })
  })

  it('host clamps hostile input (NaN, Infinity, out of range)', () => {
    expect(normalizedToHost(NaN, -5, disp)).toEqual({ x: 0, y: 0 })
    expect(normalizedToHost(Infinity, 7, disp)).toEqual({ x: 0, y: 1079 })
    expect(normalizedToHost(-0.1, 1.1, disp)).toEqual({ x: 0, y: 1079 })
  })

  it('degenerate boxes or streams are reported as outside', () => {
    expect(viewToNormalized(5, 5, { left: 0, top: 0, width: 0, height: 100 }, video)).toEqual({ nx: 0, ny: 0, inside: false })
    expect(viewToNormalized(5, 5, { left: 0, top: 0, width: 100, height: 100 }, { width: 0, height: 0 })).toEqual({ nx: 0, ny: 0, inside: false })
  })

  it('round trip at >= 1:1 zoom hits every host pixel on a scan line', () => {
    const box = { left: 0, top: 0, width: 1920, height: 1080 }
    for (let x = 0; x < 1920; x++) {
      const p = viewToNormalized(x + 0.5, 0.5, box, video)
      expect(normalizedToHost(p.nx, p.ny, disp).x).toBe(x)
    }
  })

  it('downscaled view (pixel-centre sampling): every third host pixel is hit, both edges reachable', () => {
    const big = { width: 3840, height: 2160 }
    const bigDisp = { x: 0, y: 0, width: 3840, height: 2160 }
    const box = { left: 0, top: 0, width: 1280, height: 720 } // 1 CSS px = 3 host px
    const reached = new Set<number>()
    for (let x = 0; x < 1280; x++) reached.add(normalizedToHost(viewToNormalized(x + 0.5, 0.5, box, big).nx, 0, bigDisp).x)
    reached.add(normalizedToHost(viewToNormalized(1280, 0.5, box, big).nx, 0, bigDisp).x) // pointer on the right border
    const xs = [...reached].sort((a, b) => a - b)
    expect(xs[0]).toBe(1) // centre of the first CSS pixel = host pixel 1 of 0..2
    expect(xs[xs.length - 1]).toBe(3839)
    for (let i = 1; i < xs.length; i++) expect(xs[i]! - xs[i - 1]!, `gap ${xs[i - 1]} -> ${xs[i]}`).toBeLessThanOrEqual(3)
  })

  it('why pixel centres: sampling on pixel boundaries (integer clientX) is off by one for some pixels', () => {
    const report: Record<number, { boundaryWrong: number; centreWrong: number }> = {}
    for (const w of [1280, 1366, 1440, 1920, 2560, 3440, 3840]) {
      const d = { x: 0, y: 0, width: w, height: 1 }
      const box = { left: 0, top: 0, width: w, height: 1 }
      const v = { width: w, height: 1 }
      let boundaryWrong = 0
      let centreWrong = 0
      for (let x = 0; x < w; x++) {
        if (normalizedToHost(viewToNormalized(x, 0.5, box, v).nx, 0, d).x !== x) boundaryWrong++
        if (normalizedToHost(viewToNormalized(x + 0.5, 0.5, box, v).nx, 0, d).x !== x) centreWrong++
      }
      report[w] = { boundaryWrong, centreWrong }
      expect(centreWrong).toBe(0)
    }
    // measured in the spike: boundary sampling misses pixels at 1366, 1440, 1920, 3440 and 3840
    expect(report[1366]!.boundaryWrong).toBeGreaterThan(0)
    expect(report[1920]!.boundaryWrong).toBeGreaterThan(0)
  })

  it('overlay cursor: host -> normalised -> view is the inverse of view -> normalised -> host', () => {
    const box = { left: 100, top: 50, width: 1000, height: 800 }
    const h = { x: 1234, y: 567 }
    const nrm = hostToNormalized(h.x, h.y, disp)
    const v = normalizedToView(nrm.nx, nrm.ny, box, video)
    const back = viewToNormalized(v.px, v.py, box, video)
    expect(normalizedToHost(back.nx, back.ny, disp)).toEqual(h)
  })
})
