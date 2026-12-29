import type { ReactNode } from 'react'
import { Card, Icon, type IconName } from '../../shared/components'
import { cx } from '../../shared/lib/cx'

/** A titled block of settings rows inside one card. */
export function Group({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className="group">
      {title || aside ? (
        <div className="group__title">
          {title ? <h3>{title}</h3> : <span />}
          {aside}
        </div>
      ) : null}
      <Card className="group__body">{children}</Card>
    </div>
  )
}

export interface SettingProps {
  label: ReactNode
  hint?: ReactNode
  icon?: IconName
  /** The control, at the end of the row (or below the text with `stack`). */
  children?: ReactNode
  stack?: boolean
  compact?: boolean
  sub?: boolean
  /** `for` of the label when the control is a labelled input. */
  htmlFor?: string
}

/** One settings row: label and one-line explanation on the left, one control on the right. */
export function Setting({ label, hint, icon, children, stack, compact, sub, htmlFor }: SettingProps) {
  const text = (
    <>
      {icon ? <Icon name={icon} size={18} /> : null}
      {label}
    </>
  )
  return (
    <div className={cx('setting', stack && 'setting--stack', compact && 'setting--compact', sub && 'setting--sub')}>
      <div>
        {htmlFor ? (
          <label className="setting__label" htmlFor={htmlFor}>
            {text}
          </label>
        ) : (
          <div className="setting__label">{text}</div>
        )}
        {hint ? <div className="setting__desc">{hint}</div> : null}
      </div>
      {children}
    </div>
  )
}

export function SectionHead({ id, title, subtitle }: { id: string; title: string; subtitle?: string }) {
  return (
    <div className="section__head">
      <h2 className="t-page" id={id}>
        {title}
      </h2>
      {subtitle ? <p>{subtitle}</p> : null}
    </div>
  )
}
