import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { cx } from '../lib/cx'

export interface TooltipProps {
  text: ReactNode
  children: ReactNode
  placement?: 'top' | 'bottom'
  className?: string
}

/** `.tooltip` shown on hover (after a short delay) and at once on keyboard focus; Esc hides it. */
export function Tooltip({ text, children, placement = 'bottom', className }: TooltipProps) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancel = (): void => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }
  useEffect(() => cancel, [])
  return (
    <span
      className={cx('tooltip-host', className)}
      aria-describedby={open ? id : undefined}
      onMouseEnter={() => {
        cancel()
        timer.current = setTimeout(() => setOpen(true), 450)
      }}
      onMouseLeave={() => {
        cancel()
        setOpen(false)
      }}
      onFocus={() => setOpen(true)}
      onBlur={() => {
        cancel()
        setOpen(false)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) setOpen(false)
      }}
    >
      {children}
      {open ? (
        <span className={cx('tooltip', `tooltip--${placement}`)} role="tooltip" id={id}>
          {text}
        </span>
      ) : null}
    </span>
  )
}
