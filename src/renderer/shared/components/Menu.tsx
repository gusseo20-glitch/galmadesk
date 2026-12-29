import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from '../icons'
import { cx } from '../lib/cx'

export type MenuEntry =
  | { kind?: 'item'; id: string; label: string; icon?: IconName | undefined; danger?: boolean; disabled?: boolean; onSelect(): void }
  | { kind: 'separator'; id: string }

export interface MenuProps {
  open: boolean
  /** The button that opened the menu: the menu is placed under it and focus returns to it. */
  anchor: RefObject<HTMLElement | null>
  onClose(): void
  items: ReadonlyArray<MenuEntry>
  label: string
  /** Which edges line up with the anchor. */
  align?: 'start' | 'end'
}

interface Placement {
  left: number
  top: number
}

/** Index of the next enabled item in `direction`, wrapping around; -1 when there is none. */
export function nextMenuIndex(items: ReadonlyArray<MenuEntry>, from: number, direction: 1 | -1): number {
  const count = items.length
  for (let step = 1; step <= count; step++) {
    const index = (((from + direction * step) % count) + count) % count
    const item = items[index]
    if (item && item.kind !== 'separator' && !item.disabled) return index
  }
  return -1
}

/**
 * Popup menu (`.menu`): a roving-tabindex list. Arrow keys / Home / End move, Intro or Space
 * activates, Esc or Tab closes and returns focus to the anchor, a click elsewhere closes.
 */
export function Menu({ open, anchor, onClose, items, label, align = 'end' }: MenuProps) {
  const root = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState(-1)
  const [place, setPlace] = useState<Placement | null>(null)

  useLayoutEffect(() => {
    if (!open) {
      setPlace(null)
      return
    }
    const anchorRect = anchor.current?.getBoundingClientRect()
    const menu = root.current
    if (!anchorRect || !menu) return
    const width = menu.offsetWidth
    const height = menu.offsetHeight
    const margin = 8
    let left = align === 'end' ? anchorRect.right - width : anchorRect.left
    left = Math.max(margin, Math.min(left, window.innerWidth - width - margin))
    let top = anchorRect.bottom + 4
    if (top + height > window.innerHeight - margin) top = Math.max(margin, anchorRect.top - height - 4)
    setPlace({ left, top })
    setActive(nextMenuIndex(items, -1, 1))
    // `items` is read once per opening on purpose (it is usually a fresh array on every render)
  }, [open, align, anchor])

  useEffect(() => {
    if (!open || active < 0) return
    root.current?.querySelector<HTMLElement>(`[data-menu-index="${active}"]`)?.focus()
  }, [open, active, place])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target && (root.current?.contains(target) || anchor.current?.contains(target))) return
      onClose()
    }
    const onBlur = (): void => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [open, onClose, anchor])

  if (!open) return null

  const close = (refocus: boolean): void => {
    onClose()
    if (refocus) anchor.current?.focus()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    let next = -2
    if (event.key === 'ArrowDown') next = nextMenuIndex(items, active, 1)
    else if (event.key === 'ArrowUp') next = nextMenuIndex(items, active, -1)
    else if (event.key === 'Home') next = nextMenuIndex(items, -1, 1)
    else if (event.key === 'End') next = nextMenuIndex(items, items.length, -1)
    else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    } else if (event.key === 'Tab') {
      event.preventDefault()
      close(true)
      return
    }
    if (next === -2) return
    event.preventDefault()
    event.stopPropagation()
    if (next >= 0) setActive(next)
  }

  return createPortal(
    <div
      ref={root}
      className="menu menu--popup"
      role="menu"
      aria-label={label}
      data-gd-menu
      style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: 'hidden' }}
      onKeyDown={onKeyDown}
    >
      {items.map((item, index) =>
        item.kind === 'separator' ? (
          <div key={item.id} className="menu__sep" role="separator" />
        ) : (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className={cx('menu__item', item.danger && 'is-danger')}
            data-menu-index={index}
            tabIndex={index === active ? 0 : -1}
            aria-disabled={item.disabled || undefined}
            onMouseEnter={() => {
              if (!item.disabled) setActive(index)
            }}
            onClick={() => {
              if (item.disabled) return
              close(true)
              item.onSelect()
            }}
          >
            {item.icon ? <Icon name={item.icon} /> : null}
            <span>{item.label}</span>
          </button>
        )
      )}
    </div>,
    document.body
  )
}
