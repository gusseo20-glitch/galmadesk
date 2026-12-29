import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from '../icons'

export interface ToastOptions {
  icon?: IconName
  /** Milliseconds on screen (default 2500). */
  duration?: number
}

type ShowToast = (message: string, options?: ToastOptions) => void

const ToastContext = createContext<ShowToast>(() => undefined)

/** `const toast = useToast(); toast(t('home.thisDevice.copiedToast'), { icon: 'check' })`. */
export function useToast(): ShowToast {
  return useContext(ToastContext)
}

interface ToastState {
  id: number
  message: string
  icon: IconName | undefined
}

/** One toast at a time, bottom centre, announced politely (`role="status"`). */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const counter = useRef(0)

  const show = useCallback<ShowToast>((message, options) => {
    if (timer.current !== null) clearTimeout(timer.current)
    counter.current += 1
    setToast({ id: counter.current, message, icon: options?.icon })
    timer.current = setTimeout(() => {
      timer.current = null
      setToast(null)
    }, options?.duration ?? 2500)
  }, [])

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current)
    },
    []
  )

  const value = useMemo(() => show, [show])
  return (
    <ToastContext.Provider value={value}>
      {children}
      {createPortal(
        <div className="toast-layer" aria-live="polite">
          {toast ? (
            <div className="toast" role="status" key={toast.id}>
              {toast.icon ? <Icon name={toast.icon} /> : null}
              {toast.message}
            </div>
          ) : null}
        </div>,
        document.body
      )}
    </ToastContext.Provider>
  )
}
