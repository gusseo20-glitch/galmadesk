import { useId, type InputHTMLAttributes, type ReactNode, type Ref } from 'react'
import { Icon, type IconName } from '../icons'
import { cx } from '../lib/cx'

export interface TextInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: 'sm' | 'md'
  mono?: boolean
  invalid?: boolean
  ref?: Ref<HTMLInputElement>
}

/** Bare `.input`. */
export function TextInput({ size = 'md', mono, invalid, className, ref, spellCheck = false, autoComplete = 'off', ...rest }: TextInputProps) {
  return (
    <input
      ref={ref}
      className={cx('input', size === 'sm' && 'input--sm', mono && 'mono', className)}
      aria-invalid={invalid || undefined}
      spellCheck={spellCheck}
      autoComplete={autoComplete}
      {...rest}
    />
  )
}

export interface TextFieldProps extends TextInputProps {
  label?: ReactNode
  hint?: ReactNode
  /** Error text: shown under the field with an icon and announced (`role="alert"`). */
  error?: ReactNode
  leadingIcon?: IconName | undefined
  /** Controls placed inside the field at its end (for example a show-password button). */
  end?: ReactNode
  fieldClassName?: string
}

/** Labelled field with hint and inline error (`.field` of ui.css). */
export function TextField({ label, hint, error, leadingIcon, end, id, fieldClassName, invalid, ...input }: TextFieldProps) {
  const auto = useId()
  const inputId = id ?? auto
  const describedBy = error ? `${inputId}-error` : hint ? `${inputId}-hint` : undefined
  const control = <TextInput id={inputId} invalid={invalid ?? Boolean(error)} aria-describedby={describedBy} {...input} />
  return (
    <div className={cx('field', fieldClassName)}>
      {label ? (
        <label className="field__label" htmlFor={inputId}>
          {label}
        </label>
      ) : null}
      {leadingIcon || end ? (
        <div className={cx('input-group', end ? 'input-group--end' : null)}>
          {leadingIcon ? <Icon name={leadingIcon} /> : null}
          {control}
          {end ? <span className="input-group__end">{end}</span> : null}
        </div>
      ) : (
        control
      )}
      {error ? (
        <p className="field__error" id={`${inputId}-error`} role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </p>
      ) : hint ? (
        <p className="field__hint" id={`${inputId}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}
