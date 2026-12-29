import type { Ref } from 'react'
import { Icon } from '../icons'
import { cx } from '../lib/cx'

export interface SelectOption<V extends string | number> {
  value: V
  label: string
}

export interface SelectProps<V extends string | number> {
  value: V
  options: ReadonlyArray<SelectOption<V>>
  onChange(value: V): void
  /** Accessible name when no visible <label> points at `id`. */
  label?: string
  id?: string
  size?: 'sm' | 'md'
  disabled?: boolean
  className?: string
  ref?: Ref<HTMLSelectElement>
}

/** A native <select> dressed as `.select`: the OS list gives keyboard and screen-reader support for free. */
export function Select<V extends string | number>({ value, options, onChange, label, id, size = 'md', disabled, className, ref }: SelectProps<V>) {
  return (
    <span className={cx('select', 'select--native', size === 'sm' && 'select--sm', disabled && 'is-disabled', className)}>
      <select
        ref={ref}
        id={id}
        aria-label={label}
        disabled={disabled}
        value={String(value)}
        onChange={(event) => {
          const picked = options.find((option) => String(option.value) === event.target.value)
          if (picked) onChange(picked.value)
        }}
      >
        {options.map((option) => (
          <option key={String(option.value)} value={String(option.value)}>
            {option.label}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" />
    </span>
  )
}
