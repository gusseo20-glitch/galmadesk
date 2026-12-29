import type { SVGAttributes } from 'react'
import { ICON_SPRITE, ICON_SPRITE_ID, WORDMARK_SYMBOL_ID, type IconName } from './sprite.generated'

/**
 * Inlines the icon sprite (53 symbols + the wordmark) at the top of <body>, once per document.
 * The markup is a build-time constant, so nothing is fetched at runtime and the page CSP
 * (`default-src 'none'; img-src 'self' ...`) is not involved.
 */
export function ensureIconSprite(doc: Document = document): void {
  if (doc.getElementById(ICON_SPRITE_ID)) return
  doc.body.insertAdjacentHTML('afterbegin', ICON_SPRITE)
}

if (typeof document !== 'undefined') {
  if (document.body) ensureIconSprite()
  else document.addEventListener('DOMContentLoaded', () => ensureIconSprite(), { once: true })
}

export type IconSize = 14 | 16 | 18 | 20 | 24 | 32

export interface IconProps extends Omit<SVGAttributes<SVGSVGElement>, 'name'> {
  name: IconName
  /** Pixel size; maps to the `.i--<size>` modifier of ui.css (16 is the default `.i`). */
  size?: IconSize
  /** Accessible name. Without it the icon is decorative (`aria-hidden`). */
  label?: string
}

/** `<Icon name="copy" />` renders `<svg class="i"><use href="#i-copy"/></svg>` exactly like the mockups. */
export function Icon({ name, size = 16, label, className, ...rest }: IconProps) {
  const classes = ['i', size !== 16 ? `i--${size}` : '', className ?? ''].filter(Boolean).join(' ')
  const a11y = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true }
  return (
    <svg className={classes} focusable="false" {...a11y} {...rest}>
      <use href={`#i-${name}`} />
    </svg>
  )
}

export interface WordmarkProps extends SVGAttributes<SVGSVGElement> {
  label?: string
}

/** The "GalmaDesk" wordmark; "Galma" takes `currentColor`, "Desk" the brand text colour. */
export function Wordmark({ label = 'GalmaDesk', className = 'appbar__wordmark', ...rest }: WordmarkProps) {
  return (
    <svg className={className} role="img" aria-label={label} focusable="false" {...rest}>
      <use href={`#${WORDMARK_SYMBOL_ID}`} />
    </svg>
  )
}
