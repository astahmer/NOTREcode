import { Effect } from 'effect'

/**
 * SHA-256, for the one hash the served page computes before it can connect: the operation-contract fingerprints.
 *
 * A page opened over plain HTTP from a LAN or tailnet address is not a secure context, so the browser exposes no
 * `crypto.subtle`; the fingerprint check then threw `crypto.subtle is unavailable` and the app stayed blank. Fingerprints
 * use the pure implementation everywhere, because it answers at once (`contracts.ts`); `sha256Hex` still takes WebCrypto.
 * Checked against the NIST vectors in `sha256.test.ts`, which also pins it to WebCrypto's output.
 *
 * FIPS 180-4. Four kilobytes of code, no dependency: `@noble/hashes` is not in the lockfile and a hash is not worth a
 * new one for the page's startup path.
 */

const constants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74,
  0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d,
  0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e,
  0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

// The 32-bit rotations and shifts, big-endian throughout (FIPS 180-4 §4.1.2, §6.2.2).
const rotateRight = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits))

/** Typed-array reads are `| undefined` under `noUncheckedIndexedAccess`; every index below is in range by construction. */
const at = (words: Uint32Array, index: number): number => words[index] ?? 0

/** The initial hash: the fractional parts of the square roots of the first eight primes (FIPS 180-4 §5.3.3). */
const initial = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]

const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

const block = 64

const word = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0

/** One 64-byte block into `hash` (FIPS 180-4 §6.2.2). */
const compress = (hash: Uint32Array, bytes: Uint8Array) => {
  const words = new Uint32Array(64)
  for (let index = 0; index < 16; index++) words[index] = word(bytes, index * 4)
  for (let index = 16; index < 64; index++) {
    const first = at(words, index - 15)
    const second = at(words, index - 2)
    const s0 = rotateRight(first, 7) ^ rotateRight(first, 18) ^ (first >>> 3)
    const s1 = rotateRight(second, 17) ^ rotateRight(second, 19) ^ (second >>> 10)
    words[index] = (at(words, index - 16) + s0 + at(words, index - 7) + s1) >>> 0
  }
  let a = at(hash, 0)
  let b = at(hash, 1)
  let c = at(hash, 2)
  let d = at(hash, 3)
  let e = at(hash, 4)
  let f = at(hash, 5)
  let g = at(hash, 6)
  let h = at(hash, 7)
  for (let index = 0; index < 64; index++) {
    const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
    const choice = (e & f) ^ (~e & g)
    const first = (h + sum1 + choice + at(constants, index) + at(words, index)) >>> 0
    const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
    const majority = (a & b) ^ (a & c) ^ (b & c)
    const second = (sum0 + majority) >>> 0
    h = g
    g = f
    f = e
    e = (d + first) >>> 0
    d = c
    c = b
    b = a
    a = (first + second) >>> 0
  }
  hash[0] = (at(hash, 0) + a) >>> 0
  hash[1] = (at(hash, 1) + b) >>> 0
  hash[2] = (at(hash, 2) + c) >>> 0
  hash[3] = (at(hash, 3) + d) >>> 0
  hash[4] = (at(hash, 4) + e) >>> 0
  hash[5] = (at(hash, 5) + f) >>> 0
  hash[6] = (at(hash, 6) + g) >>> 0
  hash[7] = (at(hash, 7) + h) >>> 0
}

/** Bytes written as 8 big-endian words, the digest's wire order. */
const wordsOf = (hash: Uint32Array): Uint8Array => {
  const out = new Uint8Array(32)
  const view = new DataView(out.buffer)
  for (let index = 0; index < 8; index++) view.setUint32(index * 4, at(hash, index))
  return out
}

/** A hash over bytes fed in chunks: `update` any number of times, `digest` once. */
interface Sha256Hasher {
  /** Feeds the next bytes. */
  readonly update: (chunk: Uint8Array) => void
  /** The digest of everything fed so far; repeatable, it never changes the state. */
  readonly digest: () => Uint8Array
  /** The same digest as lowercase hex. */
  readonly digestHex: () => string
}

/**
 * SHA-256 over bytes too large to hold at once — a backup streams a file through this while it reads it. Pure
 * TypeScript, so a chunk boundary is the only state there is: `sha256Hasher().update(a).update(b)` is `sha256(a ++ b)`
 * at any split, which `sha256.test.ts` pins against WebCrypto.
 */
const sha256Hasher = (): Sha256Hasher => {
  const state = Uint32Array.from(initial)
  const held = new Uint8Array(block)
  let buffered = 0
  let total = 0
  const update = (chunk: Uint8Array) => {
    total += chunk.length
    let offset = 0
    if (buffered > 0) {
      const take = Math.min(block - buffered, chunk.length)
      held.set(chunk.subarray(0, take), buffered)
      buffered += take
      offset = take
      if (buffered < block) return
      compress(state, held)
      buffered = 0
    }
    for (; offset + block <= chunk.length; offset += block) compress(state, chunk.subarray(offset, offset + block))
    if (offset < chunk.length) {
      held.set(chunk.subarray(offset))
      buffered = chunk.length - offset
    }
  }
  const digest = () => {
    // One block of padding: 0x80, zeros, then the 64-bit big-endian length. A backup stays far below 2^53 bits.
    const tail = new Uint8Array(buffered < 56 ? block : block * 2)
    tail.set(held.subarray(0, buffered))
    tail[buffered] = 0x80
    const view = new DataView(tail.buffer)
    view.setUint32(tail.length - 8, Math.floor((total * 8) / 0x100000000))
    view.setUint32(tail.length - 4, (total * 8) >>> 0)
    const hash = state.slice()
    for (let offset = 0; offset < tail.length; offset += block) compress(hash, tail.subarray(offset, offset + block))
    return wordsOf(hash)
  }
  return { update, digest, digestHex: () => hex(digest()) }
}

/**
 * The hash of bytes too large to hold at once — a backup reads a file through `Sha256.hasher()` and digsests it once.
 * One entry point, so this module stays two plain hashes and not a bag of helpers.
 */
export class Sha256 {
  static readonly hasher = sha256Hasher
}

/** The SHA-256 digest of `bytes`, pure TypeScript. */
export const sha256 = (bytes: Uint8Array): Uint8Array => {
  const hasher = sha256Hasher()
  hasher.update(bytes)
  return hasher.digest()
}

/** What a browser, Node or workerd exposes as `crypto.subtle`: only `digest` is used here. */
export type SubtleDigest = Pick<SubtleCrypto, 'digest'>

const encoder = new TextEncoder()

/**
 * SHA-256 of `text` as lowercase hex, over WebCrypto when `subtle` is given and the pure implementation otherwise. The
 * caller passes `globalThis.crypto?.subtle`: absent in an insecure context, where the constant-time property WebCrypto
 * adds is not the one that matters.
 */
export const sha256Hex = (text: string, subtle: SubtleDigest | undefined): Effect.Effect<string> => {
  const bytes = encoder.encode(text)
  if (subtle === undefined) return Effect.sync(() => hex(sha256(bytes)))
  return Effect.promise(async () => hex(new Uint8Array(await subtle.digest('SHA-256', bytes))))
}
