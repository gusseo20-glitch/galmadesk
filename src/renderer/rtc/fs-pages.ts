/**
 * Remote file browser paging (PROTOCOL.md 3.7): the host cuts a listing into `fs-list-result`
 * pages; the viewer merges them, never keeping more than the protocol allows (changelog S4).
 */
import { FS_LIST_MAX_ENTRIES, FS_LIST_PAGE } from '@shared/constants'
import type { FsListResult } from '@shared/ipc'
import type { FsEntry, HostControlMessage } from '@shared/protocol'

type ListPage = Extract<HostControlMessage, { t: 'fs-list-result' }>

/** Host: the pages that carry one successful listing, in order (always at least one). */
export function listingPages(reqId: number, listing: Extract<FsListResult, { ok: true }>): ListPage[] {
  const entries = listing.entries.slice(0, FS_LIST_MAX_ENTRIES)
  const truncated = listing.truncated || listing.entries.length > FS_LIST_MAX_ENTRIES
  const count = Math.max(1, Math.ceil(entries.length / FS_LIST_PAGE))
  const pages: ListPage[] = []
  for (let seq = 0; seq < count; seq++) {
    pages.push({
      t: 'fs-list-result',
      reqId,
      path: listing.path,
      parent: listing.parent,
      entries: entries.slice(seq * FS_LIST_PAGE, (seq + 1) * FS_LIST_PAGE),
      seq,
      last: seq === count - 1,
      truncated: seq === count - 1 ? truncated : false
    })
  }
  return pages
}

/** Pages one request may consist of; a host that sends more is cut off (S4). */
export const FS_LIST_MAX_PAGES = Math.ceil(FS_LIST_MAX_ENTRIES / FS_LIST_PAGE)

export type PageOutcome =
  | { done: false }
  | { done: true; result: Extract<FsListResult, { ok: true }> }
  /** Out of order: the request has failed. */
  | { done: true; result: { ok: false; error: 'io-error' } }

/** Viewer: merges the pages of ONE request. */
export function createListingCollector(): { push(page: ListPage): PageOutcome } {
  let entries: FsEntry[] = []
  let next = 0
  let finished = false
  return {
    push(page) {
      if (finished) return { done: true, result: { ok: false, error: 'io-error' } }
      if (page.seq !== next) {
        finished = true
        entries = []
        return { done: true, result: { ok: false, error: 'io-error' } }
      }
      next++
      const room = FS_LIST_MAX_ENTRIES - entries.length
      const overflow = page.entries.length > room
      entries = entries.concat(overflow ? page.entries.slice(0, room) : page.entries)
      // S4: stop at the page cap even when the host does not say `last`.
      const capped = !page.last && next >= FS_LIST_MAX_PAGES
      if (!page.last && !capped) return { done: false }
      finished = true
      const result = { ok: true as const, path: page.path, parent: page.parent, entries, truncated: page.truncated || overflow || capped }
      entries = []
      return { done: true, result }
    }
  }
}
