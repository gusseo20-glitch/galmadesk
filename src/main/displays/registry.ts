/**
 * Live display state of the host: the cached enumeration, the display each host session captures,
 * and change detection. Electron's `screen` comes in as `ScreenLike`.
 *
 * A session captures the primary display until `select()` says otherwise; when its display
 * disappears the selection falls back to the primary one.
 */
import type { DisplayInfo, Platform } from '@shared/protocol'
import type { DisplayGeometry } from '../input/pipeline/coords'
import { enumerateDisplays, matchCaptureSource, sameDisplayList, sameGeometry, type DisplayEntry, type DisplayEvent, type ScreenLike, type ScreenSourceLike, type SourceMatch } from './model'

const EVENTS: readonly DisplayEvent[] = ['display-added', 'display-removed', 'display-metrics-changed']

export interface DisplayRegistryOptions {
  screen: ScreenLike
  platform: Platform
  /** The announced list changed (ids, sizes, labels, primary, scale). */
  onListChanged?(list: DisplayInfo[]): void
  /** Anything changed for a tracked session: the list, or the display it captures. */
  onSessionChanged?(sessionId: string, list: DisplayInfo[], current: string): void
  /** Any geometry changed (also positions): caches that depend on screen metrics must be refreshed. */
  onGeometryChanged?(): void
}

export class DisplayRegistry {
  private readonly options: DisplayRegistryOptions
  private entries: DisplayEntry[] | null = null
  private rawCount = 0
  /** sessionId -> selected display id (absent = primary) */
  private readonly selection = new Map<string, string>()
  private readonly tracked = new Set<string>()
  private started = false
  private readonly listener = (): void => {
    this.refresh()
  }

  constructor(options: DisplayRegistryOptions) {
    this.options = options
  }

  /** Subscribes to the display events of the OS. */
  start(): void {
    if (this.started) return
    this.started = true
    for (const event of EVENTS) this.options.screen.on(event, this.listener)
  }

  stop(): void {
    if (!this.started) return
    this.started = false
    for (const event of EVENTS) this.options.screen.removeListener(event, this.listener)
  }

  private load(): DisplayEntry[] {
    if (!this.entries) {
      this.entries = this.enumerate()
    }
    return this.entries
  }

  private enumerate(): DisplayEntry[] {
    try {
      const screen = this.options.screen
      const all = screen.getAllDisplays()
      this.rawCount = all.length
      const dipToScreenRect = typeof screen.dipToScreenRect === 'function' ? screen.dipToScreenRect.bind(screen) : undefined
      return enumerateDisplays({ getAllDisplays: () => all, getPrimaryDisplay: () => screen.getPrimaryDisplay(), ...(dipToScreenRect ? { dipToScreenRect } : {}) }, this.options.platform)
    } catch {
      this.rawCount = 0
      return []
    }
  }

  entriesNow(): readonly DisplayEntry[] {
    return this.load()
  }

  list(): DisplayInfo[] {
    return this.load().map((e) => ({ ...e.info }))
  }

  geometry(displayId: string): DisplayGeometry | null {
    return this.load().find((e) => e.info.id === displayId)?.geometry ?? null
  }

  primaryId(): string {
    const entries = this.load()
    return (entries.find((e) => e.info.primary) ?? entries[0])?.info.id ?? ''
  }

  /** Starts announcing changes for a session (host session connected). */
  track(sessionId: string): void {
    this.tracked.add(sessionId)
  }

  /** The session is over: forget its selection. */
  forget(sessionId: string): void {
    this.tracked.delete(sessionId)
    this.selection.delete(sessionId)
  }

  current(sessionId: string): string {
    const selected = this.selection.get(sessionId)
    if (selected !== undefined && this.load().some((e) => e.info.id === selected)) return selected
    return this.primaryId()
  }

  select(sessionId: string, displayId: string): boolean {
    if (!this.load().some((e) => e.info.id === displayId)) return false
    this.selection.set(sessionId, displayId)
    return true
  }

  /** Which capturer source shows the session's current display. */
  matchSource<S extends ScreenSourceLike>(sessionId: string, sources: readonly S[]): SourceMatch<S> {
    return matchCaptureSource(this.load(), this.current(sessionId), sources, this.rawCount)
  }

  /** Re-reads the displays. Called on OS display events; safe to call at any time. */
  refresh(): void {
    const previous = this.entries
    const before = new Map<string, string>()
    if (previous) for (const sessionId of this.tracked) before.set(sessionId, this.current(sessionId))
    const next = this.enumerate()
    this.entries = next
    if (!previous) return
    for (const [sessionId, selected] of [...this.selection]) {
      if (!next.some((e) => e.info.id === selected)) this.selection.delete(sessionId) // falls back to the primary display
    }
    const geometryChanged = !sameGeometry(previous, next)
    const listChanged = !sameDisplayList(previous.map((e) => e.info), next.map((e) => e.info))
    if (geometryChanged || listChanged) this.options.onGeometryChanged?.()
    if (next.length === 0) return // nothing to announce while the OS reports no display at all
    const list = this.list()
    if (listChanged) this.options.onListChanged?.(list)
    for (const sessionId of this.tracked) {
      const current = this.current(sessionId)
      if (listChanged || before.get(sessionId) !== current) this.options.onSessionChanged?.(sessionId, list, current)
    }
  }
}
