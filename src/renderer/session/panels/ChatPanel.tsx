import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { CHAT_MAX_CHARS } from '@shared/constants'
import type { ChatMessage } from '@shared/ipc'
import { Icon } from '../../shared/icons'
import { formatTime } from '../format'
import { useI18n } from '../i18n'

export interface ChatPanelProps {
  name: string
  messages: readonly ChatMessage[]
  /** When the session connected (for the first line); null hides it. */
  startedAt: number | null
  /** The connection is open: messages can be sent. */
  canSend: boolean
  /** Returns false when the message could not be sent. */
  onSend: (text: string) => boolean
  onClose: () => void
}

export function ChatPanel({ name, messages, startedAt, canSend, onSend, onClose }: ChatPanelProps) {
  const { t, lang } = useI18n()
  const [draft, setDraft] = useState('')
  const [tooLong, setTooLong] = useState(false)
  const logRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])
  useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [messages.length])

  const send = (): void => {
    const text = draft.trim()
    if (text.length === 0 || !canSend) return
    if (text.length > CHAT_MAX_CHARS) {
      setTooLong(true)
      return
    }
    if (onSend(text)) setDraft('')
    inputRef.current?.focus()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      send()
    }
  }

  return (
    <aside className="side" aria-label={t('viewer.chat.title')} data-panel="chat" data-testid="viewer-chat">
      <div className="side__head">
        <Icon name="chat" size={18} />
        <h2>{t('viewer.chat.title')}</h2>
        <button type="button" className="btn btn--ghost btn--icon btn--sm is-muted" aria-label={t('viewer.chat.close')} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div ref={logRef} className="side__body" role="log" aria-live="polite" data-testid="viewer-chat-log">
        {startedAt !== null ? <div className="msg msg--sys">{t('viewer.chat.sessionStarted', { time: formatTime(startedAt, lang) })}</div> : null}
        {messages.length === 0 ? <p className="side__empty">{t('viewer.chat.empty', { name })}</p> : null}
        {messages.map((message) => (
          <div key={`${message.from}:${message.id}`} className={`msg ${message.from === 'local' ? 'msg--me' : 'msg--them'}`}>
            {message.text}
            <span className="msg__meta">{message.from === 'local' ? formatTime(message.ts, lang) : `${name} · ${formatTime(message.ts, lang)}`}</span>
          </div>
        ))}
      </div>
      <div className="side__foot">
        <div className="composer">
          <textarea
            ref={inputRef}
            data-testid="viewer-chat-input"
            className="input"
            rows={1}
            value={draft}
            placeholder={t('viewer.chat.placeholder')}
            aria-label={t('viewer.chat.placeholder')}
            aria-invalid={tooLong ? true : undefined}
            disabled={!canSend}
            onChange={(event) => {
              setDraft(event.target.value)
              setTooLong(event.target.value.trim().length > CHAT_MAX_CHARS)
            }}
            onKeyDown={onKeyDown}
          />
          <button
            type="button"
            data-testid="viewer-chat-send"
            className={`btn btn--primary btn--icon${!canSend || draft.trim().length === 0 ? ' is-disabled' : ''}`}
            aria-label={t('viewer.chat.send')}
            aria-disabled={!canSend || draft.trim().length === 0 ? true : undefined}
            onClick={send}
          >
            <Icon name="send" size={18} />
          </button>
        </div>
        {tooLong ? (
          <p className="composer__error" role="alert">
            {t('viewer.chat.tooLong')}
          </p>
        ) : (
          <p>
            <span className="kbd">{t('keys.enter')}</span> {t('viewer.chat.hintSend')} · <span className="kbd">{t('keys.shift')}</span> <span className="kbd">{t('keys.enter')}</span>{' '}
            {t('viewer.chat.hintNewline')}
          </p>
        )}
      </div>
    </aside>
  )
}
