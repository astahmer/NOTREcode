import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { Effect } from 'effect'
import { artifactsKernel, scratch } from './harness.ts'

describe('page and diagram cards (artifacts.put tool rows)', () => {
  it.live('is contributed under each artifacts.put tool row as an Effect UI island (drawn in render-card.effect.test.ts)', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [uiHostPlugin()] })
      const entries = yield* kernel.invoke(uiContributions, { slot: 'timeline.card:artifacts.put' })
      assert.deepStrictEqual(
        entries.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
        [['artifacts.render-card', { _tag: 'Island', module: '@notrecode/artifacts/ui/render-card' }]],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('cards: false contributes nothing', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [uiHostPlugin()], artifacts: { cards: false } })
      assert.deepStrictEqual(yield* kernel.invoke(uiContributions, { slot: 'timeline.card:artifacts.put' }), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
