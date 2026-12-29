import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ICON_NAMES, ICON_SPRITE, ICON_SPRITE_ID, WORDMARK_SYMBOL_ID } from '../src/renderer/shared/icons/sprite.generated'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('icon sprite (generated module)', () => {
  it('is in sync with icons.svg (run `npm run icons` after editing the icon set)', () => {
    const out = execFileSync(process.execPath, ['scripts/build-icon-sprite.mjs', '--check'], { cwd: root, encoding: 'utf8' })
    expect(out).toContain('up to date')
  })

  it('has the 53 icons of the design set, each with a symbol, plus the wordmark', () => {
    expect(ICON_NAMES).toHaveLength(53)
    expect(new Set(ICON_NAMES).size).toBe(53)
    const source = readFileSync(`${root}src/renderer/shared/icons/icons.svg`, 'utf8')
    for (const name of ICON_NAMES) {
      expect(source, name).toContain(`<symbol id="i-${name}"`)
      expect(ICON_SPRITE, name).toContain(`<symbol id="i-${name}"`)
    }
    expect(ICON_SPRITE).toContain(`id="${ICON_SPRITE_ID}"`)
    expect(ICON_SPRITE).toContain(`<symbol id="${WORDMARK_SYMBOL_ID}"`)
  })

  it('contains no active content (it is injected as markup)', () => {
    expect(ICON_SPRITE).not.toMatch(/<script|\son[a-z]+=|javascript:|<foreignObject|<image|href=/i)
  })
})
