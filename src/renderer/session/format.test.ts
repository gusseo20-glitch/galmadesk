import { describe, expect, it } from 'vitest'
import { estimateRemaining, formatBitrate, formatBytes, formatClock, formatDuration, formatEta, joinRemotePath, percent, sasGroups } from './format'

describe('format', () => {
  it('formatClock', () => {
    expect(formatClock(0)).toBe('0:00')
    expect(formatClock(724_000)).toBe('12:04')
    expect(formatClock(3_724_000)).toBe('1:02:04')
    expect(formatClock(-5)).toBe('0:00')
  })
  it('formatDuration', () => {
    expect(formatDuration(45_000)).toBe('45 s')
    expect(formatDuration(724_000)).toBe('12 min 04 s')
    expect(formatDuration(3_724_000)).toBe('1 h 02 min')
  })
  it('formatEta', () => {
    expect(formatEta(0.2)).toBe('1 s')
    expect(formatEta(6)).toBe('6 s')
    expect(formatEta(61)).toBe('2 min')
    expect(formatEta(3900)).toBe('1 h 05 min')
  })
  it('formatBytes uses SI units and the locale decimal mark', () => {
    expect(formatBytes(0, 'es')).toBe('0 B')
    expect(formatBytes(999, 'es')).toBe('999 B')
    expect(formatBytes(212_000, 'es')).toBe('212 kB')
    expect(formatBytes(1_500_000, 'es')).toBe('1,5 MB')
    expect(formatBytes(1_500_000, 'en')).toBe('1.5 MB')
    expect(formatBytes(112_000_000, 'es')).toBe('112 MB')
    expect(formatBytes(2_340_000_000, 'en')).toBe('2.3 GB')
  })
  it('formatBitrate', () => {
    expect(formatBitrate(850, 'es')).toBe('850 kb/s')
    expect(formatBitrate(2400, 'es')).toBe('2,4 Mb/s')
    expect(formatBitrate(2400, 'en')).toBe('2.4 Mb/s')
  })
  it('sasGroups', () => {
    expect(sasGroups('123 456')).toEqual(['123', '456'])
    expect(sasGroups('58 21 07 46')).toEqual(['58', '21', '07', '46'])
    expect(sasGroups('')).toEqual([''])
  })
  it('percent never shows 100 early', () => {
    expect(percent(0, 0)).toBe(0)
    expect(percent(62, 100)).toBe(62)
    expect(percent(100, 100)).toBe(99)
  })
  it('estimateRemaining', () => {
    expect(estimateRemaining(undefined, { at: 1000, bytes: 10 }, 100)).toBeNull()
    expect(estimateRemaining({ at: 0, bytes: 0 }, { at: 1000, bytes: 100 }, 700)).toBe(6)
    expect(estimateRemaining({ at: 0, bytes: 50 }, { at: 1000, bytes: 50 }, 700)).toBeNull()
  })
  it('joinRemotePath follows the separator of the parent', () => {
    expect(joinRemotePath('/home/ana', 'a.txt')).toBe('/home/ana/a.txt')
    expect(joinRemotePath('/', 'etc')).toBe('/etc')
    expect(joinRemotePath('C:\\Users\\Ana', 'a.txt')).toBe('C:\\Users\\Ana\\a.txt')
    expect(joinRemotePath('C:\\', 'Users')).toBe('C:\\Users')
  })
})
