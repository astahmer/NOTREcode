import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { checkout } from '../src/checkout.ts'
import { compareSwitch, decodeScreenshot, verdictFor, writeScreenshot } from '../src/screenshot-write.ts'

const crc = (bytes: Uint8Array): number => {
  let value = 0xffffffff
  for (const byte of bytes) {
    value ^= byte
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
  }
  return (value ^ 0xffffffff) >>> 0
}

const adler = (bytes: Uint8Array): number => {
  let low = 1
  let high = 0
  for (const byte of bytes) {
    low = (low + byte) % 65521
    high = (high + low) % 65521
  }
  return (high * 65536 + low) >>> 0
}

const u32 = (value: number): ReadonlyArray<number> => [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
const u16le = (value: number): ReadonlyArray<number> => [value & 0xff, (value >>> 8) & 0xff]

/** A zlib member of one or more stored (uncompressed) blocks: enough for a test that only has to be a valid PNG. */
const storedZlib = (raw: Uint8Array): Uint8Array => {
  const blocks: Array<number> = [0x78, 0x01]
  for (let offset = 0; offset < raw.length; offset += 0xffff) {
    const block = raw.subarray(offset, offset + 0xffff)
    blocks.push(offset + 0xffff >= raw.length ? 1 : 0, ...u16le(block.length), ...u16le(~block.length & 0xffff), ...block)
  }
  blocks.push(...u32(adler(raw)))
  return Uint8Array.from(blocks)
}

const chunk = (type: string, data: ReadonlyArray<number>): ReadonlyArray<number> => {
  const payload = Uint8Array.from(Array.from(type, character => character.charCodeAt(0)).concat(data))
  return [...u32(data.length), ...payload, ...u32(crc(payload))]
}

/** An 8-bit RGB PNG with every filter byte 0, so the test only exercises the decoder's happy path. */
const encodePng = (width: number, height: number, rgb: Uint8Array): Uint8Array => {
  const raw = new Uint8Array((width * 3 + 1) * height)
  for (let row = 0; row < height; row += 1) {
    raw[row * (width * 3 + 1)] = 0
    raw.set(rgb.subarray(row * width * 3, (row + 1) * width * 3), row * (width * 3 + 1) + 1)
  }
  return Uint8Array.from([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...chunk('IHDR', [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    ...chunk('IDAT', [...storedZlib(raw)]),
    ...chunk('IEND', []),
  ])
}

/** A solid picture with `pixels` painted a second colour, at the given offsets. */
const picture = (options: {
  readonly width: number
  readonly height: number
  readonly changed?: ReadonlyArray<number>
  readonly colour?: ReadonlyArray<number>
}) => {
  const rgb = new Uint8Array(options.width * options.height * 3)
  for (let pixel = 0; pixel < options.width * options.height; pixel += 1) {
    const changed = options.changed?.includes(pixel) === true
    const [red, green, blue] = changed ? (options.colour ?? [255, 0, 0]) : [10, 20, 30]
    rgb[pixel * 3] = red ?? 0
    rgb[pixel * 3 + 1] = green ?? 0
    rgb[pixel * 3 + 2] = blue ?? 0
  }
  return encodePng(options.width, options.height, rgb)
}

const changedPixel = (count: number, total: number): ReadonlyArray<number> =>
  Array.from({ length: count }, (_unused, index) => index * Math.floor(total / count) + 1)

describe('the screenshot writer', () => {
  it.effect('decodes a Chromium screenshot as committed, filters and all', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const bytes = yield* fs.readFile(path.join((yield* checkout).root, 'plugins', 'ai-accounts', 'artifacts', 'accounts-desktop-01-detected.png'))
      const decoded = yield* Effect.promise(() => decodeScreenshot(bytes))
      assert.isAbove(decoded.width, 1000)
      assert.isAbove(decoded.height, 500)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('decodes what it was given, so the comparison is over pixels and not bytes', async () => {
    const decoded = await decodeScreenshot(picture({ width: 3, height: 2 }))
    assert.strictEqual(decoded.width, 3)
    assert.strictEqual(decoded.height, 2)
    assert.deepStrictEqual([...decoded.pixels.subarray(0, 4)], [10, 20, 30, 255])
  })

  it('ignores a one-pixel change in a picture big enough for it to be noise', async () => {
    const verdict = await verdictFor(picture({ width: 40, height: 40 }), picture({ width: 40, height: 40, changed: [17] }))
    assert.isTrue(verdict.keep, JSON.stringify(verdict))
    assert.strictEqual(verdict.ratio, 1 / 1600)
  })

  it('writes a real change: ten percent of the pixels moved', async () => {
    const verdict = await verdictFor(picture({ width: 40, height: 40 }), picture({ width: 40, height: 40, changed: changedPixel(160, 1600) }))
    assert.isFalse(verdict.keep, JSON.stringify(verdict))
    assert.isTrue((verdict.ratio ?? 0) >= 0.001)
  })

  it('writes when the page changed size or the old file cannot be decoded', async () => {
    assert.isFalse((await verdictFor(picture({ width: 10, height: 10 }), picture({ width: 11, height: 10 }))).keep)
    assert.isFalse((await verdictFor(Uint8Array.from([1, 2, 3]), picture({ width: 10, height: 10 }))).keep)
    assert.isFalse((await verdictFor(undefined, picture({ width: 10, height: 10 }))).keep)
  })

  it('keeps a file it just wrote, byte for byte', async () => {
    const bytes = picture({ width: 10, height: 10 })
    const verdict = await verdictFor(bytes, bytes)
    assert.isTrue(verdict.keep)
    assert.strictEqual(verdict.reason, 'same-bytes')
  })

  it.effect('writes lossless WebP, ignores one pixel and rewrites a real change without touching legacy PNGs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-shot-' })
      const file = path.join(directory, 'view.png')
      const original = picture({ width: 40, height: 40 })
      yield* fs.writeFile(file, original)
      const output = path.join(directory, 'view.webp')
      assert.strictEqual(yield* writeScreenshot({ file, bytes: original }), 'rewritten view.webp (missing)')
      const webp = yield* fs.readFile(output)
      assert.strictEqual(new TextDecoder().decode(webp.slice(8, 16)), 'WEBPVP8L')
      assert.strictEqual((yield* Effect.promise(() => verdictFor(webp, original))).ratio, 0)
      const kept = yield* writeScreenshot({ file, bytes: picture({ width: 40, height: 40, changed: [17] }) })
      assert.match(kept, /^kept/u)
      assert.deepStrictEqual(yield* fs.readFile(output), webp)
      const rewritten = yield* writeScreenshot({ file, bytes: picture({ width: 40, height: 40, changed: changedPixel(160, 1600) }) })
      assert.match(rewritten, /^rewritten/u)
      assert.deepStrictEqual(yield* fs.readFile(file), original)
      const updated = yield* fs.readFile(output)
      assert.strictEqual((yield* Effect.promise(() => verdictFor(webp, updated))).ratio, 0.1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  /**
   * `verification/src/checks/web-screenshots.ts` runs the suite over a copy of the checkout with this switch on: it is a
   * drift check, not a refresh, so a screen that still matches its committed PNG is kept (no WebP appears), and a screen
   * that drifted is written as the new format for a person to commit.
   */
  it.effect('a drift check keeps an unchanged legacy PNG and writes the WebP only when it drifted', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-compare-' })
      const file = path.join(directory, 'view.png')
      const output = path.join(directory, 'view.webp')
      const original = picture({ width: 40, height: 40 })
      yield* fs.writeFile(file, original)
      const env = globalThis.process?.env
      const withCompare = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const previous = env?.[compareSwitch]
            if (env !== undefined) env[compareSwitch] = '1'
            return previous
          }),
          () => effect,
          previous =>
            Effect.sync(() => {
              if (env === undefined) return
              if (previous === undefined) delete env[compareSwitch]
              else env[compareSwitch] = previous
            }),
        )
      assert.strictEqual(yield* withCompare(writeScreenshot({ file, bytes: original })), 'kept view.webp (0.0000)')
      assert.isFalse(yield* fs.exists(output), 'a check that found no drift wrote nothing')
      yield* withCompare(writeScreenshot({ file, bytes: picture({ width: 40, height: 40, changed: changedPixel(160, 1600) }) })).pipe(
        Effect.tap(report => Effect.sync(() => assert.match(report, /^rewritten view\.webp \(0\.1000\)$/u))),
      )
      assert.isTrue(yield* fs.exists(output), 'a check that found drift wrote the new format')
      assert.deepStrictEqual(yield* fs.readFile(file), original, 'the legacy PNG is never rewritten')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
