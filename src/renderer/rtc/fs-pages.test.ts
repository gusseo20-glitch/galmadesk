import { describe, expect, it } from 'vitest'
import { FS_LIST_MAX_ENTRIES, FS_LIST_PAGE } from '@shared/constants'
import { HostControlMessageSchema, type FsEntry } from '@shared/protocol'
import { FS_LIST_MAX_PAGES, createListingCollector, listingPages } from './fs-pages'

const entries = (count: number): FsEntry[] => Array.from({ length: count }, (_, i) => ({ name: `f${i}.txt`, kind: 'file' as const, size: i, mtime: 0 }))
const listing = (count: number, truncated = false) => ({ ok: true as const, path: '/home/u', parent: '/home', entries: entries(count), truncated })

describe('listingPages (host)', () => {
  it('an empty directory is one last page', () => {
    const pages = listingPages(7, listing(0))
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({ reqId: 7, seq: 0, last: true, truncated: false, entries: [] })
  })
  it('cuts into valid pages of at most FS_LIST_PAGE entries', () => {
    const pages = listingPages(1, listing(FS_LIST_PAGE * 2 + 5, true))
    expect(pages.map((page) => page.entries.length)).toEqual([FS_LIST_PAGE, FS_LIST_PAGE, 5])
    expect(pages.map((page) => page.last)).toEqual([false, false, true])
    expect(pages.map((page) => page.truncated)).toEqual([false, false, true])
    for (const page of pages) expect(HostControlMessageSchema.safeParse(page).success).toBe(true)
  })
  it('never sends more than FS_LIST_MAX_ENTRIES entries', () => {
    const pages = listingPages(1, listing(FS_LIST_MAX_ENTRIES + 3))
    expect(pages).toHaveLength(FS_LIST_MAX_PAGES)
    expect(pages.at(-1)).toMatchObject({ last: true, truncated: true })
  })
})

describe('createListingCollector (viewer)', () => {
  it('merges the pages of a listing', () => {
    const collector = createListingCollector()
    const pages = listingPages(1, listing(250))
    expect(collector.push(pages[0]!)).toEqual({ done: false })
    expect(collector.push(pages[1]!)).toEqual({ done: false })
    const outcome = collector.push(pages[2]!)
    expect(outcome.done && outcome.result.ok && outcome.result.entries.length).toBe(250)
    expect(outcome.done && outcome.result.ok && outcome.result).toMatchObject({ path: '/home/u', parent: '/home', truncated: false })
  })
  it('fails on a page out of order', () => {
    const collector = createListingCollector()
    const pages = listingPages(1, listing(250))
    collector.push(pages[0]!)
    expect(collector.push(pages[2]!)).toEqual({ done: true, result: { ok: false, error: 'io-error' } })
  })
  it('S4: stops at the page cap when the host never says last', () => {
    const collector = createListingCollector()
    let outcome = collector.push({ t: 'fs-list-result', reqId: 1, path: '/', parent: null, entries: entries(FS_LIST_PAGE), seq: 0, last: false, truncated: false })
    let seq = 1
    while (!outcome.done) {
      outcome = collector.push({ t: 'fs-list-result', reqId: 1, path: '/', parent: null, entries: entries(FS_LIST_PAGE), seq, last: false, truncated: false })
      seq++
    }
    expect(seq).toBe(FS_LIST_MAX_PAGES)
    expect(outcome.result.ok && outcome.result.entries.length).toBe(FS_LIST_MAX_ENTRIES)
    expect(outcome.result.ok && outcome.result.truncated).toBe(true)
  })
})
