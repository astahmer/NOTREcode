/**
 * SHA-256 of a card's program as lowercase hex: the `hash:` half of a `cardKey`. A page opened over plain HTTP from a
 * phone or LAN address is not a secure context and has no `crypto.subtle`, so the card island threw before it drew.
 * WebCrypto stays first when it exists; the pure FIPS 180-4 fallback answers the same hex (pinned in
 * `test/sha256.test.ts`), so a card keeps its key whichever way the page was opened.
 */

const constants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74,
  0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d,
  0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e,
  0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

const rotateRight = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits))

/** Typed-array reads are `| undefined` under `noUncheckedIndexedAccess`; every index below is in range by construction. */
const at = (words: Uint32Array, index: number): number => words[index] ?? 0

const hex = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')

/** The digest without WebCrypto: pad to 64-byte blocks with the bit length last, then the 64-round compression. */
const pure = (bytes: Uint8Array): Uint8Array => {
  const blocks = Math.ceil((bytes.length + 9) / 64)
  const padded = new Uint8Array(blocks * 64)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000))
  view.setUint32(padded.length - 4, (bytes.length * 8) >>> 0)
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  for (let block = 0; block < blocks; block++) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block * 64 + i * 4)
    for (let i = 16; i < 64; i++) {
      const a = at(w, i - 15)
      const b = at(w, i - 2)
      const s0 = rotateRight(a, 7) ^ rotateRight(a, 18) ^ (a >>> 3)
      const s1 = rotateRight(b, 17) ^ rotateRight(b, 19) ^ (b >>> 10)
      w[i] = at(w, i - 16) + s0 + at(w, i - 7) + s1
    }
    let [a, b, c, d, e, f, g, h] = [at(hash, 0), at(hash, 1), at(hash, 2), at(hash, 3), at(hash, 4), at(hash, 5), at(hash, 6), at(hash, 7)]
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)) + ((e & f) ^ (~e & g)) + at(constants, i) + at(w, i)) >>> 0
      const t2 = ((rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    hash[0] = at(hash, 0) + a
    hash[1] = at(hash, 1) + b
    hash[2] = at(hash, 2) + c
    hash[3] = at(hash, 3) + d
    hash[4] = at(hash, 4) + e
    hash[5] = at(hash, 5) + f
    hash[6] = at(hash, 6) + g
    hash[7] = at(hash, 7) + h
  }
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, at(hash, i))
  return out
}

/** What a browser, Node or workerd exposes as `crypto.subtle`: only `digest` is used here. */
type SubtleDigest = Pick<SubtleCrypto, 'digest'>

/** SHA-256 of `text` as lowercase hex, over `subtle` when given and the pure implementation otherwise. */
export const sha256Hex = async (text: string, subtle: SubtleDigest | undefined): Promise<string> => {
  const bytes = new TextEncoder().encode(text)
  return hex(subtle === undefined ? pure(bytes) : new Uint8Array(await subtle.digest('SHA-256', bytes)))
}
