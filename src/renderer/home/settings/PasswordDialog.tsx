import { useEffect, useState } from 'react'
import { PASSWORD_MAX, UNATTENDED_PASSWORD_MIN } from '@shared/constants'
import type { PublicConfig } from '@shared/config'
import { useBridge } from '../../shared/bridge/context'
import { Banner, Button, Dialog, IconButton, TextField } from '../../shared/components'
import { useT } from '../../shared/i18n/I18nProvider'
import { cx } from '../../shared/lib/cx'
import { passwordFormError, passwordStrength, type PasswordFormError } from '../../shared/lib/password-strength'

export interface PasswordDialogProps {
  open: boolean
  onClose(): void
  /** Called with the config main returned once the verifier was stored. */
  onSaved(config: PublicConfig): void
}

/**
 * Unattended-access password: two fields, strength meter, minimum length. The password goes to
 * main once (`security:setUnattendedPassword`), which keeps only an SRP verifier; it is never
 * stored or logged here and the fields are cleared when the dialog closes.
 */
export function PasswordDialog({ open, onClose, onSaved }: PasswordDialogProps) {
  const t = useT()
  const bridge = useBridge()
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState<PasswordFormError | 'failed' | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) {
      setPassword('')
      setRepeat('')
      setVisible(false)
      setError(null)
      setSaving(false)
    }
  }, [open])

  const strength = passwordStrength(password)
  const tone = strength.level === 'weak' ? 'danger' : strength.level === 'fair' ? 'warning' : 'success'

  const save = (): void => {
    const problem = passwordFormError(password, repeat)
    if (problem) {
      setError(problem)
      return
    }
    setSaving(true)
    bridge
      .invoke('security:setUnattendedPassword', { password })
      .then(
        (result) => {
          if (result.ok) onSaved(result.config)
          else setError('too-short')
        },
        () => setError('failed')
      )
      .finally(() => setSaving(false))
  }

  const tooShortText = t('settings.unattended.dialog.errorTooShort', { count: UNATTENDED_PASSWORD_MIN })

  return (
    <Dialog
      open={open}
      onClose={onClose}
      onSubmit={save}
      title={t('settings.unattended.dialog.title')}
      description={t('settings.unattended.dialog.body')}
      actions={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={saving} data-testid="password-save">
            {t('settings.unattended.dialog.save')}
          </Button>
        </>
      }
    >
      <TextField
        label={t('settings.unattended.dialog.new')}
        type={visible ? 'text' : 'password'}
        data-autofocus
        data-testid="password-new"
        autoComplete="new-password"
        maxLength={PASSWORD_MAX}
        value={password}
        invalid={error === 'too-short'}
        onChange={(event) => {
          setPassword(event.target.value)
          setError(null)
        }}
        end={<IconButton icon="eye" pressed={visible} label={t(visible ? 'common.hidePassword' : 'common.showPassword')} onClick={() => setVisible(!visible)} />}
      />
      <div className="strength" aria-live="polite" data-testid="password-strength" data-level={strength.level ?? 'none'}>
        <span className={cx('strength__bars', `strength__bars--${tone}`)} aria-hidden="true">
          {[1, 2, 3, 4].map((bar) => (
            <i key={bar} className={bar <= strength.score ? 'on' : undefined} />
          ))}
        </span>
        {strength.level ? <span className={cx('t-caption', 't-strong', `t-${tone}`)}>{t(`settings.unattended.dialog.strength.${strength.level}`)}</span> : null}
        <span className="t-caption t-subtle">· {t('settings.unattended.dialog.minLength', { count: UNATTENDED_PASSWORD_MIN })}</span>
      </div>
      <TextField
        label={t('settings.unattended.dialog.repeat')}
        type={visible ? 'text' : 'password'}
        data-testid="password-repeat"
        autoComplete="new-password"
        maxLength={PASSWORD_MAX}
        value={repeat}
        error={error === 'too-short' ? tooShortText : error === 'mismatch' ? t('settings.unattended.dialog.errorMismatch') : error === 'failed' ? t('errors.unknown') : null}
        invalid={error === 'mismatch'}
        onChange={(event) => {
          setRepeat(event.target.value)
          setError(null)
        }}
      />
      <Banner tone="brand" icon="lock">
        {t('settings.unattended.dialog.note')}
      </Banner>
    </Dialog>
  )
}
