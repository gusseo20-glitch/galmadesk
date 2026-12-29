import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { FS_LIST_MAX_ENTRIES } from '@shared/constants'
import type { FsEntry } from '@shared/protocol'
import { Icon } from '../../shared/icons'
import type { RemoteDirResult, TransferView } from '../../rtc/types'
import { estimateRemaining, formatBytes, formatEta, joinRemotePath, percent } from '../format'
import { useI18n, type Translate } from '../i18n'
import { transferErrorKey } from '../model'
import type { Lang } from '@shared/i18n'

export interface FilesPanelProps {
  name: string
  transfers: readonly TransferView[]
  downloadsDir: string
  /** The host allows file transfer and the connection is open. */
  allowed: boolean
  onClose: () => void
  /** Native file picker. */
  onPick: () => void
  /** Files dropped on the panel. */
  onDropFiles: (files: FileList) => void
  onCancel: (key: string) => void
  onRetry: (key: string) => void
  onShowInFolder: (id: number) => void
  listRemoteDir: (path: string | null) => Promise<RemoteDirResult>
  onDownload: (path: string, name: string) => void
  initialTab?: 'transfers' | 'remote'
}

type Rate = { at: number; bytes: number }

/** Remembers the previous progress sample of each active transfer to estimate the time left. */
function useRates(transfers: readonly TransferView[]): Map<string, number | null> {
  const samples = useRef(new Map<string, { previous: Rate | undefined; last: Rate }>())
  const out = new Map<string, number | null>()
  const now = Date.now()
  for (const transfer of transfers) {
    if (transfer.status !== 'active') {
      samples.current.delete(transfer.key)
      continue
    }
    let sample = samples.current.get(transfer.key)
    if (!sample) {
      sample = { previous: undefined, last: { at: now, bytes: transfer.transferred } }
      samples.current.set(transfer.key, sample)
    } else if (transfer.transferred !== sample.last.bytes && now - sample.last.at >= 200) {
      // keep a window of a few seconds so the estimate does not jump
      if (!sample.previous || now - sample.previous.at > 4000) sample.previous = sample.last
      sample.last = { at: now, bytes: transfer.transferred }
    }
    out.set(transfer.key, estimateRemaining(sample.previous, sample.last, transfer.size))
  }
  return out
}

function metaText(transfer: TransferView, eta: number | null | undefined, name: string, t: Translate, lang: Lang): { text: string; tone: 'success' | 'danger' | null } {
  const upload = transfer.direction === 'upload'
  switch (transfer.status) {
    case 'queued':
      return { text: upload ? t('viewer.files.queued') : transfer.size > 0 ? t('viewer.files.queued') : t('viewer.files.waiting'), tone: null }
    case 'offered':
      return { text: t('viewer.files.waiting'), tone: null }
    case 'active': {
      const pct = percent(transfer.transferred, transfer.size)
      if (eta === null || eta === undefined) return { text: t(upload ? 'viewer.files.sendingPlain' : 'viewer.files.receivingPlain', { percent: pct }), tone: null }
      return { text: t(upload ? 'viewer.files.sending' : 'viewer.files.receiving', { percent: pct, time: formatEta(eta) }), tone: null }
    }
    case 'verifying':
      return { text: t('viewer.files.verifying'), tone: null }
    case 'done':
      return { text: t(upload ? 'viewer.files.sent' : 'viewer.files.received', { size: formatBytes(transfer.size, lang) }), tone: 'success' }
    case 'cancelled':
      return { text: t('viewer.files.cancelled'), tone: null }
    case 'failed':
      return { text: t(transferErrorKey(transfer.error, transfer.direction), { name }), tone: 'danger' }
  }
}

