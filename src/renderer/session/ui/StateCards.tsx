import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { PasswordPrompt, SessionOutcome } from '@shared/ipc'
import { Icon, type IconName } from '../../shared/icons'
import { formatDate, formatDuration } from '../format'
import { useI18n } from '../i18n'
import type { OutcomeView } from '../model'
import { useNow } from '../useConnection'
import { SecurityCode } from './Toolbar'

function Overlay({ children }: { children: ReactNode }) {
  return <div className="overlay">{children}</div>
}

/** `{name}` in a sentence, with the name in bold (the placeholder is replaced after translation). */
function WithName({ text, name }: { text: string; name: string }) {
  const marker = '\u0000'
  const parts = text.split(marker)
  if (parts.length === 1) return <>{text}</>
  return (
    <>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 ? <b>{name}</b> : null}
          {part}
        </span>
      ))}
    </>
  )
}
/** Placeholder value that `WithName` turns into a bold name. */
const NAME = '\u0000'

function Quote({ claimed }: { claimed: string | null }) {
  const { t } = useI18n()
  return claimed ? <p className="state__quote">{t('incoming.claimsName', { name: claimed })}</p> : null
}

// ───────────────────────────── connecting ─────────────────────────────

export interface ConnectingCardProps {
  name: string
  /** Grouped id, shown under the title when the title is an alias. */
  idText: string | null
  claimed: string | null
  step: 1 | 2 | 3 | 4
  onCancel: () => void
}

export function ConnectingCard({ name, idText, claimed, step, onCancel }: ConnectingCardProps) {
  const { t } = useI18n()
  const steps = [t('viewer.connecting.step.server'), t('viewer.connecting.step.peer'), t('viewer.connecting.step.secure'), ...(step === 4 ? [t('viewer.connecting.step.video')] : [])]
  return (
    <Overlay>
      <section className="state" role="status" data-card="connecting" data-testid="viewer-connecting" data-step={step}>
        <span className="avatar avatar--lg avatar--brand">
          <Icon name="monitor" size={24} />
        </span>
        <h2>{t('viewer.connecting.title', { name })}</h2>
        {idText ? <p className="id">{idText}</p> : null}
        <Quote claimed={claimed} />
        <ul className="steps">
          {steps.map((label, index) => {
            const n = index + 1
            return (
              <li key={n} className={n < step ? 'done' : n === step ? 'now' : undefined}>
                {n < step ? <Icon name="check" /> : n === step ? <span className="spinner" /> : <span className="todo" />}
                {label}
              </li>
            )
          })}
        </ul>
        <div className="state__actions">
          <button type="button" className="btn btn--secondary" data-testid="viewer-end" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        </div>
      </section>
    </Overlay>
  )
}

// ───────────────────────────── waiting for acceptance ─────────────────────────────

function useCountdown(until: number): { secondsLeft: number; fraction: number } {
  const started = useRef(Date.now())
  const now = useNow(true, 250)
  const total = Math.max(1, until - started.current)
  const left = Math.max(0, until - now)
  return { secondsLeft: Math.ceil(left / 1000), fraction: Math.max(0, Math.min(1, left / total)) }
}

export interface WaitingCardProps {
  name: string
  claimed: string | null
  sas: string
  expiresAt: number
  offersPassword: boolean
  onCancel: () => void
  onUsePassword: () => void
}

export function WaitingCard({ name, claimed, sas, expiresAt, offersPassword, onCancel, onUsePassword }: WaitingCardProps) {
  const { t } = useI18n()
  const { secondsLeft, fraction } = useCountdown(expiresAt)
  return (
    <Overlay>
      <section className="state" role="status" data-card="waiting" data-testid="viewer-waiting">
        <span className="avatar avatar--lg avatar--brand">
          <Icon name="user" size={24} />
        </span>
        <h2>{t('viewer.waiting.title')}</h2>
        <p>
          <WithName text={t('viewer.waiting.body', { name: NAME })} name={name} />
        </p>
        <Quote claimed={claimed} />
        <SecurityCode sas={sas} hint={t('viewer.waiting.sasHint')} testId="viewer-sas" />
        <div className="progress" aria-hidden="true">
          <div className="progress__bar" style={{ width: `${Math.round(fraction * 100)}%` }} />
        </div>
        <p aria-live="off">{t('viewer.waiting.expires', { seconds: secondsLeft })}</p>
        <div className="state__actions">
          <button type="button" className="btn btn--secondary" data-testid="viewer-end" onClick={onCancel}>
            {t('common.cancel')}
          </button>
        </div>
        {offersPassword ? (
          <p className="state__alt">
            {t('viewer.waiting.unattendedQuestion')}{' '}
            <button type="button" className="btn btn--link" data-testid="viewer-use-password" onClick={onUsePassword}>
              {t('viewer.waiting.usePassword')}
            </button>
          </p>
        ) : null}
      </section>
    </Overlay>
  )
}

