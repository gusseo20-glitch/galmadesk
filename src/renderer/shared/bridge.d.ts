// Typing of the preload bridge for every renderer entry point: `window.galma` is the GalmaBridge
// of src/shared/ipc.ts (implemented by src/preload/index.ts).
import type { GalmaBridge } from '@shared/ipc'

declare global {
  interface Window {
    readonly galma: GalmaBridge
  }
}

export {}
