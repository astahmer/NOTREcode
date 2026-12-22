import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ContentHash } from '../src/hash.ts'

/**
 * The 32-bit FNV-1a constants, in every spelling the copies used: the offset basis `0x811c9dc5` (also written
 * `2166136261` and `2_166_136_261`), the prime `0x01000193` (also `16777619` and `16_777_619`), and the second offset
 * basis the 64-bit pair starts from (`0x050c5d1f`). One file owns them; every other module calls `ContentHash`.
 */
const fnvMarker = /0x811c9dc5|2166136261|2_166_136_261|0x01000193|16777619|16_777_619|0x050c5d1f/iu

const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u

const hex32 = (hash: number) => (hash >>> 0).toString(16).padStart(8, '0')

const workspaceSources = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
  const files = (yield* fs.glob(['**/*', '!**/node_modules', '!**/dist', '!poc/*/.venv'], { root })).filter(file => sourceFile.test(file))

  assert.isAbove(files.length, 100, 'the scan reached the workspace sources')
  const read = (file: string) => fs.readFileString(path.join(root, file))
  return { files, read }
})

describe('ContentHash', () => {
  it('matches the published FNV-1a vectors', () => {
    assert.strictEqual(ContentHash.short(''), '811c9dc5')
    assert.strictEqual(ContentHash.short('a'), 'e40c292c')
    assert.strictEqual(ContentHash.short('foobar'), 'bf9cf968')
    // A character outside the BMP is two code units, and both are mixed in: the one semantics every call site shares.
    assert.strictEqual(ContentHash.short('€'), 'a93e2c4b')
    assert.strictEqual(hex32(ContentHash.of('ab', 0x050c5d1f)), '439c2f28')
  })

  it('pads a hash to eight digits and pairs two bases into 64 bits', () => {
    assert.strictEqual(hex32(0), '00000000')
    assert.strictEqual(ContentHash.short('a'), 'e40c292c')
    assert.strictEqual(ContentHash.long('foobar'), `${hex32(ContentHash.of('foobar'))}${hex32(ContentHash.of('foobar', 0x050c5d1f))}`)
    assert.lengthOf(ContentHash.long(''), 16)
  })

  it.layer(NodeServices.layer)(it => {
    it.effect('is written once: every other module imports it', () =>
      Effect.gen(function* () {
        const sources = yield* workspaceSources
        const found = yield* Effect.forEach(
          // The test names the constants itself, and `hash.ts` is the one home they are allowed in.
          sources.files.filter(file => file !== 'packages/kernel/test/hash.test.ts' && file !== 'packages/kernel/src/hash.ts'),
          file => Effect.map(sources.read(file), text => (fnvMarker.test(text) ? [file] : [])),
          { concurrency: 32 },
        )
        assert.deepStrictEqual(found.flat(), [])
      }),
    )
  })
})
