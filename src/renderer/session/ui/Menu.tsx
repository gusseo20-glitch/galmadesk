import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { Icon } from '../../shared/icons'

export interface MenuProps {
  label: string
  /** Shown as the small heading inside the menu. */
  title?: string
  minWidth?: number
  onClose: (restoreFocus: boolean) => void
  children: ReactNode
}

const EDGE_PX = 8

/**
 * Popovers hang from their toolbar button; in a narrow window (or next to an open side panel)
 * that would put part of them outside. Shifts the element sideways so that it stays inside the
 * stage, and again whenever the window is resized.
 */
export function useKeepInside(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const place = (): void => {
      element.style.translate = ''
      const rect = element.getBoundingClientRect()
      // the stage ends where an open side panel begins
      const limit = (element.closest('.stage')?.getBoundingClientRect().right ?? document.documentElement.clientWidth) - EDGE_PX
      let shift = 0
      if (rect.right > limit) shift = limit - rect.right
      if (rect.left + shift < EDGE_PX) shift = EDGE_PX - rect.left
      if (shift !== 0) element.style.translate = `${Math.round(shift)}px 0`
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [ref])
}

function items(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')]
}

/** Popup menu with roving focus: arrows, Home / End, Esc; Enter and Space activate the item. */
export function Menu({ label, title, minWidth, onClose, children }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  useKeepInside(ref)

  useEffect(() => {
    const root = ref.current
    if (!root) return
    const all = items(root)
    const start = all.find((item) => item.getAttribute('aria-checked') === 'true') ?? all[0]
    start?.focus({ preventScroll: true })
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const root = ref.current
    if (!root) return
    const all = items(root)
    const index = all.indexOf(document.activeElement as HTMLElement)
    let next: HTMLElement | undefined
    if (event.key === 'ArrowDown') next = all[(index + 1) % all.length]
    else if (event.key === 'ArrowUp') next = all[(index - 1 + all.length) % all.length]
    else if (event.key === 'Home') next = all[0]
    else if (event.key === 'End') next = all.at(-1)
    else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose(true)
      return
    } else if (event.key === 'Tab') {
      onClose(false)
      return
    } else if ((event.key === 'Enter' || event.key === ' ') && index >= 0) {
      event.preventDefault()
      all[index]?.click()
      return
    } else return
    event.preventDefault()
    next?.focus({ preventScroll: true })
  }

  const style: CSSProperties | undefined = minWidth ? { minWidth } : undefined
  return (
    <div ref={ref} className="menu" role="menu" aria-label={label} style={style} onKeyDown={onKeyDown}>
      {title ? <div className="menu__label t-over">{title}</div> : null}
      {children}
    </div>
  )
}

export interface MenuItemProps {
  /** `true` / `false` makes it a radio item. */
  checked?: boolean
  disabled?: boolean
  onSelect: () => void
  children: ReactNode
}

export function MenuItem({ checked, disabled, onSelect, children }: MenuItemProps) {
  const radio = checked !== undefined
  return (
    <div
      className="menu__item"
      role={radio ? 'menuitemradio' : 'menuitem'}
      aria-checked={radio ? checked : undefined}
      aria-disabled={disabled ? true : undefined}
      tabIndex={-1}
      onClick={() => {
        if (!disabled) onSelect()
      }}
    >
      {children}
      {radio ? <Icon name="check" className="tick" /> : null}
    </div>
  )
}

export function MenuSeparator() {
  return <div className="menu__sep" role="separator" />
}

/** Key caps, e.g. Ctrl Alt Supr. */
export function Keys({ names }: { names: readonly string[] }) {
  return (
    <span className="keys">
      {names.map((name, index) => (
        <span className="kbd" key={index}>
          {name}
        </span>
      ))}
    </span>
  )
}
