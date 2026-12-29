import { useEffect, useRef, useState } from 'react'
import { ALIAS_MAX, LIST_MAX_IDS, REQUEST_TIMEOUT_CHOICES_SEC } from '@shared/constants'
import type { RequestTimeoutSec } from '@shared/config'
import type { PeerEntry } from '@shared/ipc'
import { PERMISSION_NAMES, formatDeviceId, type PermissionName, type Permissions } from '@shared/protocol'
import { useBridge } from '../../shared/bridge/context'
import { Button, Dialog, Icon, Select, Switch, TextField, type IconName } from '../../shared/components'
import { useLang, useT } from '../../shared/i18n/I18nProvider'
import { checkRemoteId, formatIdInput } from '../../shared/lib/device-id'
import { formatDate } from '../../shared/lib/time'
import { peerTitle, useConfig, useMainStore, usePeers, useUpdateConfig } from '../context'
import { ForgetKeyDialog } from '../Recents'
import { Group, SectionHead, Setting } from './parts'
import { PasswordDialog } from './PasswordDialog'

export const PERMISSION_ICONS: Record<PermissionName, IconName> = { control: 'pointer', clipboard: 'clipboard', files: 'folder' }

type ListName = 'allowlist' | 'blocklist'

/** Settings > Seguridad. */
export function Security() {
  const t = useT()
  const lang = useLang()
  const bridge = useBridge()
  const store = useMainStore()
  const { security } = useConfig()
  const peers = usePeers()
  const update = useUpdateConfig()

  const [passwordDialog, setPasswordDialog] = useState<{ enableAfter: boolean } | null>(null)
  const [removing, setRemoving] = useState(false)
  const [adding, setAdding] = useState<ListName | null>(null)
  const [known, setKnown] = useState(false)
  const [forgetting, setForgetting] = useState<PeerEntry | null>(null)

  // Home's "Configurar contraseña" lands here and opens the dialog once
  useEffect(() => {
    if (store.intents.getState().passwordDialog) {
      store.intents.setState({ passwordDialog: false })
      setPasswordDialog({ enableAfter: true })
    }
  }, [store])

  const hasPassword = security.unattended !== null
  const pinned = peers.filter((peer) => peer.pin !== null)
  const aliasOf = (id: string): string | null => peers.find((peer) => peer.id === id)?.alias ?? null

  const permissionRows = (key: 'defaultPermissions' | 'unattendedPermissions', value: Permissions) => (
    <>
      <Setting compact icon="eye" label={t('permissions.view')}>
        <Switch label={t('permissions.view')} checked disabled title={t('settings.security.viewAlways')} />
      </Setting>
      {PERMISSION_NAMES.map((name) => (
        <Setting key={name} compact icon={PERMISSION_ICONS[name]} label={t(`permissions.${name}`)}>
          <Switch label={t(`permissions.${name}`)} checked={value[name]} onChange={(checked) => void update({ security: { [key]: { [name]: checked } } })} />
        </Setting>
      ))}
    </>
  )

  const idList = (list: ListName) => (
    <div className="chips" data-testid={list}>
      {security[list].map((id) => {
        const alias = aliasOf(id)
        return (
          <span className="chip" key={id}>
            <span className="id">{formatDeviceId(id)}</span>
            {alias ? <span className="t-subtle truncate">{alias}</span> : null}
            <button type="button" className="chip__x" aria-label={t('settings.security.lists.removeId', { id: formatDeviceId(id) })} onClick={() => void update({ security: { [list]: security[list].filter((entry) => entry !== id) } })}>
              <Icon name="x" />
            </button>
          </span>
        )
      })}
      {security[list].length < LIST_MAX_IDS ? (
        <button type="button" className="chip chip--add" data-testid={`${list}-add`} onClick={() => setAdding(list)}>
          <Icon name="plus" size={14} />
          {t('settings.security.lists.add')}
        </button>
      ) : null}
    </div>
  )

  return (
    <section className="section" aria-labelledby="t-security">
      <SectionHead id="t-security" title={t('settings.nav.security')} subtitle={t('settings.security.subtitle')} />

      <Group title={t('settings.security.interactive.title')}>
        <Setting label={t('settings.security.interactive.allow.label')} hint={t('settings.security.interactive.allow.hint')}>
          <Switch label={t('settings.security.interactive.allow.label')} checked={security.allowInteractive} onChange={(allowInteractive) => void update({ security: { allowInteractive } })} />
        </Setting>
        <Setting label={t('settings.security.interactive.timeout.label')} hint={t('settings.security.interactive.timeout.hint')}>
          <Select<RequestTimeoutSec>
            label={t('settings.security.interactive.timeout.label')}
            value={security.requestTimeoutSec}
            onChange={(requestTimeoutSec) => void update({ security: { requestTimeoutSec } })}
            options={REQUEST_TIMEOUT_CHOICES_SEC.map((seconds) => ({ value: seconds, label: t('time.seconds', { count: seconds }) }))}
          />
        </Setting>
      </Group>

      <Group title={t('settings.security.unattended.title')}>
        <Setting label={t('settings.security.unattended.allow.label')} hint={t('settings.security.unattended.allow.hint')}>
          <Switch
            label={t('settings.security.unattended.allow.label')}
            checked={security.allowUnattended && hasPassword}
            onChange={(wanted) => {
              if (wanted && !hasPassword) setPasswordDialog({ enableAfter: true })
              else void update({ security: { allowUnattended: wanted } })
            }}
          />
        </Setting>
        <Setting
          sub
          compact
          icon="key"
          label={
            hasPassword ? (
              <span data-testid="password-state">
                {t('settings.security.unattended.passwordSet')} <span className="t-muted setting__aside">· {t('settings.security.unattended.changedOn', { date: formatDate(security.unattended?.changedAt ?? 0, lang) })}</span>
              </span>
            ) : (
              <span className="setting__aside t-muted" data-testid="password-state">
                {t('settings.security.unattended.noPassword')}
              </span>
            )
          }
        >
          <div className="setting__control">
            {hasPassword ? (
              <>
                <Button size="sm" data-testid="password-change" onClick={() => setPasswordDialog({ enableAfter: false })}>
                  {t('common.change')}
                </Button>
                <Button variant="ghost" size="sm" tone="danger" data-testid="password-remove" onClick={() => setRemoving(true)}>
                  {t('common.remove')}
                </Button>
              </>
            ) : (
              <Button size="sm" data-testid="password-set" onClick={() => setPasswordDialog({ enableAfter: true })}>
                {t('settings.security.unattended.set')}
              </Button>
            )}
          </div>
        </Setting>
      </Group>

      <Group title={t('settings.security.defaults.title')} aside={<span className="t-caption t-subtle">{t('settings.security.defaults.hint')}</span>}>
        {permissionRows('defaultPermissions', security.defaultPermissions)}
      </Group>

      <Group title={t('settings.security.unattendedPermissions.title')} aside={<span className="t-caption t-subtle">{t('settings.security.unattendedPermissions.hint')}</span>}>
        {permissionRows('unattendedPermissions', security.unattendedPermissions)}
      </Group>

      <Group title={t('settings.security.lists.title')}>
        <Setting stack label={t('settings.security.lists.allow.label')} hint={t('settings.security.lists.allow.hint')}>
          {idList('allowlist')}
        </Setting>
        <Setting stack label={t('settings.security.lists.block.label')} hint={t('settings.security.lists.block.hint')}>
          {idList('blocklist')}
        </Setting>
        <Setting label={t('settings.security.known.label')} hint={t('settings.security.known.hint')}>
          <Button size="sm" data-testid="known-manage" onClick={() => setKnown(true)}>
            {t('settings.security.known.manage', { count: pinned.length })}
          </Button>
        </Setting>
      </Group>

      <PasswordDialog
        open={passwordDialog !== null}
        onClose={() => setPasswordDialog(null)}
        onSaved={(config) => {
          const enable = passwordDialog?.enableAfter === true && !config.security.allowUnattended
          store.acceptConfig(config)
          setPasswordDialog(null)
          if (enable) void update({ security: { allowUnattended: true } })
        }}
      />

      <Dialog
        open={removing}
        role="alertdialog"
        onClose={() => setRemoving(false)}
        title={t('settings.security.unattended.removeConfirm.title')}
        description={t('settings.security.unattended.removeConfirm.body')}
        width={400}
        actions={
          <>
            <Button data-autofocus onClick={() => setRemoving(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              data-testid="password-remove-confirm"
              onClick={() =>
                void bridge.invoke('security:setUnattendedPassword', { password: null }).then((result) => {
                  if (result.ok) store.acceptConfig(result.config)
                  setRemoving(false)
                })
              }
            >
              {t('common.remove')}
            </Button>
          </>
        }
      />

      <AddIdDialog
        list={adding}
        existing={adding ? security[adding] : []}
        onClose={() => setAdding(null)}
        onAdd={(id, alias) => {
          if (!adding) return
          void update({ security: { [adding]: [...security[adding], id] } })
          if (alias !== '') void bridge.invoke('peers:update', { id, alias })
          setAdding(null)
        }}
      />

      <Dialog
        open={known && forgetting === null}
        onClose={() => setKnown(false)}
        title={t('settings.security.known.label')}
        description={t('settings.security.known.hint')}
        width={520}
        actions={
          <Button data-autofocus onClick={() => setKnown(false)}>
            {t('common.close')}
          </Button>
        }
      >
        {pinned.length === 0 ? (
          <p className="t-muted t-small">{t('settings.security.known.empty')}</p>
        ) : (
          <ul className="known scroll-y" data-testid="known-list">
            {pinned.map((peer) => (
              <li key={peer.id} className="known__row">
                <div className="truncate">
                  <div className="t-strong truncate">{peerTitle(peer, formatDeviceId)}</div>
                  <div className="known__meta">
                    {peer.alias ? <span className="id">{formatDeviceId(peer.id)}</span> : null}
                    <span className="fingerprint">{peer.pin?.fingerprint}</span>
                  </div>
                  <div className="known__meta">{t('settings.security.known.since', { date: formatDate(peer.pin?.since ?? 0, lang) })}</div>
                </div>
                <Button variant="ghost" size="sm" tone="danger" onClick={() => setForgetting(peer)}>
                  {t('settings.security.known.forget')}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Dialog>
      <ForgetKeyDialog peer={forgetting} onClose={() => setForgetting(null)} />
    </section>
  )
}

function AddIdDialog({ list, existing, onClose, onAdd }: { list: ListName | null; existing: ReadonlyArray<string>; onClose(): void; onAdd(id: string, alias: string): void }) {
  const t = useT()
  const [id, setId] = useState('')
  const [alias, setAlias] = useState('')
  const [error, setError] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const caret = useRef<number | null>(null)

  useEffect(() => {
    if (list) {
      setId('')
      setAlias('')
      setError(null)
    }
  }, [list])

  useEffect(() => {
    if (caret.current !== null && input.current) input.current.setSelectionRange(caret.current, caret.current)
    caret.current = null
  }, [id])

  const submit = (): void => {
    const check = checkRemoteId(id, null)
    if (!check.ok) {
      setError(t('errors.idIncomplete'))
      return
    }
    if (existing.includes(check.id)) {
      setError(t('settings.security.lists.errorDuplicate'))
      return
    }
    onAdd(check.id, alias.trim())
  }

  return (
    <Dialog
      open={list !== null}
      onClose={onClose}
      onSubmit={submit}
      title={t(list === 'blocklist' ? 'settings.security.lists.dialog.titleBlock' : 'settings.security.lists.dialog.titleAllow')}
      width={400}
      actions={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" data-testid="add-id-save">
            {t('common.add')}
          </Button>
        </>
      }
    >
      <div className="dialog__gap" />
      <TextField
        ref={input}
        label={t('settings.security.lists.dialog.id')}
        className="id"
        data-autofocus
        data-testid="add-id-input"
        inputMode="numeric"
        placeholder={t('home.connect.placeholder')}
        value={id}
        error={error}
        onChange={(event) => {
          const next = formatIdInput(event.target.value, event.target.selectionEnd ?? event.target.value.length)
          caret.current = next.caret
          setId(next.value)
          setError(null)
        }}
      />
      <TextField label={t('settings.security.lists.dialog.alias')} placeholder={t('recents.rename.placeholder')} maxLength={ALIAS_MAX} value={alias} onChange={(event) => setAlias(event.target.value)} />
    </Dialog>
  )
}
