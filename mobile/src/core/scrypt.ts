/**
 * scrypt (RFC 7914) for the browser: WebCrypto has no scrypt, so the memory-hard part (ROMix with
 * Salsa20/8) is written here; the two PBKDF2-HMAC-SHA-256 passes use WebCrypto.
 * Checked against node:crypto's scrypt and the RFC 7914 vectors in core.test.ts.
 *
 * It runs on the calling thread and yields to the event loop every few thousand blocks, so the
 * page keeps painting (N = 2^16, r = 8 needs 64 MiB and about a second on a recent phone).
 */
import { own, type Bytes } from './bytes'

async function pbkdf2(password: Uint8Array, salt: Uint8Array, length: number): Promise<Bytes> {
  // An empty password is legal for PBKDF2; some engines refuse a zero-length raw key, HMAC pads with zeros anyway.
  const raw = password.byteLength === 0 ? new Uint8Array(1) : own(password)
  const key = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: own(salt), iterations: 1 }, key, length * 8))
}

const rotl = (a: number, b: number): number => (a << b) | (a >>> (32 - b))

/** Salsa20/8 core on 16 little-endian words, in place. */
function salsa208(b: Uint32Array, x: Uint32Array): void {
  x.set(b)
  for (let i = 0; i < 4; i++) {
    x[4]! ^= rotl((x[0]! + x[12]!) | 0, 7)
    x[8]! ^= rotl((x[4]! + x[0]!) | 0, 9)
    x[12]! ^= rotl((x[8]! + x[4]!) | 0, 13)
    x[0]! ^= rotl((x[12]! + x[8]!) | 0, 18)
    x[9]! ^= rotl((x[5]! + x[1]!) | 0, 7)
    x[13]! ^= rotl((x[9]! + x[5]!) | 0, 9)
    x[1]! ^= rotl((x[13]! + x[9]!) | 0, 13)
    x[5]! ^= rotl((x[1]! + x[13]!) | 0, 18)
    x[14]! ^= rotl((x[10]! + x[6]!) | 0, 7)
    x[2]! ^= rotl((x[14]! + x[10]!) | 0, 9)
    x[6]! ^= rotl((x[2]! + x[14]!) | 0, 13)
    x[10]! ^= rotl((x[6]! + x[2]!) | 0, 18)
    x[3]! ^= rotl((x[15]! + x[11]!) | 0, 7)
    x[7]! ^= rotl((x[3]! + x[15]!) | 0, 9)
    x[11]! ^= rotl((x[7]! + x[3]!) | 0, 13)
    x[15]! ^= rotl((x[11]! + x[7]!) | 0, 18)
    x[1]! ^= rotl((x[0]! + x[3]!) | 0, 7)
    x[2]! ^= rotl((x[1]! + x[0]!) | 0, 9)
    x[3]! ^= rotl((x[2]! + x[1]!) | 0, 13)
    x[0]! ^= rotl((x[3]! + x[2]!) | 0, 18)
    x[6]! ^= rotl((x[5]! + x[4]!) | 0, 7)
    x[7]! ^= rotl((x[6]! + x[5]!) | 0, 9)
    x[4]! ^= rotl((x[7]! + x[6]!) | 0, 13)
    x[5]! ^= rotl((x[4]! + x[7]!) | 0, 18)
    x[11]! ^= rotl((x[10]! + x[9]!) | 0, 7)
    x[8]! ^= rotl((x[11]! + x[10]!) | 0, 9)
    x[9]! ^= rotl((x[8]! + x[11]!) | 0, 13)
    x[10]! ^= rotl((x[9]! + x[8]!) | 0, 18)
    x[12]! ^= rotl((x[15]! + x[14]!) | 0, 7)
    x[13]! ^= rotl((x[12]! + x[15]!) | 0, 9)
    x[14]! ^= rotl((x[13]! + x[12]!) | 0, 13)
    x[15]! ^= rotl((x[14]! + x[13]!) | 0, 18)
  }
  for (let i = 0; i < 16; i++) b[i] = (b[i]! + x[i]!) | 0
}

/** scryptBlockMix: `block` (32r words) is replaced by the mixed block; `out`, `x16`, `tmp` are scratch space. */
function blockMix(block: Uint32Array, out: Uint32Array, x16: Uint32Array, tmp: Uint32Array, r: number): void {
  const words = 32 * r
  x16.set(block.subarray(words - 16, words))
  for (let i = 0; i < 2 * r; i++) {
    const offset = i * 16
    for (let j = 0; j < 16; j++) x16[j]! ^= block[offset + j]!
    salsa208(x16, tmp)
    // even blocks go to the first half, odd blocks to the second
    out.set(x16, (i >> 1) * 16 + (i & 1 ? r * 16 : 0))
  }
  block.set(out)
}

const YIELD_EVERY = 2048
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

async function roMix(block: Uint32Array, N: number, r: number): Promise<void> {
  const words = 32 * r
  const V = new Uint32Array(N * words)
  const out = new Uint32Array(words)
  const x16 = new Uint32Array(16)
  const tmp = new Uint32Array(16)
  for (let i = 0; i < N; i++) {
    V.set(block, i * words)
    blockMix(block, out, x16, tmp, r)
    if ((i + 1) % YIELD_EVERY === 0) await pause()
  }
  for (let i = 0; i < N; i++) {
    // Integerify: the first word of the last 64-byte block; N is a power of two below 2^32.
    const j = (block[words - 16]! & (N - 1)) >>> 0
    const offset = j * words
    for (let k = 0; k < words; k++) block[k]! ^= V[offset + k]!
    blockMix(block, out, x16, tmp, r)
    if ((i + 1) % YIELD_EVERY === 0) await pause()
  }
}

export interface ScryptCost {
  N: number
  r: number
  p: number
}

/** The caller bounds the parameters before calling (see `assertScryptParams`): memory is 128 * N * r bytes. */
export async function scrypt(password: Uint8Array, salt: Uint8Array, cost: ScryptCost, length: number): Promise<Bytes> {
  const { N, r, p } = cost
  if (!Number.isInteger(N) || N < 2 || N > 2 ** 24 || (N & (N - 1)) !== 0) throw new RangeError('scrypt: N must be a power of two')
  if (!Number.isInteger(r) || r < 1 || r > 64 || !Number.isInteger(p) || p < 1 || p > 64) throw new RangeError('scrypt: bad r or p')
  const blockBytes = 128 * r
  const B = await pbkdf2(password, salt, p * blockBytes)
  const view = new DataView(B.buffer)
  const block = new Uint32Array(32 * r)
  for (let i = 0; i < p; i++) {
    const base = i * blockBytes
    for (let w = 0; w < block.length; w++) block[w] = view.getUint32(base + w * 4, true)
    await roMix(block, N, r)
    for (let w = 0; w < block.length; w++) view.setUint32(base + w * 4, block[w]!, true)
  }
  block.fill(0)
  const out = await pbkdf2(password, B, length)
  B.fill(0)
  return out
}
