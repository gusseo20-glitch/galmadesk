/**
 * The privileged `app://galmadesk/` scheme that serves the built renderer files.
 *
 * No electron import here: the handler gets its file fetcher injected (main passes
 * `net.fetch`), so the traversal guard and the response headers are unit-tested in plain Node.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const APP_SCHEME = 'app'
export const APP_HOST = 'galmadesk'
/** What `WebFrameMain.origin` reports for our pages. */
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`

/** CSP sent as a response HEADER with every file served from app://galmadesk (never a <meta> tag). */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: mediastream:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join('; ')

/**
 * True for URLs (or origins such as "app://galmadesk/") of our scheme and host.
 * In Node `new URL('app://galmadesk/x').origin` is the string 'null', so an origin comparison
 * written the web way denies everything: compare protocol + host.
 */
export function isAppUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === `${APP_SCHEME}:` && url.host === APP_HOST
  } catch {
    return false
  }
}

/**
 * Maps a request URL to a file inside `root`, or null when it must not be served.
 * Dot segments are normalised by the URL parser before we see them, encoded separators are not:
 * decode, resolve, then check containment.
 */
export function resolveRendererFile(requestUrl: string, root: string): string | null {
  let url: URL
  try {
    url = new URL(requestUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST) return null
  let relative: string
  try {
    relative = decodeURIComponent(url.pathname)
  } catch {
    return null
  }
  if (relative.includes('\0') || relative.includes('\\')) return null
  relative = relative.replace(/^\/+/, '') || 'index.html'
  const base = path.resolve(root)
  const absolute = path.resolve(base, relative)
  if (!absolute.startsWith(base + path.sep)) return null
  return absolute
}

export type FileFetcher = (fileUrl: string) => Promise<Response>

/** Handler for `protocol.handle('app', …)`. `fetchFile` is `net.fetch` in the app (it rejects for missing files). */
export function createAppProtocolHandler(root: string, fetchFile: FileFetcher): (request: Request) => Promise<Response> {
  const fixed = {
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-cache'
  }
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('method not allowed', { status: 405, headers: fixed })
    const file = resolveRendererFile(request.url, root)
    if (!file) return new Response('forbidden', { status: 403, headers: fixed })
    let upstream: Response
    try {
      upstream = await fetchFile(pathToFileURL(file).toString())
    } catch {
      return new Response('not found', { status: 404, headers: fixed })
    }
    const headers = new Headers(upstream.headers)
    for (const [name, value] of Object.entries(fixed)) headers.set(name, value)
    return new Response(upstream.body, { status: upstream.status, headers })
  }
}
