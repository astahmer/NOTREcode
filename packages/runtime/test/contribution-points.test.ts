import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Layer, Schema } from 'effect'
import { local } from '../src/index.ts'
import { environment, platform, scratch } from './harness.ts'

const BlocksListing = Schema.Struct({ blocks: Schema.Array(Schema.Struct({ id: Schema.String })) })

/**
 * Compositions imports no package that offers it a block: the runtime collects each carried entry's `offers` before any
 * setup, so `external-hooks/command` is there while external-hooks itself stays off, as it was when compositions imported it.
 */
describe('contribution points', () => {
  it.live('hands compositions the blocks other entries offer, enabled or not', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const listed = yield* Effect.flatMap(Kernel, kernel => kernel.invokeEncoded('compositions.blocks', {})).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(BlocksListing)),
        Effect.provide(local({ project: dirs.project, pluginLoad: 'off' }).pipe(Layer.provide(environment({ NOTRECODE_HOME: dirs.home })))),
      )
      assert.deepStrictEqual(
        listed.blocks.map(block => block.id),
        ['compositions/deny', 'compositions/ask', 'external-hooks/command'],
      )
    }).pipe(Effect.provide(platform)),
  )
})
