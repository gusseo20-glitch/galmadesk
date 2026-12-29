/**
 * Quality presets -> what the host applies to the video sender (PROTOCOL.md section 4). Pure.
 */
import { FPS_CHOICES, QUALITY_PROFILES } from '@shared/constants'
import type { Fps, QualityPreset } from '@shared/protocol'

export interface SenderSettings {
  contentHint: 'detail' | 'motion'
  /** Always set explicitly (without it full-frame motion collapses to a few frames per second). */
  maxBitrate: number
  maxFramerate: number
  /** 1 = full resolution. */
  scaleResolutionDownBy: number
  degradationPreference: 'balanced' | 'maintain-resolution' | 'maintain-framerate'
}

/**
 * `fps` is the viewer's cap: the effective rate is min(profile.maxFps, fps). `frameWidth` is the
 * width of the captured frame in pixels (0 when unknown: no down-scaling).
 */
export function senderSettings(preset: QualityPreset, fps: Fps, frameWidth: number): SenderSettings {
  const profile = QUALITY_PROFILES[preset]
  const cap = (FPS_CHOICES as readonly number[]).includes(fps) ? fps : 30
  const scale = profile.scaleDown && frameWidth > profile.scaleDown.aboveWidth ? profile.scaleDown.factor : 1
  return {
    contentHint: profile.contentHint,
    maxBitrate: profile.maxBitrate,
    maxFramerate: Math.min(profile.maxFps, cap),
    scaleResolutionDownBy: scale,
    degradationPreference: profile.degradationPreference
  }
}

/** Receiver statistics -> the numbers of the connection-info panel. Pure, so it can be tested. */
export interface StatsSample {
  at: number
  bytes: number
  frames: number
}

export function bitrateKbps(previous: StatsSample | null, current: StatsSample): number | null {
  if (!previous || current.at <= previous.at) return null
  return Math.max(0, Math.round(((current.bytes - previous.bytes) * 8) / ((current.at - previous.at) / 1000) / 1000))
}

export function framesPerSecond(previous: StatsSample | null, current: StatsSample): number | null {
  if (!previous || current.at <= previous.at) return null
  return Math.max(0, Math.round((current.frames - previous.frames) / ((current.at - previous.at) / 1000)))
}

/** `relay` when either end of the selected candidate pair is a TURN candidate. */
export function routeOf(localType: unknown, remoteType: unknown): 'direct' | 'relay' {
  return localType === 'relay' || remoteType === 'relay' ? 'relay' : 'direct'
}

/** 'video/VP9' -> 'VP9'. */
export function codecName(mimeType: unknown): string | null {
  return typeof mimeType === 'string' && mimeType.length > 0 ? mimeType.replace(/^video\//i, '').toUpperCase() : null
}