// ───────────────────────────── password ─────────────────────────────

export interface PasswordCardProps {
  name: string
  prompt: PasswordPrompt
  /** Proof in flight (phase `authorizing`). */
  checking: boolean
  /** The password could not even be handed to main (already translated). */
  submitError: string | null
  /** The host user is also being asked: "Pedir que acepten la conexión" returns to the waiting card. */
  canAskInstead: boolean
  /** The host offers no dialog at all. */
  passwordOnly: boolean
  onSubmit: (password: string, remember: boolean) => void
  onCancel: () => void
  onAskInstead: () => void
}

export function PasswordCard({ name, prompt, checking, submitError, canAskInstead, passwordOnly, onSubmit, onCancel, onAskInstead }: PasswordCardProps) {
  const { t } = useI18n()
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [reveal, setReveal] = useState(false)
  const [emptyError, setEmptyError] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const busy = checking || prompt.status === 'checking'
  const locked = prompt.status === 'locked' && prompt.retryAt !== null
  const now = useNow(locked, 500)
  const lockLeft = locked && prompt.retryAt !== null ? Math.max(0, Math.ceil((prompt.retryAt - now) / 1000)) : 0
  const isLocked = locked && lockLeft > 0

  useEffect(() => {
    if (busy) return
    const input = inputRef.current
    if (!input) return
    input.focus()
  }, [busy, prompt.status])

  // a refused password never stays in the field
  const refused = prompt.status === 'wrong' || prompt.status === 'locked'
  useEffect(() => {
    if (refused) setPassword('')
  }, [refused, prompt.attemptsLeft, prompt.retryAt])

  let error: string | null = null
  if (isLocked) error = lockLeft >= 90 ? t('viewer.password.locked', { minutes: Math.ceil(lockLeft / 60) }) : t('viewer.password.lockedSeconds', { seconds: lockLeft })
  else if (emptyError) error = t('viewer.password.empty')
  else if (submitError !== null) error = submitError
  else if (prompt.status === 'wrong' || (prompt.status === 'locked' && !isLocked)) {
    if (prompt.usedSaved) error = t('viewer.password.savedRejected')
    else if (prompt.attemptsLeft !== null && prompt.attemptsLeft > 0 && prompt.status === 'wrong') error = t('viewer.password.wrong', { count: prompt.attemptsLeft })
    else error = t('viewer.password.wrongPlain')
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy || isLocked) return
    if (password.length === 0) {
      setEmptyError(true)
      inputRef.current?.focus()
      return
    }
    onSubmit(password, remember)
  }

  return (
    <Overlay>
      <section className="state" data-card="password" data-testid="viewer-password" data-status={isLocked ? 'locked' : busy ? 'checking' : prompt.status}>
        <span className="avatar avatar--lg avatar--brand">
          <Icon name="key" size={24} />
        </span>
        <h2>{t('viewer.password.title')}</h2>
        <p>
          <WithName text={t('viewer.password.body', { name: NAME })} name={name} />
        </p>
        <form onSubmit={submit} noValidate>
          <div className="field">
            <label className="sr-only" htmlFor="viewer-password">
              {t('viewer.password.label')}
            </label>
            <div className="input-group">
              <input
                ref={inputRef}
                id="viewer-password"
                data-testid="viewer-password-input"
                className="input"
                type={reveal ? 'text' : 'password'}
                value={password}
                maxLength={256}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-invalid={error !== null && !busy ? true : undefined}
                aria-describedby="viewer-password-note"
                onChange={(event) => {
                  setPassword(event.target.value)
                  setEmptyError(false)
                }}
              />
              <span className="input-group__end">
                <button
                  type="button"
                  className="btn btn--ghost btn--icon btn--sm is-muted"
                  aria-label={t(reveal ? 'common.hidePassword' : 'common.showPassword')}
                  aria-pressed={reveal}
                  onClick={() => setReveal((value) => !value)}
                >
                  <Icon name="eye" />
                </button>
              </span>
            </div>
            <div id="viewer-password-note">
              {busy ? (
                <p className="field__hint" role="status">
                  <span className="spinner" />
                  {t(prompt.usedSaved ? 'viewer.password.usingSaved' : 'viewer.password.checking')}
                </p>
              ) : error !== null ? (
                <p className="field__error" role="alert" data-testid="viewer-password-error">
                  <Icon name="alert" />
                  <span>{error}</span>
                </p>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            className="check"
            data-testid="viewer-password-remember"
            role="checkbox" aria-checked={remember} disabled={busy}
            onClick={() => setRemember((value) => !value)}
            onKeyDown={(event) => {
              // like a native checkbox: Space toggles, Enter submits the form
              if (event.key === 'Enter') {
                event.preventDefault()
                event.currentTarget.form?.requestSubmit()
              }
            }}
          >
            <span className="check__box">
              <Icon name="check" />
            </span>
            {t('viewer.password.remember')}
          </button>
          <div className="state__actions">
            <button type="button" className="btn btn--secondary" data-testid="viewer-end" onClick={onCancel}>
              {t('common.cancel')}
            </button>
            <button type="submit" data-testid="viewer-password-submit" className={`btn btn--primary${busy || isLocked ? ' is-disabled' : ''}`} aria-disabled={busy || isLocked ? true : undefined}>
              {t('common.connect')}
            </button>
          </div>
        </form>
        {canAskInstead ? (
          <p className="state__alt">
            <button type="button" className="btn btn--link" data-testid="viewer-ask-instead" onClick={onAskInstead}>
              {t('viewer.password.askInstead')}
            </button>
          </p>
        ) : passwordOnly ? (
          <p className="state__alt">{t('viewer.waiting.passwordOnly')}</p>
        ) : null}
      </section>
    </Overlay>
  )
}

// ───────────────────────────── reconnecting ─────────────────────────────

export function ReconnectingCard({ name, deadline, onDisconnect }: { name: string; deadline: number; onDisconnect: () => void }) {
  const { t } = useI18n()
  const now = useNow(true, 500)
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
  return (
    <Overlay>
      <section className="state" role="status" data-card="reconnecting" data-testid="viewer-reconnecting">
        <span className="spinner spinner--lg" />
        <h2>{t('viewer.reconnecting.title')}</h2>
        <p aria-live="off">
          <WithName text={t('viewer.reconnecting.bodyDeadline', { name: NAME, seconds })} name={name} />
        </p>
        <div className="state__actions">
          <button type="button" className="btn btn--secondary" data-testid="viewer-end" onClick={onDisconnect}>
            {t('common.disconnect')}
          </button>
        </div>
      </section>
    </Overlay>
  )
}

// ───────────────────────────── ended / rejected / errors ─────────────────────────────

export interface SessionSummaryData {
  durationMs: number
  sent: number
  received: number
  route: 'direct' | 'relay' | null
}

export interface EndedCardProps {
  name: string
  outcome: Exclude<SessionOutcome, { kind: 'identity-changed' }>
  view: OutcomeView
  summary: SessionSummaryData | null
  canRetry: boolean
  /** A retry is being started. */
  busy: boolean
  /** Why the last retry did not start (already translated). */
  retryError: string | null
  onClose: () => void
  onRetry: () => void
}

const TONE_CLASS = { neutral: '', danger: ' avatar--danger', warning: ' avatar--warning' } as const

export function EndedCard({ name, outcome, view, summary, canRetry, busy, retryError, onClose, onRetry }: EndedCardProps) {
  const { t } = useI18n()
  const primaryRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    ;(primaryRef.current ?? closeRef.current)?.focus()
  }, [])
  const files: string[] = []
  if (summary) {
    if (summary.sent > 0) files.push(t('viewer.ended.filesSent', { count: summary.sent }))
    if (summary.received > 0) files.push(t('viewer.ended.filesReceived', { count: summary.received }))
  }
  return (
    <Overlay>
      <section
        className="state"
        role={view.alert ? 'alert' : 'status'}
        data-card="ended"
        data-tone={view.tone}
        data-testid="viewer-ended"
        data-outcome={outcome.kind}
        data-reason={outcome.reason}
        data-by={outcome.kind === 'ended' ? outcome.by : ''}
      >
        <span className={`avatar avatar--lg${TONE_CLASS[view.tone]}`}>
          <Icon name={view.icon as IconName} size={24} />
        </span>
        <h2>{t(view.title)}</h2>
        <p data-testid="viewer-ended-message">
          <WithName text={t(view.body, { name: NAME })} name={name} />
        </p>
        {summary && view.summary ? (
          <dl className="summary" data-testid="viewer-summary">
            <div>
              <dt>{t('viewer.ended.duration')}</dt>
              <dd>{formatDuration(summary.durationMs)}</dd>
            </div>
            <div>
              <dt>{t('viewer.ended.files')}</dt>
              <dd>{files.length > 0 ? files.join(' · ') : t('viewer.ended.filesNone')}</dd>
            </div>
            <div>
              <dt>{t('viewer.ended.connection')}</dt>
              <dd>{summary.route === null ? '–' : t(summary.route === 'direct' ? 'viewer.ended.direct' : 'viewer.ended.relay')}</dd>
            </div>
          </dl>
        ) : null}
        {retryError !== null ? (
          <p className="state__error" role="alert" data-testid="viewer-retry-error">
            <Icon name="alert" />
            <span>{retryError}</span>
          </p>
        ) : null}
        <div className="state__actions">
          <button ref={closeRef} type="button" className="btn btn--secondary" data-testid="viewer-close" onClick={onClose}>
            {t('common.close')}
          </button>
          {canRetry ? (
            <button ref={primaryRef} type="button" data-testid="viewer-retry" className={`btn btn--primary${busy ? ' is-disabled' : ''}`} aria-disabled={busy ? true : undefined} onClick={busy ? undefined : onRetry}>
              {t(view.retryLabel)}
            </button>
          ) : null}
        </div>
      </section>
    </Overlay>
  )
}

