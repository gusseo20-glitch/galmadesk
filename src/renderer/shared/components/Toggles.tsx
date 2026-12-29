import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { Icon, type IconName } from '../icons'
import { cx } from '../lib/cx'

export interface SwitchProps {
  checked: boolean
  onChange?: ((checked: boolean) => void) | undefined
  /** Accessible name (the visible text sits next to the switch, not inside it). */
  label: string
  /** Shown as unavailable and ignores input; stays focusable so its `title` can explain why. */
  disabled?: boolean
  title?: string | undefined
  id?: string
  className?: string
}

/** `.switch`: role="switch", Space / Intro toggle. */
export function Switch({ checked, onChange, label, disabled, title, id, className }: SwitchProps) {
  return (
    <button
      type="button"
      id={id}
      role="switch"
      className={cx('switch', className)}
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      title={title}
      onClick={() => {
        if (!disabled) onChange?.(!checked)
      }}
    />
  )
}

export interface CheckboxProps {
  checked: boolean
  onChange(checked: boolean): void
  disabled?: boolean
  children: ReactNode
  className?: string
}

/** `.check`: a labelled checkbox; Space toggles. */
export function Checkbox({ checked, onChange, disabled, children, className }: CheckboxProps) {
  const toggle = (): void => {
    if (!disabled) onChange(!checked)
  }
  return (
    <span
      className={cx('check', className)}
      role="checkbox"
      tabIndex={0}
      aria-checked={checked}
      aria-disabled={disabled || undefined}
      onClick={toggle}
      onKeyDown={(event) => {
        if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault()
          toggle()
        }
      }}
    >
      <span className="check__box">
        <Icon name="check" />
      </span>
      <span>{children}</span>
    </span>
  )
}

export interface ChoiceOption<V extends string | number> {
  value: V
  label: ReactNode
  /** Second line (radio groups only). */
  description?: ReactNode
  icon?: IconName | undefined
}

/** Arrow keys move the selection inside a radio group / tab list (roving tabindex). */
function useRovingChoice<V extends string | number>(options: ReadonlyArray<ChoiceOption<V>>, value: V, onChange: (value: V) => void) {
  const container = useRef<HTMLDivElement>(null)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = options.findIndex((option) => option.value === value)
    let next = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % options.length
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + options.length) % options.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = options.length - 1
    const option = next >= 0 ? options[next] : undefined
    if (!option) return
    event.preventDefault()
    onChange(option.value)
    const buttons = container.current?.querySelectorAll<HTMLElement>('[data-choice]')
    buttons?.[next]?.focus()
  }
  return { container, onKeyDown }
}

export interface SegmentedProps<V extends string | number> {
  value: V
  options: ReadonlyArray<ChoiceOption<V>>
  onChange(value: V): void
  label: string
  /** 'radio' for a setting, 'tab' when it switches what is shown below. */
  kind?: 'radio' | 'tab'
  size?: 'sm' | 'md'
  className?: string
}

/** `.segmented` control. */
export function Segmented<V extends string | number>({ value, options, onChange, label, kind = 'radio', size = 'md', className }: SegmentedProps<V>) {
  const { container, onKeyDown } = useRovingChoice(options, value, onChange)
  return (
    <div ref={container} className={cx('segmented', size === 'sm' && 'segmented--sm', className)} role={kind === 'tab' ? 'tablist' : 'radiogroup'} aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option) => {
        const selected = option.value === value
        const state = kind === 'tab' ? { role: 'tab', 'aria-selected': selected } : { role: 'radio', 'aria-checked': selected }
        return (
          <button key={String(option.value)} type="button" className="segmented__item" data-choice tabIndex={selected ? 0 : -1} onClick={() => onChange(option.value)} {...state}>
            {option.icon ? <Icon name={option.icon} size={14} /> : null}
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

export interface RadioGroupProps<V extends string | number> {
  value: V
  options: ReadonlyArray<ChoiceOption<V>>
  onChange(value: V): void
  label: string
  className?: string
}

/** Vertical radio list with optional descriptions (`.radio` + `.radio__dot`). */
export function RadioGroup<V extends string | number>({ value, options, onChange, label, className }: RadioGroupProps<V>) {
  const { container, onKeyDown } = useRovingChoice(options, value, onChange)
  return (
    <div ref={container} className={cx('radio-group', className)} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option) => {
        const selected = option.value === value
        return (
          <button key={String(option.value)} type="button" className="radio" role="radio" aria-checked={selected} data-choice tabIndex={selected ? 0 : -1} onClick={() => onChange(option.value)}>
            <span className="radio__dot" />
            <span>
              {option.label}
              {option.description ? <small>{option.description}</small> : null}
            </span>
          </button>
        )
      })}
    </div>
  )
}
