import { useEffect, useId, useRef, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cx } from '../lib/cx'

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Elements inside `root` that Tab can reach, in document order. */
export function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => !element.hasAttribute('hidden') && element.getClientRects().length > 0)
}

/** True while a modal dialog of this kit is open (window shortcuts stay quiet then). */
export function isModalOpen(doc: Document = document): boolean {
  return doc.querySelector('[data-gd-modal]') !== null
}

export interface DialogProps {
  open: boolean
  /** Esc and the cancel button. */
  onClose(): void
  title: string
  description?: ReactNode
  children?: ReactNode
  /** Buttons, right-aligned; the safe choice first. */
  actions?: ReactNode
  /** Called when a field submits the form (Intro). */
  onSubmit?: (() => void) | undefined
  /** 'alertdialog' for confirmations that interrupt. */
  role?: 'dialog' | 'alertdialog'
  width?: number
  className?: string
}

/**
 * Modal dialog: scrim, focus trap, Esc closes, focus returns to the control that opened it.
 * Initial focus goes to the element marked `data-autofocus`, else to the first focusable one.
 */
export function Dialog({ open, onClose, title, description, children, actions, onSubmit, role = 'dialog', width, className }: DialogProps) {
  const titleId = useId()
  const descId = useId()
  const panel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = panel.current
    if (root) {
      const target = root.querySelector<HTMLElement>('[data-autofocus]') ?? focusableWithin(root)[0] ?? root
      target.focus()
    }
    return () => {
      if (opener && opener.isConnected) opener.focus()
    }
  }, [open])

  if (!open) return null

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab' || !panel.current) return
    const items = focusableWithin(panel.current)
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) {
      event.preventDefault()
      return
    }
    const active = document.activeElement
    if (event.shiftKey && (active === first || !panel.current.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !panel.current.contains(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  const body = (
    <>
      <h2 className="t-title dialog__title" id={titleId}>
        {title}
      </h2>
      {description ? (
        <p className="dialog__desc" id={descId}>
          {description}
        </p>
      ) : null}
      {children}
      {actions ? <div className="dialog__actions">{actions}</div> : null}
    </>
  )

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    onSubmit?.()
  }

  return createPortal(
    <div className="scrim" data-gd-modal onKeyDown={onKeyDown}>
      <div ref={panel} className={cx('dialog', className)} role={role} aria-modal="true" aria-labelledby={titleId} aria-describedby={description ? descId : undefined} tabIndex={-1} style={width ? { width } : undefined}>
        {onSubmit ? (
          <form onSubmit={submit} noValidate>
            {body}
          </form>
        ) : (
          body
        )}
      </div>
    </div>,
    document.body
  )
}
