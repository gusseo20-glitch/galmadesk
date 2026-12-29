import { describe, expect, it } from 'vitest'
import { nextMenuIndex, type MenuEntry } from './Menu'

const item = (id: string, disabled = false): MenuEntry => ({ id, label: id, disabled, onSelect: () => undefined })
const separator: MenuEntry = { kind: 'separator', id: 'sep' }

describe('nextMenuIndex', () => {
  const items = [item('a'), item('b', true), separator, item('c')]

  it('skips separators and disabled items and wraps around', () => {
    expect(nextMenuIndex(items, 0, 1)).toBe(3)
    expect(nextMenuIndex(items, 3, 1)).toBe(0)
    expect(nextMenuIndex(items, 0, -1)).toBe(3)
    expect(nextMenuIndex(items, 3, -1)).toBe(0)
  })

  it('finds the first and last item from outside the list', () => {
    expect(nextMenuIndex(items, -1, 1)).toBe(0)
    expect(nextMenuIndex(items, items.length, -1)).toBe(3)
  })

  it('returns -1 when nothing can be focused', () => {
    expect(nextMenuIndex([separator, item('x', true)], 0, 1)).toBe(-1)
    expect(nextMenuIndex([], -1, 1)).toBe(-1)
  })

  it('stays on the only enabled item', () => {
    expect(nextMenuIndex([item('only'), separator], 0, 1)).toBe(0)
  })
})
