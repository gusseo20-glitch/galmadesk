import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { PeerEntry } from '@shared/ipc'
import { ALIAS_MAX } from '@shared/constants'
import { formatDeviceId } from '@shared/protocol'
import { useBridge } from '../shared/bridge/context'
import { Avatar, Badge, Button, Card, Dialog, Icon, IconButton, Menu, Segmented, TextField, isModalOpen, useToast, type IconName, type MenuEntry } from '../shared/components'
import { useNow } from '../shared/hooks/useNow'
import { useLang, useT } from '../shared/i18n/I18nProvider'
import { cx } from '../shared/lib/cx'
import { formatWhen } from '../shared/lib/time'
import { peerTitle, useDeviceStatus, useMainData, useMainStore, usePeers } from './context'
import { listPeers, presenceOf, type RecentsTab } from './main-store'

function platformIcon(peer: PeerEntry): IconName {
  if (peer.savedPassword) return 'server'
  return peer.platform === 'darwin' ? 'laptop' : 'monitor'
}

export interface RecentsProps {
  onConnect(id: string, viewOnly: boolean): void
}

/** Recents and favourites: rows with presence words, search, alias rename, remove, row menu. */
export function Recents({ onConnect }: RecentsProps) {
  const t = useT()
  const lang = useLang()
  const bridge = useBridge()
  const toast = useToast()
  const store = useMainStore()
  const peers = usePeers()
  const device = useDeviceStatus()
  const { firstRun } = useMainData()
  const selfOnline = device.server.state === 'online'
  const now = useNow(60_000)

  const [tab, setTab] = useState<RecentsTab>('recent')
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<PeerEntry | null>(null)
  const [forgetting, setForgetting] = useState<PeerEntry | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const menuAnchor = useRef<HTMLElement | null>(null)

  const rows = useMemo(() => listPeers(peers, tab, query), [peers, tab, query])
  const total = useMemo(() => listPeers(peers, tab, '').length, [peers, tab])
  const active = rows.find((peer) => peer.id === activeId) ?? rows[0] ?? null
  const menuPeer = rows.find((peer) => peer.id === menuFor) ?? null

  // Ctrl/Cmd+F focuses the search box
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f' && !isModalOpen()) {
        event.preventDefault()
        search.current?.focus()
        search.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const remove = (peer: PeerEntry): void => {
    void bridge.invoke('peers:remove', { id: peer.id }).then(() => toast(t('recents.removedToast', { name: peerTitle(peer, formatDeviceId) }), { icon: 'check' }))
  }

  const focusRow = (id: string): void => {
    setActiveId(id)
    requestAnimationFrame(() => list.current?.querySelector<HTMLElement>(`[data-row-id="${id}"]`)?.focus())
  }

  const onRowKeyDown = (event: KeyboardEvent<HTMLLIElement>, peer: PeerEntry): void => {
    const index = rows.findIndex((entry) => entry.id === peer.id)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)]
      if (next) {
        event.preventDefault()
        focusRow(next.id)
      }
    } else if (event.key === 'Home' || event.key === 'End') {
      const next = event.key === 'Home' ? rows[0] : rows[rows.length - 1]
      if (next) {
        event.preventDefault()
        focusRow(next.id)
      }
    } else if (event.key === 'Enter' && event.target === event.currentTarget) {
      event.preventDefault()
      if (selfOnline) onConnect(peer.id, false)
    } else if (event.key === 'F2') {
      event.preventDefault()
      setRenaming(peer)
    } else if (event.key === 'Delete') {
      event.preventDefault()
      const neighbour = rows[index + 1] ?? rows[index - 1]
      remove(peer)
      if (neighbour) focusRow(neighbour.id)
    }
  }

  const menuItems: MenuEntry[] = menuPeer
    ? [
        { id: 'view', label: t('recents.menu.viewOnly'), icon: 'eye', disabled: !selfOnline, onSelect: () => onConnect(menuPeer.id, true) },
        { id: 'rename', label: t('recents.menu.rename'), icon: 'user', onSelect: () => setRenaming(menuPeer) },
        {
          id: 'copy',
          label: t('recents.menu.copyId'),
          icon: 'copy',
          onSelect: () => void bridge.invoke('system:copyText', { text: formatDeviceId(menuPeer.id) }).then(() => toast(t('home.thisDevice.copiedToast'), { icon: 'check' }))
        },
        ...(menuPeer.pin ? [{ id: 'forget', label: t('recents.menu.forgetKey'), icon: 'key' as const, onSelect: () => setForgetting(menuPeer) }] : []),
        { kind: 'separator', id: 'sep' },
        { id: 'remove', label: t('recents.menu.remove'), icon: 'trash', danger: true, onSelect: () => remove(menuPeer) }
      ]
    : []

  const showWelcome = firstRun && tab === 'recent' && total === 0

  return (
    <Card as="section" className="recents" aria-label={t('recents.regionLabel')}>
      <div className="recents__head">
        <Segmented
          kind="tab"
          label={t('recents.regionLabel')}
          value={tab}
          onChange={(next) => {
            setTab(next)
            setMenuFor(null)
          }}
          options={[
            { value: 'recent', label: t('recents.tab.recent') },
            { value: 'favorites', label: t('recents.tab.favorites'), icon: 'star' }
          ]}
        />
        {total > 0 ? (
          <div className="input-group">
            <Icon name="search" />
            <input
              ref={search}
              className="input input--sm"
              data-testid="recents-search"
              placeholder={t('recents.search')}
              aria-label={t('recents.search')}
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query !== '') {
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                } else if (event.key === 'ArrowDown' && rows[0]) {
                  event.preventDefault()
                  focusRow(rows[0].id)
                }
              }}
            />
          </div>
        ) : null}
      </div>

      {showWelcome ? (
        <div className="welcome" data-testid="first-run">
          <h3 className="t-title">{t('firstRun.title')}</h3>
          <ul className="welcome__list">
            <li>
              <Avatar icon="copy" tone="brand" />
              <div>
                <div className="t-strong">{t('firstRun.share.title')}</div>
                <p>{t('firstRun.share.body')}</p>
              </div>
            </li>
            <li>
              <Avatar icon="pointer" tone="brand" />
              <div>
                <div className="t-strong">{t('firstRun.connect.title')}</div>
                <p>{t('firstRun.connect.body')}</p>
              </div>
            </li>
            <li>
              <Avatar icon="eye" tone="brand" />
              <div>
                <div className="t-strong">{t('firstRun.visible.title')}</div>
                <p>{t('firstRun.visible.body')}</p>
              </div>
            </li>
          </ul>
          <Button size="sm" onClick={store.dismissFirstRun}>
            {t('firstRun.start')}
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <div className="empty" data-testid="recents-empty">
          <Avatar size="lg" tone="brand" icon={total > 0 ? 'search' : tab === 'favorites' ? 'star' : 'clock'} />
          {total > 0 ? (
            <p>{t('recents.noResults', { query: query.trim() })}</p>
          ) : (
            <>
              <h3 className="t-body t-strong">{t(tab === 'favorites' ? 'recents.favoritesEmpty.title' : 'recents.empty.title')}</h3>
              <p>{t(tab === 'favorites' ? 'recents.favoritesEmpty.body' : 'recents.empty.body')}</p>
            </>
          )}
        </div>
      ) : (
        <ul className="recents__list scroll-y" ref={list} data-testid="recents-list">
          {rows.map((peer) => {
            const presence = presenceOf(peer, selfOnline)
            const title = peerTitle(peer, formatDeviceId)
            const isActive = active?.id === peer.id
            const tabStop = isActive ? 0 : -1
            return (
              <li key={peer.id} className="row" data-row-id={peer.id} data-testid="recent-row" tabIndex={tabStop} onFocus={() => setActiveId(peer.id)} onKeyDown={(event) => onRowKeyDown(event, peer)}>
                <Avatar icon={platformIcon(peer)} dot={presence === 'online' ? 'online' : 'offline'} />
                <div className="truncate">
                  <div className="row__name">
                    <span className={cx('truncate', !peer.alias && 'id')}>{title}</span>
                    {peer.savedPassword ? (
                      <Badge tone="brand" icon="key">
                        {t('recents.badge.unattended')}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="row__meta">
                    {peer.alias ? <span className="id">{formatDeviceId(peer.id)}</span> : <span className="truncate">{peer.name ? t('common.quoted', { name: peer.name }) : t('recents.noAlias')}</span>}
                    <span className="sep">·</span>
                    <span className={cx('row__presence', presence === 'online' && 't-success')}>{t(presence === 'online' ? 'status.online' : presence === 'offline' ? 'status.offline' : 'status.unknown')}</span>
                  </div>
                </div>
                <span className="row__when">{peer.lastConnectedAt !== null ? formatWhen(peer.lastConnectedAt, now, lang, t) : t('time.never')}</span>
                <div className="row__actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="row__connect"
                    tabIndex={tabStop}
                    aria-label={t('recents.connectTo', { name: title })}
                    aria-disabled={!selfOnline || undefined}
                    onClick={() => {
                      if (selfOnline) onConnect(peer.id, false)
                    }}
                  >
                    {t('common.connect')}
                  </Button>
                  <IconButton
                    className="star"
                    muted={false}
                    tabIndex={tabStop}
                    icon={peer.favorite ? 'star-filled' : 'star'}
                    pressed={peer.favorite}
                    label={t(peer.favorite ? 'recents.unfavorite' : 'recents.favorite')}
                    onClick={() => void bridge.invoke('peers:update', { id: peer.id, favorite: !peer.favorite })}
                  />
                  <IconButton
                    icon="more"
                    tabIndex={tabStop}
                    label={t('common.more')}
                    aria-haspopup="menu"
                    aria-expanded={menuFor === peer.id}
                    onClick={(event) => {
                      menuAnchor.current = event.currentTarget
                      setMenuFor(menuFor === peer.id ? null : peer.id)
                    }}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <Menu open={menuPeer !== null} anchor={menuAnchor} onClose={() => setMenuFor(null)} items={menuItems} label={t('common.more')} />
      <RenameDialog peer={renaming} onClose={() => setRenaming(null)} />
      <ForgetKeyDialog peer={forgetting} onClose={() => setForgetting(null)} />
    </Card>
  )
}

function RenameDialog({ peer, onClose }: { peer: PeerEntry | null; onClose(): void }) {
  const t = useT()
  const bridge = useBridge()
  const [alias, setAlias] = useState('')
  useEffect(() => {
    if (peer) setAlias(peer.alias ?? '')
  }, [peer])
  const save = (): void => {
    if (!peer) return
    const value = alias.trim()
    void bridge.invoke('peers:update', { id: peer.id, alias: value === '' ? null : value }).then(onClose)
  }
  return (
    <Dialog
      open={peer !== null}
      onClose={onClose}
      onSubmit={save}
      title={t('recents.rename.title')}
      description={peer ? <span className="id">{formatDeviceId(peer.id)}</span> : null}
      width={380}
      actions={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" data-testid="rename-save">
            {t('common.save')}
          </Button>
        </>
      }
    >
      <TextField data-autofocus data-testid="rename-input" aria-label={t('recents.rename.title')} placeholder={t('recents.rename.placeholder')} maxLength={ALIAS_MAX} value={alias} onChange={(event) => setAlias(event.target.value)} onFocus={(event) => event.target.select()} />
    </Dialog>
  )
}

/** Confirmation before dropping a pinned identity key (also used by Settings > Seguridad). */
export function ForgetKeyDialog({ peer, onClose }: { peer: PeerEntry | null; onClose(): void }) {
  const t = useT()
  const bridge = useBridge()
  return (
    <Dialog
      open={peer !== null}
      role="alertdialog"
      onClose={onClose}
      title={peer ? t('recents.forgetKey.title', { name: peerTitle(peer, formatDeviceId) }) : ''}
      description={t('recents.forgetKey.body')}
      width={400}
      actions={
        <>
          <Button data-autofocus onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="danger"
            data-testid="forget-confirm"
            onClick={() => {
              if (peer) void bridge.invoke('peers:forgetKey', { id: peer.id }).then(onClose)
            }}
          >
            {t('recents.forgetKey.confirm')}
          </Button>
        </>
      }
    />
  )
}