function TransferRow({ transfer, eta, name, props }: { transfer: TransferView; eta: number | null | undefined; name: string; props: FilesPanelProps }) {
  const { t, lang } = useI18n()
  const upload = transfer.direction === 'upload'
  const meta = metaText(transfer, eta, name, t, lang)
  const running = transfer.status === 'queued' || transfer.status === 'offered' || transfer.status === 'active' || transfer.status === 'verifying'
  const failed = transfer.status === 'failed'
  const pct = percent(transfer.transferred, transfer.size)
  return (
    <div className="xfer" data-testid="viewer-transfer" data-status={transfer.status} data-direction={transfer.direction}>
      <span className={`avatar${failed ? ' avatar--danger' : running && upload ? ' avatar--brand' : ''}`}>
        <Icon name={failed ? 'alert' : upload ? 'upload' : 'download'} />
      </span>
      <div className="xfer__text">
        <div className="xfer__name truncate" title={transfer.savedName ?? transfer.name}>
          {transfer.savedName ?? transfer.name}
        </div>
        <div className={`xfer__meta num${meta.tone === 'success' ? ' t-success' : meta.tone === 'danger' ? ' t-danger' : ''}`}>{meta.text}</div>
      </div>
      {running ? (
        <button type="button" className="btn btn--ghost btn--icon btn--sm is-muted" aria-label={t(upload ? 'viewer.files.cancel' : 'viewer.files.cancelDownload')} title={t(upload ? 'viewer.files.cancel' : 'viewer.files.cancelDownload')} onClick={() => props.onCancel(transfer.key)}>
          <Icon name="x" />
        </button>
      ) : transfer.status === 'done' && transfer.showInFolderId !== null ? (
        <button
          type="button"
          className="btn btn--ghost btn--icon btn--sm is-muted"
          aria-label={t('viewer.files.reveal')}
          title={t('viewer.files.reveal')}
          onClick={() => {
            if (transfer.showInFolderId !== null) props.onShowInFolder(transfer.showInFolderId)
          }}
        >
          <Icon name="folder" />
        </button>
      ) : (failed || transfer.status === 'cancelled') && props.allowed ? (
        <button type="button" className="btn btn--ghost btn--icon btn--sm is-muted" aria-label={t('common.retry')} title={t('common.retry')} onClick={() => props.onRetry(transfer.key)}>
          <Icon name="refresh" />
        </button>
      ) : (
        <span />
      )}
      {transfer.status === 'active' || transfer.status === 'verifying' ? (
        <div className="progress" role="progressbar" aria-valuenow={transfer.status === 'verifying' ? 100 : pct} aria-valuemin={0} aria-valuemax={100} aria-label={transfer.name}>
          <div className="progress__bar" style={{ width: `${transfer.status === 'verifying' ? 100 : pct}%` }} />
        </div>
      ) : null}
    </div>
  )
}

type Listing = { status: 'loading'; path: string | null } | { status: 'ready'; path: string; parent: string | null; entries: FsEntry[]; truncated: boolean } | { status: 'error'; path: string | null; denied: boolean }

function RemoteBrowser({ name, props }: { name: string; props: FilesPanelProps }) {
  const { t, lang } = useI18n()
  const [listing, setListing] = useState<Listing>({ status: 'loading', path: null })
  const request = useRef(0)
  const { listRemoteDir } = props

  const open = useCallback(
    (path: string | null): void => {
      const id = ++request.current
      setListing({ status: 'loading', path })
      void listRemoteDir(path).then(
        (result) => {
          if (id !== request.current) return
          if (result.ok) {
            // S4: never show (or keep) more than the protocol's cap, whatever the connection merged
            const capped = result.entries.length > FS_LIST_MAX_ENTRIES
            setListing({ status: 'ready', path: result.path, parent: result.parent, entries: capped ? result.entries.slice(0, FS_LIST_MAX_ENTRIES) : result.entries, truncated: result.truncated || capped })
          }
          else setListing({ status: 'error', path, denied: result.error === 'access-denied' || result.error === 'not-permitted' })
        },
        () => {
          if (id === request.current) setListing({ status: 'error', path, denied: false })
        }
      )
    },
    [listRemoteDir]
  )
  useEffect(() => {
    open(null)
  }, [open])

  const parent = listing.status === 'ready' ? listing.parent : null
  const entries = listing.status === 'ready' ? [...listing.entries].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, lang, { numeric: true }) : a.kind === 'dir' ? -1 : 1)) : []
  return (
    <>
      <div className="fsnav">
        <button
          type="button"
          className={`btn btn--ghost btn--icon btn--sm is-muted${parent === null ? ' is-disabled' : ''}`}
          aria-label={t('viewer.files.remote.up')}
          title={t('viewer.files.remote.up')}
          aria-disabled={parent === null ? true : undefined}
          onClick={() => {
            if (parent !== null) open(parent)
          }}
        >
          <Icon name="arrow-left" />
        </button>
        <span className="fsnav__path truncate" title={listing.path ?? undefined}>
          <bdi>{listing.path ?? t('viewer.files.remote.hint', { name })}</bdi>
        </span>
        <button type="button" className="btn btn--ghost btn--icon btn--sm is-muted" aria-label={t('common.retry')} title={t('common.retry')} onClick={() => open(listing.path)}>
          <Icon name="refresh" />
        </button>
      </div>
      {listing.status === 'loading' ? (
        <p className="side__empty" role="status">
          {t('common.loading')}
        </p>
      ) : listing.status === 'error' ? (
        <p className="side__empty t-danger" role="alert">
          {t(listing.denied ? 'viewer.files.remote.errorDenied' : 'viewer.files.remote.error')}
        </p>
      ) : entries.length === 0 ? (
        <p className="side__empty">{t('viewer.files.remote.empty')}</p>
      ) : (
        <ul className="fslist">
          {entries.map((entry) => (
            <li key={`${entry.kind}:${entry.name}`}>
              <button
                type="button"
                className="fsrow"
                data-testid="viewer-remote-entry"
                data-kind={entry.kind}
                aria-label={t(entry.kind === 'dir' ? 'viewer.files.remote.open' : 'viewer.files.remote.download', { name: entry.name })}
                title={entry.kind === 'file' ? t('viewer.files.remote.download', { name: entry.name }) : undefined}
                onClick={() => {
                  const path = joinRemotePath(listing.path, entry.name)
                  if (entry.kind === 'dir') open(path)
                  else props.onDownload(path, entry.name)
                }}
              >
                <Icon name={entry.kind === 'dir' ? 'folder' : 'file'} />
                <span className="truncate">{entry.name}</span>
                {entry.kind === 'file' ? <small>{formatBytes(entry.size, lang)}</small> : <Icon name="chevron-right" />}
              </button>
            </li>
          ))}
        </ul>
      )}
      {listing.status === 'ready' && listing.truncated ? <p className="side__empty">{t('viewer.files.remote.truncated')}</p> : null}
    </>
  )
}

