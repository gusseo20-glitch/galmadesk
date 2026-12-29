/**
 * What this device can do as a HOST, as pure functions over injected OS probes.
 *
 *   hosting         Linux on Wayland cannot host (no capture without a portal prompt, no XTest): view only.
 *   screenCapture   macOS Screen Recording permission; always 'granted' on Windows and Linux.
 *   inputControl    'unavailable' when no injector backend could be loaded; 'denied' when macOS
 *                   Accessibility is missing; otherwise 'granted'.
 *
 * The macOS branches are written from Apple's and Electron's documentation and have NEVER been
 * executed on macOS (this project is built and tested on Linux only).
 */
import type { HostCapability, OsPermission } from '@shared/ipc'
import type { Platform } from '@shared/protocol'

/** The part of Electron's `systemPreferences` that is used (macOS only). */
export interface MacPermissionProbe {
  getMediaAccessStatus(mediaType: 'screen'): string
  isTrustedAccessibilityClient(prompt: boolean): boolean
}

export interface CapabilityInputs {
  platform: Platform
  sessionType: 'x11' | 'wayland' | 'other'
  /** An injector backend is loaded (or can be). */
  injectorAvailable: boolean
  /** Required on macOS; ignored elsewhere. */
  mac?: MacPermissionProbe | null
}

/** True for a Linux session that runs on Wayland (RuntimeEnv.sessionType comes from XDG_SESSION_TYPE). */
export function isWaylandSession(platform: Platform, sessionType: CapabilityInputs['sessionType']): boolean {
  return platform === 'linux' && sessionType === 'wayland'
}

/** macOS Screen Recording status. [never executed on macOS] */
export function macScreenCaptureStatus(probe: MacPermissionProbe | null | undefined): HostCapability['screenCapture'] {
  if (!probe) return 'not-determined'
  try {
    const status = probe.getMediaAccessStatus('screen')
    if (status === 'granted') return 'granted'
    if (status === 'not-determined') return 'not-determined'
    return 'denied' // 'denied', 'restricted', 'unknown'
  } catch {
    return 'not-determined'
  }
}

/** macOS Accessibility status, without ever showing the system prompt. [never executed on macOS] */
export function macAccessibilityTrusted(probe: MacPermissionProbe | null | undefined): boolean {
  if (!probe) return false
  try {
    return probe.isTrustedAccessibilityClient(false) === true
  } catch {
    return false
  }
}

export function computeCapability(inputs: CapabilityInputs): HostCapability {
  const wayland = isWaylandSession(inputs.platform, inputs.sessionType)
  const screenCapture: HostCapability['screenCapture'] = inputs.platform === 'darwin' ? macScreenCaptureStatus(inputs.mac) : 'granted'
  let inputControl: HostCapability['inputControl']
  if (wayland || !inputs.injectorAvailable) inputControl = 'unavailable'
  else if (inputs.platform === 'darwin' && !macAccessibilityTrusted(inputs.mac)) inputControl = 'denied'
  else inputControl = 'granted'
  return { hosting: wayland ? 'wayland-unsupported' : 'ok', screenCapture, inputControl }
}

export function sameCapability(a: HostCapability, b: HostCapability): boolean {
  return a.hosting === b.hosting && a.screenCapture === b.screenCapture && a.inputControl === b.inputControl
}

/** True when remote input can be injected right now. */
export function controlAvailable(capability: HostCapability): boolean {
  return capability.hosting === 'ok' && capability.inputControl === 'granted'
}

const MAC_PRIVACY_PANE: Readonly<Record<OsPermission, string>> = {
  'screen-recording': 'Privacy_ScreenCapture',
  accessibility: 'Privacy_Accessibility'
}

/**
 * Deep link to the Privacy pane of System Settings; null on the other systems and for unknown
 * values. The URL is a constant: nothing from a renderer is ever interpolated. [never executed on macOS]
 */
export function osSettingsUrl(platform: Platform, permission: OsPermission): string | null {
  if (platform !== 'darwin' || !Object.hasOwn(MAC_PRIVACY_PANE, permission)) return null
  return `x-apple.systempreferences:com.apple.preference.security?${MAC_PRIVACY_PANE[permission]}`
}
