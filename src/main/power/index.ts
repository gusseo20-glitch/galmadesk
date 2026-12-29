/**
 * Keeps the display awake while a session is connected (Electron's `powerSaveBlocker`,
 * 'prevent-display-sleep'). Idempotent in both directions; a failing OS call never throws.
 */
export interface PowerSaveBlockerLike {
  start(type: 'prevent-display-sleep' | 'prevent-app-suspension'): number
  stop(id: number): unknown
  isStarted(id: number): boolean
}

export class PowerBlocker {
  private id: number | null = null

  private readonly api: PowerSaveBlockerLike
  private readonly onError: (error: unknown) => void

  constructor(
    api: PowerSaveBlockerLike,
    onError: (error: unknown) => void = () => undefined
  ) {
    this.api = api
    this.onError = onError
  }

  get blocking(): boolean {
    return this.id !== null
  }

  set(block: boolean): void {
    if (block === this.blocking) return
    try {
      if (block) {
        this.id = this.api.start('prevent-display-sleep')
      } else {
        const id = this.id
        this.id = null
        if (id !== null && this.api.isStarted(id)) this.api.stop(id)
      }
    } catch (error) {
      if (block) this.id = null
      this.onError(error)
    }
  }
}
