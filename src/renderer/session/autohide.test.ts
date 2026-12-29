import { describe, expect, it } from 'vitest'
import { AutoHide } from './autohide'

function mk() {
  const changes: boolean[] = []
  let timer: { fn: () => void; ms: number } | null = null
  const hide = new AutoHide({
    onChange: (visible) => changes.push(visible),
    setTimer: (fn, ms) => (timer = { fn, ms }),
    clearTimer: () => (timer = null)
  })
  return {
    hide,
    changes,
    armed: () => timer !== null,
    delay: () => timer?.ms,
    elapse: () => {
      const t = timer
      timer = null
      t?.fn()
    }
  }
}

describe('AutoHide', () => {
  it('poke shows and hides after 2.5 s', () => {
    const { hide, changes, elapse, delay } = mk()
    hide.poke()
    expect(delay()).toBe(2500)
    expect(hide.visible).toBe(true)
    elapse()
    expect(changes).toEqual([true, false])
  })
  it('a hold keeps it visible; the countdown starts when the last hold goes', () => {
    const { hide, changes, armed, elapse } = mk()
    hide.hold('pointer')
    hide.hold('menu')
    expect(armed()).toBe(false)
    hide.release('pointer')
    expect(armed()).toBe(false)
    hide.release('menu')
    expect(armed()).toBe(true)
    elapse()
    expect(changes).toEqual([true, false])
  })
  it('hide() is immediate but respects holds; unknown releases do nothing', () => {
    const { hide, armed } = mk()
    hide.hold('pin')
    hide.hide()
    expect(hide.visible).toBe(true)
    hide.release('other')
    expect(armed()).toBe(false)
    hide.release('pin')
    hide.hide()
    expect(hide.visible).toBe(false)
    expect(armed()).toBe(false)
  })
  it('poke restarts the countdown', () => {
    const { hide, changes, elapse } = mk()
    hide.poke()
    hide.poke()
    elapse()
    expect(changes).toEqual([true, false])
  })
})
