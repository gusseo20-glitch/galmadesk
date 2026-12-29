import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/ui.css'
import './styles/kit.css'
import { ensureIconSprite } from './icons'

/** Common entry-point boilerplate of every window: global styles, icon sprite, React root. */
export function mount(node: ReactNode): void {
  ensureIconSprite()
  const container = document.getElementById('root')
  if (!container) throw new Error('missing #root')
  createRoot(container).render(<StrictMode>{node}</StrictMode>)
}
