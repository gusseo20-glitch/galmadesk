/**
 * The Android shell's socket (mobile/android/.../WsClient.java) on a plain JVM against the REAL
 * signaling server. WsClient uses only the Java standard library, so this runs the very file that is
 * compiled into the APK. Skipped where no JDK is installed.
 */
import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer } from '../../../src/server/embed'

const android = fileURLToPath(new URL('../../android', import.meta.url))
const hasJdk = spawnSync('javac', ['-version']).status === 0 && spawnSync('java', ['-version']).status === 0

describe.skipIf(!hasJdk)('native socket of the Android shell (WsClient.java on a JVM)', () => {
  let classes = ''
  let dataDir = ''
  let server: Awaited<ReturnType<typeof startServer>>
  // asynchronous: the server under test lives in this process and must keep answering
  const run = (...args: string[]): Promise<string[]> =>
    new Promise((resolve) => execFile('java', ['-cp', classes, 'WsClientCheck', ...args], { encoding: 'utf8', timeout: 30_000 }, (_error, stdout) => resolve(stdout.trim().split('\n'))))

  beforeAll(async () => {
    classes = mkdtempSync(path.join(tmpdir(), 'galmadesk-wsclient-'))
    const compiled = spawnSync('javac', ['-Xlint:all', '-Werror', '-d', classes, path.join(android, 'app/src/main/java/com/galmadesk/viewer/WsClient.java'), path.join(android, 'jvm-check/WsClientCheck.java')], { encoding: 'utf8' })
    // no warnings either (lines about JVM options of the environment are not compiler output)
    expect(compiled.stderr.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('Picked up '))).toEqual([])
    expect(compiled.status).toBe(0)
    dataDir = mkdtempSync(path.join(tmpdir(), 'galmadesk-wsclient-server-'))
    server = await startServer({ host: '127.0.0.1', port: 0, dataDir, log: () => {} })
  }, 60_000)
  afterAll(async () => {
    await server?.close()
    for (const dir of [classes, dataDir]) if (dir) rmSync(dir, { recursive: true, force: true })
  })

  it('is accepted by the server (no Origin), receives `hello`, and ping gets pong', async () => {
    const lines = await run(`ws://127.0.0.1:${server.port}/ws`, '{"t":"ping"}')
    expect(lines[0]).toBe('open')
    const hello = JSON.parse(lines[1]!.replace(/^text /, '')) as { t: string; v: number; serverNonce: string }
    expect(hello).toMatchObject({ t: 'hello', v: 1 })
    expect(hello.serverNonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(lines[2]).toBe('text {"t":"pong"}')
    expect(lines[3]).toBe('closed by client')
  }, 30_000)

  it('a frame the server does not understand (with accents and emoji) is answered or the socket is closed, and the client reports it', async () => {
    const lines = await run(`ws://127.0.0.1:${server.port}/ws`, '{"t":"ñ😀"}')
    expect(lines[0]).toBe('open')
    expect(lines[1]).toMatch(/^text \{"t":"hello"/)
    expect(lines.slice(2).join('\n')).toMatch(/text \{"t":"error"|close \d+/)
  }, 30_000)

  it('reports a refused port, a path that is not the signaling path and a plain HTTP server as a closed connection', async () => {
    expect(await run('ws://127.0.0.1:9/ws')).toEqual(['close 1006'])
    expect(await run(`ws://127.0.0.1:${server.port}/other`)).toEqual(['close 1006'])
    const http = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>hola</html>'))
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const address = http.address()
    try {
      expect(await run(`ws://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/ws`)).toEqual(['close 1006'])
    } finally {
      http.closeAllConnections()
      http.close()
    }
  }, 60_000)
})
