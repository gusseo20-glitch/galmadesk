import { describe, expect, it } from 'vitest'
import { bitrateKbps, codecName, framesPerSecond, routeOf, senderSettings } from './quality'

describe('senderSettings', () => {
  it('maps every preset to its profile with an explicit bitrate', () => {
    expect(senderSettings('auto', 30, 1920)).toEqual({ contentHint: 'detail', maxBitrate: 8_000_000, maxFramerate: 30, scaleResolutionDownBy: 1, degradationPreference: 'balanced' })
    expect(senderSettings('sharp', 30, 1920)).toMatchObject({ maxBitrate: 20_000_000, degradationPreference: 'maintain-resolution' })
    expect(senderSettings('smooth', 60, 1920)).toMatchObject({ contentHint: 'motion', maxBitrate: 12_000_000, maxFramerate: 60, degradationPreference: 'maintain-framerate' })
    expect(senderSettings('saver', 30, 1920)).toMatchObject({ maxBitrate: 1_000_000, maxFramerate: 15, scaleResolutionDownBy: 2 })
  })
  it('the frame rate is the smaller of the profile and the viewer cap', () => {
    expect(senderSettings('smooth', 30, 1280).maxFramerate).toBe(30)
    expect(senderSettings('smooth', 15, 1280).maxFramerate).toBe(15)
    expect(senderSettings('auto', 60, 1280).maxFramerate).toBe(30)
    expect(senderSettings('saver', 60, 1280).maxFramerate).toBe(15)
  })
  it('saver only scales frames wider than 1280 px', () => {
    expect(senderSettings('saver', 15, 1280).scaleResolutionDownBy).toBe(1)
    expect(senderSettings('saver', 15, 1281).scaleResolutionDownBy).toBe(2)
    expect(senderSettings('saver', 15, 0).scaleResolutionDownBy).toBe(1)
  })
})

describe('statistics helpers', () => {
  it('computes rates between two samples', () => {
    const a = { at: 1000, bytes: 0, frames: 0 }
    const b = { at: 2000, bytes: 125_000, frames: 30 }
    expect(bitrateKbps(a, b)).toBe(1000)
    expect(framesPerSecond(a, b)).toBe(30)
    expect(bitrateKbps(null, b)).toBeNull()
    expect(framesPerSecond(b, b)).toBeNull()
    expect(bitrateKbps(b, { at: 3000, bytes: 0, frames: 0 })).toBe(0)
  })
  it('names the route and the codec', () => {
    expect(routeOf('host', 'srflx')).toBe('direct')
    expect(routeOf('relay', 'host')).toBe('relay')
    expect(routeOf('host', 'relay')).toBe('relay')
    expect(codecName('video/VP9')).toBe('VP9')
    expect(codecName('video/h264')).toBe('H264')
    expect(codecName(undefined)).toBeNull()
  })
})
