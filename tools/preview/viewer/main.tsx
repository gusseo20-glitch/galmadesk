// Preview of the viewer window: the real SessionApp on a fake bridge and a fake ViewerConnection.
//
//   ?state=<name>            one of STATE_NAMES in scenario.ts (default: connected)
//   &theme=light|dark  &lang=es|en  &platform=linux|win32|darwin
//   &popover=monitor|quality|fit|keys|info   &panel=chat|files   &filesTab=remote
//   &variant=hidden (toolbar auto-hidden)   &pinned=1   &stats=1
//   &fit=window|original|fill   &kbd=auto|physical|text   &layout=same|diff|unknown
//   &peer=known|unknown   &perms=control,clipboard,files (what the host grants; default all)
//   &hostInput=0 (host cannot inject)   &viewOnly=1   &displays=1..3
//   &e2e=1 (what the window does under GALMADESK_E2E)
//   &flow=1 (scripted transitions)   &log=1 (visible log of what the UI sends)
//
// `window.__preview` exposes { log, inputs(), bridge, connection, params } to scripts.
import { StrictMode, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ensureIconSprite } from '../../../src/renderer/shared/icons'
import type { ViewerConnectionOptions } from '../../../src/renderer/rtc/types'
import { SessionApp, type SessionUiPreset } from '../../../src/renderer/session/SessionApp'
import { createFakeBridge, type FakeBridge } from './fake-bridge'
import { createFakeConnection, type FakeConnection, type LogEntry } from './fake-connection'
import { STATE_NAMES, connectionWanted, stateOf, type PreviewParams, type StateName } from './scenario'

const query = new URLSearchParams(location.search)
const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
  const value = query.get(name)
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}
const perms = (query.get('perms') ?? 'control,clipboard,files').split(',')

const params: PreviewParams = {
  state: query.get('flow') === '1' ? 'connecting' : pick<StateName>('state', STATE_NAMES, 'connected'),
  theme: pick('theme', ['light', 'dark'] as const, 'light'),
  lang: pick('lang', ['es', 'en'] as const, 'es'),
  platform: pick('platform', ['linux', 'win32', 'darwin'] as const, 'linux'),
  peer: pick('peer', ['known', 'unknown'] as const, 'known'),
  layout: pick('layout', ['same', 'diff', 'unknown'] as const, 'same'),
  permissions: { control: perms.includes('control'), clipboard: perms.includes('clipboard'), files: perms.includes('files') },
  hostInput: query.get('hostInput') !== '0',
  viewOnly: query.get('viewOnly') === '1',
  displays: Math.max(1, Math.min(3, Number(query.get('displays') ?? '2') || 2)),
  prefs: {
    quality: 'auto',
    codec: 'auto',
    fps: 30,
    fit: pick('fit', ['window', 'original', 'fill'] as const, 'window'),
    keyboardMode: pick('kbd', ['auto', 'physical', 'text'] as const, 'auto'),
    startFullscreen: false
  },
  log: query.get('log') === '1',
  flow: query.get('flow') === '1',
  e2e: query.get('e2e') === '1'
}

const ui: SessionUiPreset = {}
const popover = query.get('popover')
if (popover === 'monitor' || popover === 'quality' || popover === 'fit' || popover === 'keys' || popover === 'info') ui.popover = popover
const panel = query.get('panel')
if (panel === 'chat' || panel === 'files') ui.panel = panel
if (query.get('filesTab') === 'remote') ui.filesTab = 'remote'
if (query.get('variant') === 'hidden') ui.toolbarHidden = true
if (query.get('pinned') === '1' || popover !== null || query.get('variant') === 'shown') ui.pinned = true
if (query.get('stats') === '1') ui.stats = true
if (params.state.startsWith('password')) ui.authView = 'password'

// ---- log ----
const log: LogEntry[] = []
const logListeners = new Set<() => void>()
const addLog = (entry: LogEntry): void => {
  log.push(entry)
  for (const listener of logListeners) listener()
}

// ---- fakes ----
const initial = stateOf(params.state, params)
const bridge: FakeBridge = createFakeBridge(params, initial, addLog)
let connection: FakeConnection | null = null
const wanted = connectionWanted(params.state)

const createConnection = (options: ViewerConnectionOptions): FakeConnection => {
  const created = createFakeConnection(options, params, addLog)
  connection = created
  preview.connection = created
  return created
}
bridge.hooks.onAccepted = () => connection?.fake.open(true)
bridge.hooks.onEnded = (by) => connection?.fake.close('hangup', by)

const preview = {
  params,
  log,
  /** The InputMessages that travelled, in order. */
  inputs: () => log.filter((entry) => entry.kind === 'input').map((entry) => entry.data),
  bridge,
  connection: connection as FakeConnection | null
}
declare global {
  interface Window {
    __preview: typeof preview
  }
}
window.__preview = preview

// Static states that need a connection: main would have gone through `negotiating` first.
if (wanted !== null && !params.flow) {
  const target = initial
  const negotiating = stateOf('establishing', params)
  // getInit answers with `negotiating`; the final state follows as an event, like the real sequence
  bridge.setState(negotiating)
  const originalInvoke = bridge.invoke
  bridge.invoke = ((channel: Parameters<typeof originalInvoke>[0], ...args: unknown[]) => {
    const result = (originalInvoke as (c: typeof channel, ...a: unknown[]) => Promise<unknown>)(channel, ...args)
    if (channel === 'viewer:getInit') {
      void result.then(() =>
        setTimeout(() => {
          if (wanted === 'negotiating') return
          connection?.fake.open(wanted !== 'open-no-video')
          if (wanted === 'reconnecting') connection?.fake.setStatus('reconnecting')
          if (wanted === 'closed') connection?.fake.close('hangup', 'local')
          bridge.setState(target)
        }, 0)
      )
    }
    return result
  }) as typeof originalInvoke
}

function LogOverlay() {
  const size = useSyncExternalStore(
    (listener) => {
      logListeners.add(listener)
      return () => logListeners.delete(listener)
    },
    () => log.length
  )
  const lines = log.slice(-14)
  return (
    <pre
      data-preview-log
      style={{ position: 'fixed', right: 8, bottom: 8, zIndex: 100, margin: 0, padding: '8px 10px', width: 420, maxHeight: 260, overflow: 'hidden', borderRadius: 8, background: 'rgba(10,12,12,0.86)', color: '#d8f3ee', font: '11px/15px ui-monospace, monospace', pointerEvents: 'none', whiteSpace: 'pre-wrap' }}
    >
      {`${size} entradas\n`}
      {lines.map((entry) => `${entry.kind.padEnd(7)} ${entry.name} ${entry.data === undefined ? '' : JSON.stringify(entry.data)}`).join('\n')}
    </pre>
  )
}

ensureIconSprite()
const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
createRoot(root).render(
  <StrictMode>
    <SessionApp bridge={bridge} createConnection={createConnection} initialUi={ui} />
    {params.log ? <LogOverlay /> : null}
  </StrictMode>
)
