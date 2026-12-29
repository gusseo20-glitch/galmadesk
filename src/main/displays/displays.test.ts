import { describe, expect, it, vi } from 'vitest'
import { MAX_DISPLAYS } from '@shared/constants'
import { DisplayInfoSchema } from '@shared/protocol'
import { enumerateDisplays, matchCaptureSource, sameDisplayList, type DisplayEvent, type RawDisplay, type ScreenLike } from './model'
import { DisplayRegistry } from './registry'

const raw = (id: number, x: number, y: number, width: number, height: number, scaleFactor = 1, extra: Partial<RawDisplay> = {}): RawDisplay => ({
  id, bounds: { x, y, width, height }, scaleFactor, label: '', nativeOrigin: { x: 0, y: 0 }, ...extra
})

function fakeScreen(displays: RawDisplay[], primaryId = displays[0]?.id ?? 0) {
  const listeners = new Map<DisplayEvent, Set<() => void>>()
  const state = { displays, primaryId }
  const screen: ScreenLike = {
    getAllDisplays: () => state.displays,
    getPrimaryDisplay: () => {
      const p = state.displays.find((d) => d.id === state.primaryId)
      if (!p) throw new Error('no primary')
      return p
    },
    on: (event, listener) => { (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(listener) },
    removeListener: (event, listener) => { listeners.get(event)?.delete(listener) }
  }
  return { screen, state, emit: (event: DisplayEvent) => { for (const l of [...(listeners.get(event) ?? [])]) l() }, listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) }
}

