import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { APP_ORIGIN, CONTENT_SECURITY_POLICY, createAppProtocolHandler, isAppUrl, resolveRendererFile } from './app-protocol'

const ROOT = path.resolve('/opt/galmadesk/out/renderer')

describe('resolveRendererFile', () => {
  it('maps app://galmadesk paths into the renderer root', () => {
    expect(resolveRendererFile('app://galmadesk/index.html', ROOT)).toBe(path.join(ROOT, 'index.html'))
    expect(resolveRendererFile('app://galmadesk/assets/index-abc.js', ROOT)).toBe(path.join(ROOT, 'assets', 'index-abc.js'))
    expect(resolveRendererFile('app://galmadesk/', ROOT)).toBe(path.join(ROOT, 'index.html'))
    expect(resolveRendererFile('app://galmadesk/session.html?x=1#frag', ROOT)).toBe(path.join(ROOT, 'session.html'))
    expect(resolveRendererFile('app://galmadesk/a%20b.png', ROOT)).toBe(path.join(ROOT, 'a b.png'))
  })

  it('rejects other schemes and hosts', () => {
    expect(resolveRendererFile('app://evil/index.html', ROOT)).toBeNull()
    expect(resolveRendererFile('app://galmadesk.evil.example/index.html', ROOT)).toBeNull()
    expect(resolveRendererFile('file:///etc/passwd', ROOT)).toBeNull()
    expect(resolveRendererFile('https://galmadesk/index.html', ROOT)).toBeNull()
    expect(resolveRendererFile('not a url', ROOT)).toBeNull()
  })

  it('never leaves the root: dot segments, encoded separators, backslashes, NUL, bad escapes', () => {
    // dot segments (plain or %2e) are normalised by the URL parser and stay inside the root
    expect(resolveRendererFile('app://galmadesk/../../etc/passwd', ROOT)).toBe(path.join(ROOT, 'etc', 'passwd'))
    expect(resolveRendererFile('app://galmadesk/%2e%2e/%2e%2e/package.json', ROOT)).toBe(path.join(ROOT, 'package.json'))
    // encoded slashes are NOT normalised by the parser: the containment check must catch them
    expect(resolveRendererFile('app://galmadesk/..%2F..%2Fpackage.json', ROOT)).toBeNull()
    expect(resolveRendererFile('app://galmadesk/assets/..%2f..%2f..%2fetc%2fpasswd', ROOT)).toBeNull()
    expect(resolveRendererFile('app://galmadesk/%2Fetc%2Fpasswd', ROOT)).toBe(path.join(ROOT, 'etc', 'passwd'))
    expect(resolveRendererFile('app://galmadesk/..%5C..%5Cwindows%5Cwin.ini', ROOT)).toBeNull()
    expect(resolveRendererFile('app://galmadesk/index.html%00.png', ROOT)).toBeNull()
    expect(resolveRendererFile('app://galmadesk/%E0%A4%A', ROOT)).toBeNull()
    // a sibling directory that merely shares the prefix is outside
    expect(resolveRendererFile('app://galmadesk/..%2Frenderer-evil%2Fx.js', ROOT)).toBeNull()
  })
})

describe('isAppUrl', () => {
  it('compares protocol + host (URL.origin is "null" for custom schemes in Node)', () => {
    expect(new URL('app://galmadesk/x').origin).toBe('null')
    expect(isAppUrl('app://galmadesk/index.html')).toBe(true)
    expect(isAppUrl(`${APP_ORIGIN}/`)).toBe(true)
    expect(isAppUrl(APP_ORIGIN)).toBe(true)
    expect(isAppUrl('app://other/index.html')).toBe(false)
    expect(isAppUrl('http://galmadesk/')).toBe(false)
    expect(isAppUrl('')).toBe(false)
  })
})

describe('createAppProtocolHandler', () => {
  const okFetch = vi.fn(async (_url: string) => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }))

  it('serves files with the CSP header and nosniff, keeping the upstream content type', async () => {
    const handler = createAppProtocolHandler(ROOT, okFetch)
    const res = await handler(new Request('app://galmadesk/index.html'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-type')).toBe('text/html')
    expect(await res.text()).toBe('<!doctype html>')
    expect(okFetch).toHaveBeenLastCalledWith(`file://${path.join(ROOT, 'index.html')}`)
  })

  it('403 for traversal and foreign hosts (without touching the file system), 404 for missing files, 405 for writes', async () => {
    const fetchFile = vi.fn(async (_url: string): Promise<Response> => {
      throw new Error('net::ERR_FILE_NOT_FOUND')
    })
    const handler = createAppProtocolHandler(ROOT, fetchFile)
    expect((await handler(new Request('app://galmadesk/..%2F..%2Fpackage.json'))).status).toBe(403)
    expect((await handler(new Request('app://elsewhere/index.html'))).status).toBe(403)
    expect(fetchFile).not.toHaveBeenCalled()
    const missing = await handler(new Request('app://galmadesk/missing.js'))
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY)
    expect((await handler(new Request('app://galmadesk/index.html', { method: 'POST', body: 'x' }))).status).toBe(405)
  })

  it('the CSP is the one from the design decisions', () => {
    expect(CONTENT_SECURITY_POLICY).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
        "media-src 'self' blob: mediastream:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; " +
        "frame-ancestors 'none'"
    )
  })
})
