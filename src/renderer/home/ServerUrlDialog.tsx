import { useEffect, useState } from 'react'
import type { ServerTestError } from '@shared/ipc'
import type { MessageKey } from '@shared/i18n'
import { normalizeServerUrl, serverNameFromUrl } from '@shared/protocol'
import { useBridge } from '../shared/bridge/context'
import { Banner, Button, Dialog, TextField } from '../shared/components'
import { useT, type Translate } from '../shared/i18n/I18nProvider'
import { useUpdateConfig } from './context'

export type ServerTestView = { state: 'idle' } | { state: 'testing' } | { state: 'ok'; latencyMs: number } | { state: 'error'; message: string }

const TEST_ERROR_KEY: Record<Exclude<ServerTestError, 'unreachable'>, MessageKey> = {
  'invalid-url': 'errors.serverUrlInvalid',
  timeout: 'errors.server.timeout',
  'not-galmadesk': 'errors.server.notGalmadesk',
  version: 'errors.server.version'
}

/** Sentence for a failed `server:test`. */
export function serverTestMessage(error: ServerTestError, url: string, t: Translate): string {
  if (error === 'unreachable') return t('settings.network.server.testFail', { host: serverNameFromUrl(normalizeServerUrl(url) ?? '') ?? url.trim() })
  return t(TEST_ERROR_KEY[error])
}

/** First-run choice "escribir la URL de mi servidor": type, optionally test, save. */
export function ServerUrlDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const t = useT()
  const bridge = useBridge()
  const updateConfig = useUpdateConfig()
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [test, setTest] = useState<ServerTestView>({ state: 'idle' })
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (open) {
      setUrl('')
      setError(null)
      setTest({ state: 'idle' })
    }
  }, [open])

  const runTest = (): void => {
    if (normalizeServerUrl(url) === null) {
      setError(t('errors.serverUrlInvalid'))
      return
    }
    setTest({ state: 'testing' })
    bridge.invoke('server:test', { url }).then(
      (result) => setTest(result.ok ? { state: 'ok', latencyMs: result.latencyMs } : { state: 'error', message: serverTestMessage(result.error, url, t) }),
      () => setTest({ state: 'error', message: t('errors.unknown') })
    )
  }

  const save = (): void => {
    if (normalizeServerUrl(url) === null) {
      setError(t('errors.serverUrlInvalid'))
      return
    }
    setSaving(true)
    void updateConfig({ network: { serverUrl: url } })
      .then((ok) => {
        if (ok) onClose()
      })
      .finally(() => setSaving(false))
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      onSubmit={save}
      title={t('home.setup.dialog.title')}
      description={t('home.setup.dialog.body')}
      actions={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={saving} data-testid="server-url-save">
            {t('home.setup.dialog.save')}
          </Button>
        </>
      }
    >
      <TextField
        label={t('settings.network.server.url')}
        mono
        data-autofocus
        data-testid="server-url-input"
        placeholder={t('settings.network.server.placeholder')}
        value={url}
        error={error}
        onChange={(event) => {
          setUrl(event.target.value)
          setError(null)
          setTest({ state: 'idle' })
        }}
      />
      <div className="dialog__row">
        <Button size="sm" busy={test.state === 'testing'} onClick={runTest}>
          {t('settings.network.server.test')}
        </Button>
        {test.state === 'ok' ? (
          <span className="t-small t-success inline-status" role="status">
            {t('settings.network.server.testOk')} {t('settings.network.server.connected', { ms: Math.round(test.latencyMs) })}
          </span>
        ) : null}
      </div>
      {test.state === 'error' ? (
        <Banner tone="danger" icon="alert" role="alert">
          {test.message}
        </Banner>
      ) : null}
    </Dialog>
  )
}