describe('enumerateDisplays', () => {
  it('single display on X11 (what Xvfb reports)', () => {
    const { screen } = fakeScreen([raw(60, 0, 0, 1920, 1080)])
    const [entry] = enumerateDisplays(screen, 'linux')
    expect(entry?.info).toEqual({ id: '60', label: '', primary: true, width: 1920, height: 1080, scaleFactor: 1 })
    expect(entry?.geometry).toEqual({ id: '60', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, nativeOrigin: { x: 0, y: 0 }, physicalBounds: null, pixelSize: { width: 1920, height: 1080 } })
    expect(entry?.rawIndex).toBe(0)
  })

  it('orders primary first, then left-to-right, top-to-bottom, and keeps the raw index', () => {
    const { screen } = fakeScreen([raw(1, 1920, 0, 1280, 1024), raw(2, -1280, 0, 1280, 1024), raw(3, 0, 0, 1920, 1080), raw(4, 1920, -1024, 1280, 1024)], 3)
    const entries = enumerateDisplays(screen, 'linux')
    expect(entries.map((e) => e.info.id)).toEqual(['3', '2', '4', '1'])
    expect(entries.map((e) => e.info.primary)).toEqual([true, false, false, false])
    expect(entries.map((e) => e.rawIndex)).toEqual([2, 1, 3, 0])
  })

  it('announces physical frame sizes: size x scale on X11 / macOS', () => {
    const { screen } = fakeScreen([raw(1, 0, 0, 960, 540, 2), raw(2, 960, 0, 1092, 614, 1.25, { nativeOrigin: { x: 1920, y: 0 } })])
    const entries = enumerateDisplays(screen, 'linux')
    expect(entries.map((e) => [e.info.width, e.info.height, e.info.scaleFactor])).toEqual([[1920, 1080, 2], [1365, 768, 1.25]])
    expect(entries[1]?.geometry.nativeOrigin).toEqual({ x: 1920, y: 0 })
    expect(enumerateDisplays(screen, 'darwin')[0]?.geometry.physicalBounds).toBeNull()
  })

  it('Windows: takes the physical rectangle from dipToScreenRect, never DIP x scale', () => {
    const { screen } = fakeScreen([raw(10, 0, 0, 2560, 1440, 1), raw(11, 2560, 0, 1920, 1080, 2), raw(12, -1536, 0, 1536, 864, 1.25)], 10)
    const dipToScreenRect = vi.fn((_w: null, r: { x: number; y: number; width: number; height: number }) =>
      r.x === 2560 ? { x: 2560, y: 0, width: 3840, height: 2160 } : r.x < 0 ? { x: -1920, y: 0, width: 1920, height: 1080 } : { ...r }
    )
    const entries = enumerateDisplays({ ...screen, dipToScreenRect }, 'win32')
    expect(entries.map((e) => e.info.id)).toEqual(['10', '12', '11'])
    expect(entries.map((e) => e.geometry.physicalBounds)).toEqual([
      { x: 0, y: 0, width: 2560, height: 1440 }, { x: -1920, y: 0, width: 1920, height: 1080 }, { x: 2560, y: 0, width: 3840, height: 2160 }
    ])
    expect(entries.map((e) => [e.info.width, e.info.height])).toEqual([[2560, 1440], [1920, 1080], [3840, 2160]])
    // the helper is not consulted on other platforms even if it exists
    dipToScreenRect.mockClear()
    enumerateDisplays({ ...screen, dipToScreenRect }, 'linux')
    expect(dipToScreenRect).not.toHaveBeenCalled()
  })

  it('produces entries that satisfy the wire schema, whatever the OS reports', () => {
    const odd = [
      raw(-10, 0, 0, 0, 0, 0, { label: 'Dell\u0000 U2720Q\n' + 'x'.repeat(100) }),
      raw(7, 10.4, 20.6, 100.5, 99.5, 99, { label: 5 as never }),
      raw(7, 300, 0, 100, 100, NaN)
    ]
    const { screen } = fakeScreen(odd, 12345)
    const entries = enumerateDisplays(screen, 'linux')
    for (const e of entries) expect(DisplayInfoSchema.safeParse(e.info).success).toBe(true)
    expect(entries.map((e) => e.info.id)).toEqual(['-10', '7', 'd2']) // duplicate id replaced
    expect(entries[0]?.info.primary).toBe(true) // unknown primary: the first one
    expect(entries[0]?.info.label.startsWith('Dell U2720Q x')).toBe(true)
    expect(entries[0]?.info.label.length).toBe(64)
    expect(entries[1]?.geometry.bounds).toEqual({ x: 10, y: 21, width: 101, height: 100 })
  })

  it('caps the list at MAX_DISPLAYS and tolerates an empty one', () => {
    const many = Array.from({ length: MAX_DISPLAYS + 4 }, (_, i) => raw(i + 1, i * 100, 0, 100, 100))
    expect(enumerateDisplays(fakeScreen(many).screen, 'linux')).toHaveLength(MAX_DISPLAYS)
    expect(enumerateDisplays(fakeScreen([]).screen, 'linux')).toEqual([])
  })
})

describe('matchCaptureSource', () => {
  const { screen } = fakeScreen([raw(1, 1920, 0, 1280, 1024), raw(2, 0, 0, 1920, 1080)], 2)
  const entries = enumerateDisplays(screen, 'linux') // order: 2 (primary), 1
  const src = (id: string, display_id: string) => ({ id, display_id, name: id })

  it('matches on display_id', () => {
    const sources = [src('screen:0:0', '1'), src('screen:1:0', '2')]
    expect(matchCaptureSource(entries, '2', sources)).toEqual({ source: sources[1], by: 'display-id' })
    expect(matchCaptureSource(entries, '1', sources)).toEqual({ source: sources[0], by: 'display-id' })
  })
  it('falls back to enumeration order when no source carries a display_id', () => {
    const sources = [src('screen:0:0', ''), src('screen:1:0', '')]
    expect(matchCaptureSource(entries, '1', sources)).toEqual({ source: sources[0], by: 'order' }) // raw index 0
    expect(matchCaptureSource(entries, '2', sources)).toEqual({ source: sources[1], by: 'order' })
  })
  it('single display without display_id: the only screen source', () => {
    const one = enumerateDisplays(fakeScreen([raw(60, 0, 0, 1920, 1080)]).screen, 'linux')
    const sources = [src('screen:0:0', '')]
    expect(matchCaptureSource(one, '60', sources)).toEqual({ source: sources[0], by: 'order' })
  })
  it('unmatched cases', () => {
    expect(matchCaptureSource(entries, '9', [src('screen:0:0', '1')])).toEqual({ source: null, reason: 'unknown-display' })
    expect(matchCaptureSource(entries, '2', [])).toEqual({ source: null, reason: 'no-sources' })
    expect(matchCaptureSource(entries, '2', [src('window:5:0', '2')])).toEqual({ source: null, reason: 'no-sources' }) // never a window
    expect(matchCaptureSource(entries, '2', [src('screen:0:0', '1'), src('screen:1:0', '')])).toEqual({ source: null, reason: 'no-match' })
    expect(matchCaptureSource(entries, '2', [src('screen:0:0', '')])).toEqual({ source: null, reason: 'ambiguous' }) // one source, two displays
    expect(matchCaptureSource(entries, '2', [src('screen:0:0', ''), src('screen:1:0', ''), src('screen:2:0', '')])).toEqual({ source: null, reason: 'ambiguous' })
  })
})

