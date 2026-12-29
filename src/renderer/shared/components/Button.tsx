import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react'
import { Icon, type IconName, type IconSize } from '../icons'
import { cx } from '../lib/cx'

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'link' | 'danger' | 'danger-outline'
export type ButtonSize = 'sm' | 'md' | 'lg' | 'xl'

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  variant?: ButtonVariant
  size?: ButtonSize
  /** Leading icon. */
  icon?: IconName | undefined
  /** Trailing icon. */
  iconEnd?: IconName | undefined
  iconSize?: IconSize
  block?: boolean
  /** Subdued text colour (ghost buttons in bars). */
  muted?: boolean
  /** Text colour override for ghost / secondary buttons. */
  tone?: 'danger' | 'success' | undefined
  /** Shows a spinner instead of the leading icon and ignores clicks. */
  busy?: boolean
  type?: 'button' | 'submit'
  ref?: Ref<HTMLButtonElement>
  children?: ReactNode
}

/** `.btn` of ui.css. A disabled button is never the only explanation: say why next to it. */
export function Button({ variant = 'secondary', size = 'md', icon, iconEnd, iconSize, block, muted, tone, busy, className, children, disabled, onClick, type = 'button', ref, ...rest }: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx('btn', `btn--${variant}`, size !== 'md' && `btn--${size}`, block && 'btn--block', muted && 'is-muted', tone && `is-${tone}`, className)}
      disabled={disabled}
      aria-busy={busy || undefined}
      onClick={busy ? undefined : onClick}
      {...rest}
    >
      {busy ? <span className="spinner spinner--inline" aria-hidden="true" /> : icon ? <Icon name={icon} size={iconSize ?? 16} /> : null}
      {children}
      {iconEnd ? <Icon name={iconEnd} size={iconSize ?? 16} /> : null}
    </button>
  )
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'aria-label' | 'children'> {
  icon: IconName
  /** Accessible name; also the native tooltip unless `title` is given. */
  label: string
  size?: 'sm' | 'md'
  iconSize?: IconSize
  muted?: boolean
  /** Makes it a toggle button (`aria-pressed`). */
  pressed?: boolean | undefined
  ref?: Ref<HTMLButtonElement>
}

/** Icon-only ghost button; always labelled. */
export function IconButton({ icon, label, size = 'sm', iconSize, muted = true, pressed, className, title, ref, ...rest }: IconButtonProps) {
  return (
    <button
      ref={ref}
      type="button"
      className={cx('btn', 'btn--ghost', 'btn--icon', size === 'sm' && 'btn--sm', muted && 'is-muted', className)}
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      {...rest}
    >
      <Icon name={icon} size={iconSize ?? 16} />
    </button>
  )
}
