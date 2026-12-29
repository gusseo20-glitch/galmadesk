import { KEYBOARD_LAYOUT_MAX_KEYS } from '@shared/constants'
import { KeyboardLayoutSchema, type KeyboardLayout } from '@shared/protocol'

interface KeyboardWithLayout {
  getLayoutMap?: () => Promise<Iterable<[string, string]>>
}

/** `navigator.keyboard.getLayoutMap()` as a plain object; null when unavailable or not answered within a second. */
export async function readKeyboardLayout(): Promise<KeyboardLayout | null> {
  const keyboard = (navigator as Navigator & { keyboard?: KeyboardWithLayout }).keyboard
  if (!keyboard || typeof keyboard.getLayoutMap !== 'function') return null
  try {
    const map = await Promise.race([keyboard.getLayoutMap(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000))])
    if (!map) return null
    const layout: Record<string, string> = {}
    let count = 0
    for (const [code, character] of map) {
      if (count++ >= KEYBOARD_LAYOUT_MAX_KEYS) break
      layout[code] = character
    }
    const parsed = KeyboardLayoutSchema.safeParse(layout)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