describe('sameDisplayList', () => {
  const a = enumerateDisplays(fakeScreen([raw(1, 0, 0, 100, 100)]).screen, 'linux').map((e) => e.info)
  it('compares every announced field', () => {
    expect(sameDisplayList(a, [{ ...a[0]! }])).toBe(true)
    expect(sameDisplayList(a, [])).toBe(false)
    for (const patch of [{ id: 'x' }, { label: 'x' }, { primary: false }, { width: 5 }, { height: 5 }, { scaleFactor: 2 }]) {
      expect(sameDisplayList(a, [{ ...a[0]!, ...patch }])).toBe(false)
    }
  })
})

describe('DisplayRegistry', () => {
  function setup(displays = [raw(1, 0, 0, 1920, 1080), raw(2, 1920, 0, 1280, 1024, 1, { nativeOrigin: { x: 1920, y: 0 } })]) {
    const fake = fakeScreen(displays)
    const onListChanged = vi.fn()
    const onSessionChanged = vi.fn()
    const onGeometryChanged = vi.fn()
    const registry = new DisplayRegistry({ screen: fake.screen, platform: 'linux', onListChanged, onSessionChanged, onGeometryChanged })
    registry.start()
    return { ...fake, registry, onListChanged, onSessionChanged, onGeometryChanged }
  }

  it('lists displays, serves geometry and defaults sessions to the primary display', () => {
    const t = setup()
    expect(t.registry.list().map((d) => d.id)).toEqual(['1', '2'])
    expect(t.registry.geometry('2')?.nativeOrigin).toEqual({ x: 1920, y: 0 })
    expect(t.registry.geometry('nope')).toBeNull()
    expect(t.registry.current('s')).toBe('1')
    expect(t.registry.primaryId()).toBe('1')
  })

  it('select changes the session display only for existing ids', () => {
    const t = setup()
    expect(t.registry.select('s', '9')).toBe(false)
    expect(t.registry.current('s')).toBe('1')
    expect(t.registry.select('s', '2')).toBe(true)
    expect(t.registry.current('s')).toBe('2')
    expect(t.registry.current('other')).toBe('1')
    t.registry.forget('s')
    expect(t.registry.current('s')).toBe('1')
  })

  it('caches the enumeration between OS events', () => {
    const t = setup()
    const spy = vi.spyOn(t.screen, 'getAllDisplays')
    t.registry.list()
    t.registry.geometry('1')
    t.registry.current('s')
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('announces a changed list to tracked sessions and falls back to the primary display', () => {
    const t = setup()
    t.registry.list()
    t.registry.track('s')
    t.registry.select('s', '2')
    t.registry.track('p')
    t.state.displays = [raw(1, 0, 0, 1920, 1080)]
    t.emit('display-removed')
    expect(t.onListChanged).toHaveBeenCalledTimes(1)
    expect(t.onListChanged.mock.calls[0]?.[0].map((d: { id: string }) => d.id)).toEqual(['1'])
    expect(t.onSessionChanged.mock.calls.map((c) => [c[0], c[2]])).toEqual([['s', '1'], ['p', '1']])
    expect(t.registry.current('s')).toBe('1')
    // the display coming back does not restore the old selection
    t.state.displays = [raw(1, 0, 0, 1920, 1080), raw(2, 1920, 0, 1280, 1024)]
    t.emit('display-added')
    expect(t.registry.current('s')).toBe('1')
    expect(t.onListChanged).toHaveBeenCalledTimes(2)
  })

  it('a metrics event without any difference announces nothing', () => {
    const t = setup()
    t.registry.list()
    t.registry.track('s')
    t.emit('display-metrics-changed')
    expect(t.onListChanged).not.toHaveBeenCalled()
    expect(t.onSessionChanged).not.toHaveBeenCalled()
    expect(t.onGeometryChanged).not.toHaveBeenCalled()
  })

  it('a display that only moved changes geometry but not the announced list', () => {
    const t = setup()
    t.registry.list()
    t.registry.track('s')
    t.state.displays = [raw(1, 0, 0, 1920, 1080), raw(2, 1920, 200, 1280, 1024, 1, { nativeOrigin: { x: 1920, y: 200 } })]
    t.emit('display-metrics-changed')
    expect(t.onGeometryChanged).toHaveBeenCalledTimes(1)
    expect(t.onListChanged).not.toHaveBeenCalled()
    expect(t.registry.geometry('2')?.nativeOrigin).toEqual({ x: 1920, y: 200 })
  })

  it('a resolution change is announced', () => {
    const t = setup()
    t.registry.list()
    t.registry.track('s')
    t.state.displays = [raw(1, 0, 0, 1280, 720), raw(2, 1280, 0, 1280, 1024)]
    t.emit('display-metrics-changed')
    expect(t.onSessionChanged).toHaveBeenCalledTimes(1)
    expect(t.onSessionChanged.mock.calls[0]?.[1][0]).toMatchObject({ id: '1', width: 1280, height: 720 })
  })

  it('a primary switch moves sessions without a selection', () => {
    const t = setup()
    t.registry.list()
    t.registry.track('s')
    t.state.primaryId = 2
    t.emit('display-metrics-changed')
    expect(t.onSessionChanged.mock.calls.map((c) => [c[0], c[2]])).toEqual([['s', '2']])
  })

  it('stays quiet while the OS reports no display and recovers', () => {
    const t = setup()
    t.registry.list()
    t.registry.track('s')
    t.state.displays = []
    t.emit('display-removed')
    expect(t.onSessionChanged).not.toHaveBeenCalled()
    expect(t.registry.list()).toEqual([])
    expect(t.registry.current('s')).toBe('')
    t.state.displays = [raw(5, 0, 0, 800, 600)]
    t.state.primaryId = 5
    t.emit('display-added')
    expect(t.onSessionChanged.mock.calls.map((c) => [c[0], c[2]])).toEqual([['s', '5']])
  })

  it('matchSource uses the session selection and the raw display count', () => {
    const t = setup()
    t.registry.select('s', '2')
    const sources = [{ id: 'screen:0:0', display_id: '' }, { id: 'screen:1:0', display_id: '' }]
    expect(t.registry.matchSource('s', sources)).toEqual({ source: sources[1], by: 'order' })
    expect(t.registry.matchSource('other', sources)).toEqual({ source: sources[0], by: 'order' })
  })

  it('stop unsubscribes; a screen that throws is treated as no displays', () => {
    const t = setup()
    expect(t.listenerCount()).toBe(3)
    t.registry.stop()
    t.registry.stop()
    expect(t.listenerCount()).toBe(0)
    const broken = new DisplayRegistry({ screen: { ...t.screen, getAllDisplays: () => { throw new Error('not ready') } }, platform: 'linux' })
    expect(broken.list()).toEqual([])
    expect(broken.current('s')).toBe('')
  })
})
