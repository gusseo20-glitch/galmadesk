import { useCallback, useEffect, useRef, useState } from 'react'
import { Icon, type IconName } from '../../shared/icons'

export interface ToastItem {
  id: number
  text: string
  icon?: IconName
}

const TOAST_MS = 5000
const MAX_TOASTS = 3

/** Short-lived notices at the bottom of the stage (permission changes, hints). */
export function useToasts(): { toasts: ToastItem[]; push: (text: string, icon?: IconName) => void } {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const next = useRef(1)
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const all = timers.current
    return () => {
      for (const timer of all) clearTimeout(timer)
    }
  }, [])
  const push = useCallback((text: string, icon?: IconName) => {
    const id = next.current++
    setToasts((list) => [...list, icon ? { id, text, icon } : { id, text }].slice(-MAX_TOASTS))
    const timer = setTimeout(() => {
      timers.current.delete(timer)
      setToasts((list) => list.filter((toast) => toast.id !== id))
    }, TOAST_MS)
    timers.current.add(timer)
  }, [])
  return { toasts, push }
}

export function Toasts({ toasts }: { toasts: readonly ToastItem[] }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div className="toast" data-testid="viewer-toast" key={toast.id}>
          {toast.icon ? <Icon name={toast.icon} /> : null}
          <span>{toast.text}</span>
        </div>
      ))}
    </div>
  )
}
