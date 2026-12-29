import type { HTMLAttributes, ReactNode } from 'react'
import { Icon, type IconName } from '../icons'
import { cx } from '../lib/cx'

export type Tone = 'brand' | 'success' | 'warning' | 'danger'

export interface BadgeProps {
  tone?: Tone | 'session' | undefined
  icon?: IconName | undefined
  /** Leading presence dot instead of an icon. */
  dot?: DotStatus | undefined
  children: ReactNode
  className?: string
  title?: string
}

/** `.badge`: a short status word. Never colour alone: pair it with an icon, a dot or explicit words. */
export function Badge({ tone, icon, dot, children, className, title }: BadgeProps) {
  return (
    <span className={cx('badge', tone && `badge--${tone}`, className)} title={title}>
      {dot ? <StatusDot status={dot} /> : icon ? <Icon name={icon} /> : null}
      {children}
    </span>
  )
}

export type DotStatus = 'online' | 'offline' | 'warning' | 'danger' | 'session'

/** `.dot`. Decorative: the state must also be written next to it. */
export function StatusDot({ status, className }: { status: DotStatus; className?: string }) {
  return <span className={cx('dot', `dot--${status}`, className)} aria-hidden="true" />
}

export interface BannerProps {
  tone?: Tone | undefined
  icon: IconName
  children: ReactNode
  /** 'alert' interrupts screen readers; use it for errors only. */
  role?: 'status' | 'alert' | undefined
  className?: string
  /** Buttons shown at the end of the banner. */
  actions?: ReactNode
}

/** `.banner`: an inline notice with an icon. */
export function Banner({ tone, icon, children, role, className, actions }: BannerProps) {
  return (
    <div className={cx('banner', tone && `banner--${tone}`, className)} role={role}>
      <Icon name={icon} />
      <span className="banner__text">{children}</span>
      {actions ? <span className="banner__actions">{actions}</span> : null}
    </div>
  )
}

export interface AvatarProps {
  icon: IconName
  size?: 'md' | 'lg'
  tone?: 'brand' | 'warning' | 'danger' | undefined
  /** Presence dot at the corner. */
  dot?: DotStatus | undefined
  className?: string
}

/** `.avatar`: the device glyph of lists and dialogs. */
export function Avatar({ icon, size = 'md', tone, dot, className }: AvatarProps) {
  return (
    <span className={cx('avatar', size === 'lg' && 'avatar--lg', tone && `avatar--${tone}`, className)}>
      <Icon name={icon} size={size === 'lg' ? 24 : 18} />
      {dot ? <StatusDot status={dot} /> : null}
    </span>
  )
}

export interface ProgressProps {
  /** 0..1 */
  value: number
  tone?: 'success' | 'danger' | undefined
  label?: string
  className?: string
}

export function Progress({ value, tone, label, className }: ProgressProps) {
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100)
  return (
    <div className={cx('progress', tone && `progress--${tone}`, className)} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={label}>
      <div className="progress__bar" style={{ width: `${percent}%` }} />
    </div>
  )
}

export function Spinner({ size = 'md', label, className }: { size?: 'sm' | 'md' | 'lg'; label?: string; className?: string }) {
  const a11y = label ? { role: 'status', 'aria-label': label } : { 'aria-hidden': true }
  return <span className={cx('spinner', size === 'lg' && 'spinner--lg', size === 'sm' && 'spinner--inline', className)} {...a11y} />
}

/** `.kbd`: one key of a shortcut hint. */
export function Keycap({ children }: { children: ReactNode }) {
  return <span className="kbd">{children}</span>
}

export interface CardProps extends HTMLAttributes<HTMLElement> {
  as?: 'div' | 'section'
}

export function Card({ as: Tag = 'div', className, ...rest }: CardProps) {
  return <Tag className={cx('card', className)} {...rest} />
}
