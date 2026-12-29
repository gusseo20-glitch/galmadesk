import type { ReactNode } from 'react'
import logoUrl from '../assets/logo.svg'
import { Wordmark } from '../icons'
import { IconButton } from './Button'

export interface AppBarProps {
  /** Page title; without it the bar shows the logo and the wordmark. */
  title?: string
  /** Shows a back button before the title. */
  onBack?: (() => void) | undefined
  backLabel?: string
  /** Right-hand side content. */
  children?: ReactNode
}

/** `.appbar`: the top bar of the main window. */
export function AppBar({ title, onBack, backLabel, children }: AppBarProps) {
  return (
    <header className="appbar">
      {title === undefined ? (
        <div className="appbar__brand">
          <img className="appbar__logo" src={logoUrl} alt="" />
          <Wordmark />
        </div>
      ) : (
        <>
          {onBack ? <IconButton className="btn--back" size="md" iconSize={18} muted={false} icon="arrow-left" label={backLabel ?? ''} onClick={onBack} /> : null}
          <h1 className="appbar__title">{title}</h1>
        </>
      )}
      <div className="appbar__spacer" />
      {children}
    </header>
  )
}

/** The logo mark alone (dialog headers, About). */
export function Logo({ size, className }: { size: number; className?: string }) {
  return <img className={className} src={logoUrl} width={size} height={size} alt="" />
}
