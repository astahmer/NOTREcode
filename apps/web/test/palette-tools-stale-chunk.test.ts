import { assert, describe, it } from '@effect/vitest'
import { ChunkLoadFailed } from '@notrecode/web-plugin/chunk-load'
import { Effect, Exit } from 'effect'
import { spentTries } from './fixtures/spent-tries.ts'
import { loadPaletteToolsFrom } from '../src/web/views/palette-tools.ts'

/**
 * A build replaced under an open page: a file chip's Open in Files asked for the palette's tools body and its chunk
 * answered 404 (owner 2026-12-18, `/Shell failed in subscription TypeError: Failed to fetch dynamically imported module:
 * …/assets/palette-tools-body-DY6C_3es.js`), which killed the window.
 *
 * Red-first: the rejected import was read through `Effect.promise`, a defect no caller catches.
 */

const stale = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module: http://127.0.0.1:7340/assets/palette-tools-body-DY6C_3es.js'))

describe('the palette tools body whose chunk is gone after a rebuild', () => {
  it.effect('fails as a reload the palette shows, not as a defect', () =>
    Effect.gen(function* () {
      const exit = yield* spentTries(Effect.exit(loadPaletteToolsFrom(stale)))
      assert.isTrue(Exit.isFailure(exit))
      const failure = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
      assert.strictEqual(failure?._tag, 'Fail')
      assert.instanceOf(failure?._tag === 'Fail' ? failure.error : undefined, ChunkLoadFailed)
    }),
  )
})
