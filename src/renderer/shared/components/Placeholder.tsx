import { useEffect, useState } from 'react'
import { Icon, Wordmark, type IconName } from '../icons'
import type { AppInfo } from '@shared/ipc'
import logoUrl from '../assets/logo.svg'

/** TEMPORARY scaffold screen: each window's real UI replaces its use of this component. */
export function Placeholder({ role, icon, note }: { role: string; icon: IconName; note: string }) {
  const [info, setInfo] = useState<AppInfo | null>(null)
  useEffect(() => {
    let alive = true
    void window.galma.invoke('app:getInfo').then((value) => {
      if (alive) setInfo(value)
    })
    return () => {
      alive = false
    }
  }, [])
  return (
    <div className="app" data-testid="placeholder" data-role={role}>
      <header className="appbar">
        <div className="appbar__brand">
          <img className="appbar__logo" src={logoUrl} alt="" />
          <Wordmark />
        </div>
        <div className="appbar__spacer" />
        <span className="badge badge--brand" data-testid="window-role">
          {role}
        </span>
      </header>
      <main style={{ flex: 1, display: 'grid', placeContent: 'center', justifyItems: 'center', gap: 'var(--gd-space-3)', padding: 'var(--gd-space-5)' }}>
        <Icon name={icon} size={32} className="t-brand" />
        <h1 className="t-page" data-testid="app-title">
          GalmaDesk
        </h1>
        <p className="t-small t-muted">{note}</p>
        <p className="t-caption t-subtle" data-testid="app-version">
          {info ? `v${info.version} · ${info.platform}` : '…'}
        </p>
      </main>
    </div>
  )
}
