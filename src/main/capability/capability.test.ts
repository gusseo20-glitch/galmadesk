import { describe, expect, it, vi } from 'vitest'
import { computeCapability, controlAvailable, isWaylandSession, macAccessibilityTrusted, macScreenCaptureStatus, osSettingsUrl, sameCapability } from './index'

const mac = (screen: string, trusted: boolean) => ({ getMediaAccessStatus: vi.fn(() => screen), isTrustedAccessibilityClient: vi.fn(() => trusted) })

describe('capability', () => {
  it('Linux on X11 with an injector can host and control', () => {
    const c = computeCapability({ platform: 'linux', sessionType: 'x11', injectorAvailable: true })
    expect(c).toEqual({ hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' })
    expect(controlAvailable(c)).toBe(true)
  })

  it('Linux on Wayland cannot host; input is unavailable even with a backend', () => {
    expect(isWaylandSession('linux', 'wayland')).toBe(true)
    expect(isWaylandSession('win32', 'wayland')).toBe(false)
    const c = computeCapability({ platform: 'linux', sessionType: 'wayland', injectorAvailable: true })
    expect(c).toEqual({ hosting: 'wayland-unsupported', screenCapture: 'granted', inputControl: 'unavailable' })
    expect(controlAvailable(c)).toBe(false)
  })

  it('no injector backend -> view only', () => {
    const c = computeCapability({ platform: 'win32', sessionType: 'other', injectorAvailable: false })
    expect(c.inputControl).toBe('unavailable')
    expect(controlAvailable(c)).toBe(false)
  })

  it('macOS: maps the permission states and never prompts', () => {
    const granted = mac('granted', true)
    expect(computeCapability({ platform: 'darwin', sessionType: 'other', injectorAvailable: true, mac: granted })).toEqual({ hosting: 'ok', screenCapture: 'granted', inputControl: 'granted' })
    expect(granted.isTrustedAccessibilityClient).toHaveBeenCalledWith(false)
    expect(computeCapability({ platform: 'darwin', sessionType: 'other', injectorAvailable: true, mac: mac('denied', false) })).toEqual({ hosting: 'ok', screenCapture: 'denied', inputControl: 'denied' })
    expect(macScreenCaptureStatus(mac('not-determined', false))).toBe('not-determined')
    expect(macScreenCaptureStatus(mac('restricted', false))).toBe('denied')
    expect(macScreenCaptureStatus(null)).toBe('not-determined')
    expect(macAccessibilityTrusted(null)).toBe(false)
    expect(computeCapability({ platform: 'darwin', sessionType: 'other', injectorAvailable: false, mac: mac('granted', true) }).inputControl).toBe('unavailable')
  })

  it('a throwing probe fails closed', () => {
    const broken = { getMediaAccessStatus: () => { throw new Error('x') }, isTrustedAccessibilityClient: () => { throw new Error('x') } }
    expect(computeCapability({ platform: 'darwin', sessionType: 'other', injectorAvailable: true, mac: broken })).toEqual({ hosting: 'ok', screenCapture: 'not-determined', inputControl: 'denied' })
  })

  it('settings links exist only on macOS and are constants', () => {
    expect(osSettingsUrl('darwin', 'screen-recording')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    expect(osSettingsUrl('darwin', 'accessibility')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
    expect(osSettingsUrl('linux', 'accessibility')).toBeNull()
    expect(osSettingsUrl('darwin', 'toString' as never)).toBeNull()
  })

  it('sameCapability', () => {
    const a = computeCapability({ platform: 'linux', sessionType: 'x11', injectorAvailable: true })
    expect(sameCapability(a, { ...a })).toBe(true)
    expect(sameCapability(a, { ...a, inputControl: 'denied' })).toBe(false)
  })
})
