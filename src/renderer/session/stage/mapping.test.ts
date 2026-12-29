import { describe, expect, it } from 'vitest'
import { normalizedToHost } from '@shared/geometry'
import { addWheel, diffButtons, mapPointer, originalSize, pictureRect, pixelCentre, wheelPixels } from './mapping'

const HD = { width: 1920, height: 1080 }

describe('pictureRect', () => {
  it('window: letterboxed and centred', () => {
    expect(pictureRect('window', { left: 0, top: 0, width: 1280, height: 800 }, HD)).toEqual({ left: 0, top: 40, width: 1280, height: 720 })
    expect(pictureRect('window', { left: 10, top: 20, width: 2000, height: 540 }, HD)).toEqual({ left: 530, top: 20, width: 960, height: 540 })
  })
  it('fill and original: the picture is the element box', () => {
    const box = { left: 5, top: 6, width: 700, height: 900 }
    expect(pictureRect('fill', box, HD)).toEqual(box)
    expect(pictureRect('original', box, HD)).toEqual(box)
  })
  it('without a video size the box is returned', () => {
    const box = { left: 0, top: 0, width: 10, height: 10 }
    expect(pictureRect('window', box, { width: 0, height: 0 })).toEqual(box)
  })
})

describe('mapPointer', () => {
  it('samples integer coordinates at the pixel centre', () => {
    expect(pixelCentre(10)).toBe(10.5)
    expect(pixelCentre(10.25)).toBe(10.25)
    const box = { left: 0, top: 0, width: 1920, height: 1080 }
    const p = mapPointer('window', 0, 0, box, HD)
    expect(p).toEqual({ x: 0.5 / 1920, y: 0.5 / 1080, inside: true })
  })
  it('window: every shown pixel maps to its own host pixel at 1:1 and the bars are outside', () => {
    const box = { left: 100, top: 50, width: 1920, height: 1200 } // bars of 60 px above and below
    const display = { x: 0, y: 0, width: 1920, height: 1080 }
    for (const x of [0, 1, 959, 960, 1918, 1919]) {
      const p = mapPointer('window', 100 + x, 50 + 60, box, HD)
      expect(p.inside).toBe(true)
      expect(normalizedToHost(p.x, p.y, display)).toEqual({ x, y: 0 })
    }
    expect(mapPointer('window', 100, 50 + 59, box, HD).inside).toBe(false)
    expect(mapPointer('window', 100, 50 + 60 + 1079, box, HD).inside).toBe(true)
    expect(mapPointer('window', 100, 50 + 60 + 1080, box, HD).inside).toBe(false)
  })
  it('window, scaled down: first and last column reach the first and last host pixel', () => {
    const box = { left: 0, top: 0, width: 1280, height: 720 }
    const display = { x: -1920, y: 0, width: 3840, height: 2160 }
    const video = { width: 3840, height: 2160 }
    const first = mapPointer('window', 0, 0, box, video)
    const last = mapPointer('window', 1279, 719, box, video)
    expect(normalizedToHost(first.x, first.y, display)).toEqual({ x: -1920 + 1, y: 1 })
    expect(normalizedToHost(last.x, last.y, display)).toEqual({ x: -1920 + 3838, y: 2158 })
  })
  it('fill: the stretched picture maps over the whole box', () => {
    const box = { left: 0, top: 0, width: 1000, height: 1000 }
    expect(mapPointer('fill', 499.5, 249.5, box, HD)).toEqual({ x: 0.4995, y: 0.2495, inside: true })
    expect(mapPointer('fill', 999, 999, box, HD).inside).toBe(true)
    expect(mapPointer('fill', 1000, 10, box, HD).inside).toBe(false)
    // the same point in contain mode would be on the letterbox
    expect(mapPointer('window', 500, 10, box, HD).inside).toBe(false)
  })
  it('original: identity on the element box, also when it is scrolled (negative origin)', () => {
    const box = { left: -300, top: -120, width: 1920, height: 1080 }
    const p = mapPointer('original', 10, 20, box, HD)
    expect(normalizedToHost(p.x, p.y, { x: 0, y: 0, ...HD })).toEqual({ x: 310, y: 140 })
  })
  it('clamps outside points to the edge and reports them as outside', () => {
    const box = { left: 0, top: 0, width: 1920, height: 1080 }
    expect(mapPointer('window', -50, 5000, box, HD)).toEqual({ x: 0, y: 1, inside: false })
  })
  it('no video size yet: nothing is inside', () => {
    expect(mapPointer('window', 5, 5, { left: 0, top: 0, width: 10, height: 10 }, { width: 0, height: 0 }).inside).toBe(false)
  })
  it('originalSize maps one remote pixel to one device pixel', () => {
    expect(originalSize(HD, 1)).toEqual({ width: 1920, height: 1080 })
    expect(originalSize(HD, 2)).toEqual({ width: 960, height: 540 })
    expect(originalSize(HD, 0)).toEqual({ width: 1920, height: 1080 })
  })
})

describe('diffButtons', () => {
  it('translates the buttons bit mask to wire button numbers', () => {
    expect(diffButtons(0, 1)).toEqual([{ b: 0, down: true }])
    expect(diffButtons(0, 2)).toEqual([{ b: 2, down: true }])
    expect(diffButtons(0, 4)).toEqual([{ b: 1, down: true }])
    expect(diffButtons(0, 8)).toEqual([{ b: 3, down: true }])
    expect(diffButtons(0, 16)).toEqual([{ b: 4, down: true }])
  })
  it('reports releases before presses and nothing when unchanged', () => {
    expect(diffButtons(1, 2)).toEqual([{ b: 0, down: false }, { b: 2, down: true }])
    expect(diffButtons(3, 3)).toEqual([])
    expect(diffButtons(3, 0)).toEqual([{ b: 0, down: false }, { b: 2, down: false }])
  })
})

describe('wheel', () => {
  it('keeps pixel deltas, converts lines and pages, clamps', () => {
    expect(wheelPixels(120, 0, 800)).toBe(120)
    expect(wheelPixels(-3, 1, 800)).toBeCloseTo(-100)
    expect(wheelPixels(1, 2, 800)).toBe(800)
    expect(wheelPixels(1e9, 0, 800)).toBe(10_000)
    expect(wheelPixels(Number.NaN, 0, 800)).toBe(0)
    expect(addWheel(9_000, 9_000)).toBe(10_000)
    expect(addWheel(-120, -240)).toBe(-360)
  })
})