export function FilesPanel(props: FilesPanelProps) {
  const { t } = useI18n()
  const { name, transfers, allowed } = props
  const [tab, setTab] = useState<'transfers' | 'remote'>(props.initialTab ?? 'transfers')
  const [over, setOver] = useState(false)
  const rates = useRates(transfers)

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
    setOver(allowed)
  }
  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    setOver(false)
    if (allowed && event.dataTransfer.files.length > 0) props.onDropFiles(event.dataTransfer.files)
  }

  return (
    <aside className="side" aria-label={t('viewer.files.title')} data-panel="files" data-testid="viewer-files">
      <div className="side__head">
        <Icon name="folder" size={18} />
        <h2>{t('viewer.files.title')}</h2>
        <button type="button" className="btn btn--ghost btn--icon btn--sm is-muted" aria-label={t('viewer.files.close')} onClick={props.onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="side__tabs">
        <div className="segmented" role="tablist">
          <button type="button" className="segmented__item" role="tab" data-testid="viewer-files-tab-transfers" aria-selected={tab === 'transfers'} onClick={() => setTab('transfers')}>
            {t('viewer.files.tab.transfers')}
          </button>
          <button type="button" className="segmented__item" role="tab" data-testid="viewer-files-tab-remote" aria-selected={tab === 'remote'} onClick={() => setTab('remote')}>
            {t('viewer.files.tab.remote')}
          </button>
        </div>
      </div>
      {tab === 'transfers' ? (
        <div className="side__body" role="tabpanel" onDragOver={onDragOver} onDragLeave={() => setOver(false)} onDrop={onDrop}>
          <div className="drop" data-over={over} aria-disabled={allowed ? undefined : true}>
            <Icon name="upload" size={24} />
            <span>{allowed ? (over ? t('viewer.files.dropNow') : t('viewer.files.drop', { name })) : t('viewer.files.error.notAllowed', { name })}</span>
            <button type="button" data-testid="viewer-files-pick" className={`btn btn--secondary btn--sm${allowed ? '' : ' is-disabled'}`} aria-disabled={allowed ? undefined : true} onClick={allowed ? props.onPick : undefined}>
              {t('viewer.files.choose')}
            </button>
          </div>
          {transfers.length === 0 ? (
            <p className="side__empty">{t('viewer.files.empty')}</p>
          ) : (
            <div>
              {[...transfers].reverse().map((transfer) => (
                <TransferRow key={transfer.key} transfer={transfer} eta={rates.get(transfer.key)} name={name} props={props} />
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="side__body" role="tabpanel">
          {allowed ? <RemoteBrowser name={name} props={props} /> : <p className="side__empty">{t('viewer.files.error.notAllowed', { name })}</p>}
        </div>
      )}
      <div className="side__foot">
        <p>{t('viewer.files.savedTo', { folder: props.downloadsDir })}</p>
      </div>
    </aside>
  )
}
