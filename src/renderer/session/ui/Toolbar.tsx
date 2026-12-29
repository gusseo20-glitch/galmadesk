import { useEffect, useImperativeHandle, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from 'react'
import type { MessageKey } from '@shared/i18n'
import type { PeerTrust } from '@shared/ipc'
import { CAPABILITY, type AuthMode, type DisplayInfo, type FitMode, type KeyboardMode, type QualityPreset } from '@shared/protocol'
import { Icon, type IconName } from '../../shared/icons'
import type { ConnectionStats } from '../../rtc/types'
import { formatBitrate, formatClock, formatDuration, sasGroups } from '../format'
import { useI18n, type Translate } from '../i18n'
import { COMBO_IDS, chordLetter, type ComboId, type LocalCommand, type ResolvedKeyboardMode } from '../keyboard/logic'
import { identityKey } from '../model'
import { Keys, Menu, MenuItem, MenuSeparator, useKeepInside } from './Menu'

export type PopoverId = 'monitor' | 'quality' | 'fit' | 'keys' | 'info'
export type PanelId = 'chat' | 'files'

export interface ConnectionInfo {
  sas: string
  stats: ConnectionStats | null
  durationMs: number
  trust: PeerTrust | null
  mode: AuthMode
  fingerprint: string | null
}

export interface ToolbarHandle {
  focus(): void
  contains(node: Node | null): boolean
}

export interface ToolbarProps {
  ref?: Ref<ToolbarHandle>
  hidden: boolean
  pinned: boolean
  peerName: string
  claimedName: string | null
  elapsedMs: number
  displays: readonly DisplayInfo[]
  currentDisplay: string | null
  quality: QualityPreset
  statsShown: boolean
  fit: FitMode
  fullscreen: boolean
  /** Input can be sent (permission, capability, not view-only). */
  canControl: boolean
  capabilities: readonly string[]
  keyboardSetting: KeyboardMode
  keyboard: ResolvedKeyboardMode
  clipboardAllowed: boolean
  clipboardOn: boolean
  filesAllowed: boolean
  panel: PanelId | null
  unread: number
  popover: PopoverId | null
  info: ConnectionInfo
  onPopover: (popover: PopoverId | null, restoreFocus?: boolean) => void
  onPin: () => void
  onSelectDisplay: (id: string) => void
  onQuality: (preset: QualityPreset) => void
  onToggleStats: () => void
  onFit: (fit: FitMode) => void
  onFullscreen: () => void
  onCombo: (combo: ComboId) => void
  onLock: () => void
  onKeyboardMode: (mode: KeyboardMode) => void
  onClipboard: () => void
  onPanel: (panel: PanelId) => void
  onDisconnect: () => void
  /** Pointer or keyboard focus is inside the toolbar (keeps it visible). */
  onHold: (reason: 'pointer' | 'focus', held: boolean) => void
  onShow: () => void
}

const QUALITY: readonly { preset: QualityPreset; label: MessageKey; hint?: MessageKey }[] = [
  { preset: 'auto', label: 'quality.auto' },
  { preset: 'sharp', label: 'quality.sharp', hint: 'quality.sharpHint' },
  { preset: 'smooth', label: 'quality.smooth', hint: 'quality.smoothHint' },
  { preset: 'saver', label: 'quality.saver' }
]
const FIT: readonly { fit: FitMode; label: MessageKey }[] = [
  { fit: 'window', label: 'fit.window' },
  { fit: 'original', label: 'fit.original' },
  { fit: 'fill', label: 'fit.fill' }
]

function comboKeys(id: ComboId, t: Translate): string[] {
  switch (id) {
    case 'ctrl-alt-del':
      return [t('keys.ctrl'), t('keys.alt'), t('keys.delete')]
    case 'alt-tab':
      return [t('keys.alt'), t('keys.tab')]
    case 'alt-f4':
      return [t('keys.alt'), 'F4']
    case 'ctrl-shift-esc':
      return [t('keys.ctrl'), t('keys.shift'), t('keys.esc')]
    case 'meta':
      return [t('keys.system')]
    case 'print-screen':
      return [t('keys.printScreen')]
  }
}
const COMBO_HINT: Partial<Record<ComboId, MessageKey>> = {
  'alt-tab': 'viewer.keys.altTab',
  'alt-f4': 'viewer.keys.altF4',
  'ctrl-shift-esc': 'viewer.keys.ctrlShiftEsc',
  meta: 'viewer.keys.systemHint'
}

export function chordKeys(command: LocalCommand, t: Translate): string[] {
  return [t('keys.ctrl'), t('keys.alt'), t('keys.shift'), chordLetter(command)]
}

function displayLabel(display: DisplayInfo, index: number, t: Translate): string {
  return display.label.trim() || t('viewer.monitor.screen', { n: index + 1 })
}

/** The facts list shared by the connection-info popover and the statistics overlay. */
export function ConnectionFacts({ info, compact }: { info: ConnectionInfo; compact?: boolean }) {
  const { t, lang } = useI18n()
  const stats = info.stats
  const pending = t('viewer.info.pending')
  const image =
    stats && stats.width && stats.height
      ? t('viewer.info.imageValue', { width: stats.width, height: stats.height, fps: stats.fps === null ? '–' : Math.round(stats.fps), codec: stats.codec ?? '–' })
      : pending
  return (
    <dl className="facts">
      <dt>{t('viewer.info.type.label')}</dt>
      <dd>{stats?.route ? t(stats.route === 'direct' ? 'viewer.info.type.direct' : 'viewer.info.type.relay') : pending}</dd>
      <dt>{t('viewer.info.latency')}</dt>
      <dd>{stats && stats.rttMs !== null ? `${Math.round(stats.rttMs)} ms` : pending}</dd>
      <dt>{t('viewer.info.image')}</dt>
      <dd>{image}</dd>
      <dt>{t('viewer.info.bitrate')}</dt>
      <dd>{stats && stats.bitrateKbps !== null ? formatBitrate(stats.bitrateKbps, lang) : pending}</dd>
      {compact ? null : (
        <>
          <dt>{t('viewer.info.duration')}</dt>
          <dd>{formatDuration(info.durationMs)}</dd>
          <dt>{t('viewer.info.access.label')}</dt>
          <dd>{t(info.mode === 'password' ? 'viewer.info.access.password' : 'viewer.info.access.interactive')}</dd>
          {info.fingerprint ? (
            <>
              <dt>{t('viewer.info.fingerprint')}</dt>
              <dd className="mono selectable">{info.fingerprint}</dd>
            </>
          ) : null}
        </>
      )}
    </dl>
  )
}

export function SecurityCode({ sas, hint, testId }: { sas: string; hint: string; testId?: string }) {
  const { t } = useI18n()
  return (
    <div className="sas">
      <div className="t-over">{t('viewer.info.sas.title')}</div>
      {/* the text content is the code as main gives it ("123 456"): the spaces do not show in the flex row */}
      <div className="sas__code selectable" data-testid={testId} aria-label={sas.replace(/\s+/g, '').split('').join(' ')}>
        {sasGroups(sas).flatMap((group, index) => [index > 0 ? ' ' : null, <b key={index}>{group}</b>])}
      </div>
      <p>{hint}</p>
    </div>
  )
}

interface ItemProps {
  icon: IconName
  label: string
  /** Tooltip text; defaults to the label. `false` = no tooltip. */
  tooltip?: ReactNode | false
  popover?: PopoverId
  open?: boolean
  pressed?: boolean
  disabled?: boolean
  haspopup?: 'menu' | 'dialog'
  className?: string
  onClick: () => void
  /** Text next to the icon. */
  text?: string
  badge?: number
  children?: ReactNode
  buttonRef?: Ref<HTMLButtonElement>
}

function Item({ icon, label, tooltip, open, pressed, disabled, haspopup, className, onClick, text, badge, children, buttonRef }: ItemProps) {
  return (
    <span className="tb-item" data-open={open ? 'true' : undefined}>
      <button
        ref={buttonRef}
        type="button"
        className={`tb-btn${className ? ` ${className}` : ''}`}
        data-tb={icon}
        data-testid={`viewer-tb-${icon}`}
        aria-label={label}
        aria-haspopup={haspopup}
        aria-expanded={haspopup ? Boolean(open) : undefined}
        aria-pressed={pressed}
        aria-disabled={disabled ? true : undefined}
        onClick={() => {
          if (!disabled) onClick()
        }}
      >
        <Icon name={icon} />
        {text}
        {haspopup === 'menu' ? <Icon name="chevron-down" className="chev" /> : null}
      </button>
      {badge ? (
        <span className="tb-badge" aria-hidden="true">
          {badge > 99 ? '99+' : badge}
        </span>
      ) : null}
      {tooltip === false ? null : (
        <span className="tooltip" role="tooltip">
          {tooltip ?? label}
        </span>
      )}
      {open ? children : null}
    </span>
  )
}

function InfoPopover({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useKeepInside(ref)
  return (
    <div
      ref={ref}
      className="pop"
      data-testid="viewer-info"
      role="dialog"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      {children}
    </div>
  )
}

export function Toolbar(props: ToolbarProps) {
  const { t } = useI18n()
  const { popover, onPopover, info } = props
  const wrapRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const [offset, setOffset] = useState(0)
  const drag = useRef<{ startX: number; startOffset: number } | null>(null)

  useImperativeHandle(props.ref, () => ({
    focus: () => barRef.current?.querySelector<HTMLElement>('button:not([aria-disabled="true"])')?.focus(),
    contains: (node) => (wrapRef.current ? wrapRef.current.contains(node) : false)
  }))

  // close the open popover when the pointer goes down anywhere outside the toolbar
  useEffect(() => {
    if (popover === null) return
    const onDown = (event: PointerEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) onPopover(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [popover, onPopover])

  const toggle = (id: PopoverId) => () => onPopover(popover === id ? null : id)
  const closeMenu = (restoreFocus: boolean): void => onPopover(null, restoreFocus)
  const pick = (action: () => void) => () => {
    action()
    onPopover(null, true)
  }

  const clampOffset = (value: number): number => {
    const wrap = wrapRef.current
    const bar = barRef.current
    if (!wrap || !bar) return 0
    const room = Math.max(0, (wrap.clientWidth - bar.offsetWidth) / 2 - 8)
    return Math.max(-room, Math.min(room, value))
  }
  const onGripDown = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { startX: event.clientX, startOffset: offset }
  }
  const onGripMove = (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (drag.current) setOffset(clampOffset(drag.current.startOffset + event.clientX - drag.current.startX))
  }
  const onGripUp = (): void => {
    drag.current = null
  }

  const displayIndex = Math.max(0, props.displays.findIndex((display) => display.id === props.currentDisplay))
  const currentDisplay = props.displays[displayIndex]
  const qualityLabel = t(QUALITY.find((entry) => entry.preset === props.quality)?.label ?? 'quality.auto').toLowerCase()
  const fitLabel = t(FIT.find((entry) => entry.fit === props.fit)?.label ?? 'fit.window').toLowerCase()
  const notAllowed = t('viewer.toolbar.notAllowed', { name: props.peerName })
  const identity = identityKey(info.trust)
  const chatLabel = props.unread > 0 ? t('viewer.toolbar.chatUnread', { count: props.unread }) : t('viewer.toolbar.chat')
  const tip = (text: string, command: LocalCommand): ReactNode => (
    <>
      {text}
      {chordKeys(command, t).map((key, index) => (
        <span className="kbd" key={index}>
          {key}
        </span>
      ))}
    </>
  )

  return (
    <div ref={wrapRef} className="toolbar-wrap" data-hidden={props.hidden} style={offset ? { transform: `translateX(${offset}px)` } : undefined}>
      <div
        ref={barRef}
        className="toolbar"
        data-testid="viewer-toolbar"
        role="toolbar"
        aria-label={t('viewer.toolbar.label')}
        hidden={props.hidden}
        onPointerEnter={() => props.onHold('pointer', true)}
        onPointerLeave={() => props.onHold('pointer', false)}
        onFocus={() => props.onHold('focus', true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) props.onHold('focus', false)
        }}
      >
        <span className="tb-btn tb-grip" title={t('viewer.toolbar.drag')} onPointerDown={onGripDown} onPointerMove={onGripMove} onPointerUp={onGripUp} onPointerCancel={onGripUp}>
          <Icon name="grip" />
        </span>
        <span className="tb-peer" title={props.claimedName ? t('viewer.toolbar.claimedName', { name: props.claimedName }) : undefined}>
          <span className="dot dot--online" />
          <span className="truncate" data-testid="viewer-peer">
            {props.peerName}
          </span>
          <small className="num" aria-label={t('viewer.toolbar.elapsed', { time: formatClock(props.elapsedMs) })}>
            {formatClock(props.elapsedMs)}
          </small>
        </span>
        <span className="tb-sep" />

        <Item
          icon="monitor"
          label={t('viewer.toolbar.monitor', { name: currentDisplay ? displayLabel(currentDisplay, displayIndex, t) : '–' })}
          text={String(displayIndex + 1)}
          haspopup="menu"
          open={popover === 'monitor'}
          onClick={toggle('monitor')}
        >
          <Menu label={t('viewer.monitor.title')} title={t('viewer.monitor.title')} onClose={closeMenu}>
            {props.displays.map((display, index) => (
              <MenuItem key={display.id} checked={display.id === props.currentDisplay} onSelect={pick(() => props.onSelectDisplay(display.id))}>
                {displayLabel(display, index, t)}
                <small className="num">
                  {display.width} × {display.height}
                </small>
              </MenuItem>
            ))}
          </Menu>
        </Item>
        <Item icon="quality" label={t('viewer.toolbar.quality', { value: qualityLabel })} haspopup="menu" open={popover === 'quality'} onClick={toggle('quality')}>
          <Menu label={t('viewer.quality.title')} title={t('viewer.quality.title')} minWidth={310} onClose={closeMenu}>
            {QUALITY.map((entry) => (
              <MenuItem key={entry.preset} checked={entry.preset === props.quality} onSelect={pick(() => props.onQuality(entry.preset))}>
                {t(entry.label)}
                {entry.hint ? <small>{t(entry.hint)}</small> : null}
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem onSelect={pick(props.onToggleStats)}>
              {t(props.statsShown ? 'viewer.stats.hide' : 'viewer.quality.stats')}
              <span className="menu__end">
                <Keys names={chordKeys('stats', t)} />
              </span>
            </MenuItem>
          </Menu>
        </Item>
        <Item icon="fit" label={t('viewer.toolbar.fit', { value: fitLabel })} haspopup="menu" open={popover === 'fit'} onClick={toggle('fit')}>
          <Menu label={t('viewer.fit.title')} title={t('viewer.fit.title')} minWidth={250} onClose={closeMenu}>
            {FIT.map((entry) => (
              <MenuItem key={entry.fit} checked={entry.fit === props.fit} onSelect={pick(() => props.onFit(entry.fit))}>
                {t(entry.label)}
                {entry.fit === 'original' ? <small>100 %</small> : null}
              </MenuItem>
            ))}
          </Menu>
        </Item>
        <Item
          icon="fullscreen"
          label={t(props.fullscreen ? 'viewer.toolbar.exitFullscreen' : 'viewer.toolbar.fullscreen')}
          tooltip={tip(t(props.fullscreen ? 'viewer.toolbar.exitFullscreen' : 'viewer.toolbar.fullscreen'), 'fullscreen')}
          pressed={props.fullscreen}
          onClick={props.onFullscreen}
        />
        <span className="tb-sep" />

        <Item
          icon="keyboard"
          label={t('viewer.toolbar.keys')}
          tooltip={props.canControl ? t('viewer.toolbar.keys') : notAllowed}
          haspopup="menu"
          disabled={!props.canControl}
          open={popover === 'keys'}
          onClick={toggle('keys')}
        >
          <Menu label={t('viewer.toolbar.keys')} title={t('viewer.keys.title')} minWidth={340} onClose={closeMenu}>
            {COMBO_IDS.map((id) => (
              <MenuItem key={id} onSelect={pick(() => props.onCombo(id))}>
                <Keys names={comboKeys(id, t)} />
                {COMBO_HINT[id] ? <small>{t(COMBO_HINT[id])}</small> : null}
              </MenuItem>
            ))}
            {props.capabilities.includes(CAPABILITY.actionLock) ? <MenuItem onSelect={pick(props.onLock)}>{t('viewer.keys.lock')}</MenuItem> : null}
            <MenuSeparator />
            <div className="menu__label t-over">{t('viewer.keys.mode.title')}</div>
            <MenuItem checked={props.keyboardSetting === 'auto'} onSelect={pick(() => props.onKeyboardMode('auto'))}>
              {t('viewer.keys.mode.auto')}
              {props.keyboardSetting === 'auto' ? <small>{t(props.keyboard.mode === 'physical' ? 'viewer.keys.mode.autoPhysical' : 'viewer.keys.mode.autoText')}</small> : null}
            </MenuItem>
            <MenuItem checked={props.keyboardSetting === 'physical'} onSelect={pick(() => props.onKeyboardMode('physical'))}>
              {t('viewer.keys.mode.physical')}
              <small>{t('viewer.keys.mode.physicalHint')}</small>
            </MenuItem>
            <MenuItem checked={props.keyboardSetting === 'text'} onSelect={pick(() => props.onKeyboardMode('text'))}>
              {t('viewer.keys.mode.text')}
              <small>{t('viewer.keys.mode.textHint')}</small>
            </MenuItem>
            <div className="menu__note">{t('viewer.keys.fullscreenHint')}</div>
          </Menu>
        </Item>
        <Item
          icon="clipboard"
          label={t(props.clipboardAllowed && props.clipboardOn ? 'viewer.toolbar.clipboardOn' : 'viewer.toolbar.clipboardOff')}
          tooltip={props.clipboardAllowed ? t(props.clipboardOn ? 'viewer.toolbar.clipboardOn' : 'viewer.toolbar.clipboardOff') : notAllowed}
          pressed={props.clipboardAllowed && props.clipboardOn}
          disabled={!props.clipboardAllowed}
          onClick={props.onClipboard}
        />
        <Item
          icon="folder"
          label={t('viewer.toolbar.files')}
          tooltip={props.filesAllowed ? tip(t('viewer.toolbar.files'), 'files') : notAllowed}
          pressed={props.panel === 'files'}
          disabled={!props.filesAllowed && props.panel !== 'files'}
          onClick={() => props.onPanel('files')}
        />
        <Item icon="chat" label={chatLabel} tooltip={tip(t('viewer.toolbar.chat'), 'chat')} pressed={props.panel === 'chat'} badge={props.unread} onClick={() => props.onPanel('chat')} />
        <span className="tb-sep" />

        <Item
          icon="lock"
          label={t('viewer.toolbar.info')}
          tooltip={tip(t('viewer.toolbar.info'), 'info')}
          haspopup="dialog"
          className="tb-btn--secure"
          open={popover === 'info'}
          onClick={toggle('info')}
        >
          <InfoPopover label={t('viewer.toolbar.info')} onClose={() => onPopover(null, true)}>
            <div className="pop__head">
              <Icon name="lock" size={18} />
              {t('viewer.info.encrypted')}
            </div>
            <SecurityCode sas={info.sas} hint={t('viewer.info.sas.hint')} testId="viewer-sas-bar" />
            <ConnectionFacts info={info} />
            {identity ? (
              <div className="pop__foot" data-tone={info.trust === 'key-changed' ? 'warning' : undefined}>
                <Icon name={info.trust === 'key-changed' ? 'shield-alert' : 'shield-check'} />
                {t(identity)}
              </div>
            ) : null}
          </InfoPopover>
        </Item>
        <button type="button" className="btn btn--danger btn--sm" data-testid="viewer-end" onClick={props.onDisconnect}>
          <Icon name="exit" />
          <span>{t('common.disconnect')}</span>
        </button>
        <Item icon="pin" label={t('viewer.toolbar.pin')} pressed={props.pinned} className="tb-btn--pin" onClick={props.onPin} />
      </div>
      <button type="button" className="tb-handle" data-testid="viewer-toolbar-show" hidden={!props.hidden} aria-label={t('viewer.toolbar.show')} title={t('viewer.toolbar.hint')} onClick={props.onShow} onPointerEnter={props.onShow}>
        <Icon name="chevron-down" />
      </button>
    </div>
  )
}