// ───────────────────────────── identity changed ─────────────────────────────

export interface KeyChangedCardProps {
  name: string
  outcome: Extract<SessionOutcome, { kind: 'identity-changed' }>
  canRetry: boolean
  busy: boolean
  retryError: string | null
  /** "No conectar": the default. */
  onAbort: () => void
  /** "Confiar en la clave nueva": replaces the pin and connects again. */
  onTrust: () => void
}

export function KeyChangedCard({ name, outcome, canRetry, busy, retryError, onAbort, onTrust }: KeyChangedCardProps) {
  const { t, lang } = useI18n()
  const abortRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    abortRef.current?.focus()
  }, [])
  return (
    <Overlay>
      <section
        className="state state--wide"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="key-changed-title"
        aria-describedby="key-changed-body"
        data-card="key-changed"
        data-testid="viewer-ended"
        data-outcome="identity-changed"
        data-reason=""
        data-by=""
        onKeyDown={(event) => {
          if (event.key === 'Escape') onAbort()
        }}
      >
        <span className="avatar avatar--lg avatar--danger">
          <Icon name="shield-alert" size={24} />
        </span>
        <h2 id="key-changed-title">{t('errors.keyChanged.title', { name })}</h2>
        <p id="key-changed-body">{t('errors.keyChanged.body')}</p>
        <dl className="prints">
          <div>
            <dt>{t('viewer.keyChanged.pinned')}</dt>
            <dd>
              {outcome.pinnedFingerprint}
              <small>{t('viewer.keyChanged.since', { date: formatDate(outcome.pinnedSince, lang) })}</small>
            </dd>
          </div>
          <div>
            <dt>{t('viewer.keyChanged.presented')}</dt>
            <dd>{outcome.presentedFingerprint}</dd>
          </div>
        </dl>
        {retryError !== null ? (
          <p className="state__error" role="alert" data-testid="viewer-retry-error">
            <Icon name="alert" />
            <span>{retryError}</span>
          </p>
        ) : null}
        <div className="state__actions">
          {canRetry ? (
            <button type="button" data-testid="viewer-trust-key" className={`btn btn--danger-outline${busy ? ' is-disabled' : ''}`} aria-disabled={busy ? true : undefined} onClick={busy ? undefined : onTrust}>
              {t('errors.keyChanged.trust')}
            </button>
          ) : null}
          <button ref={abortRef} type="button" className="btn btn--primary" data-testid="viewer-close" onClick={onAbort}>
            {t('errors.keyChanged.abort')}
          </button>
        </div>
      </section>
    </Overlay>
  )
}
