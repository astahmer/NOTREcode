import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { hoverIntent } from '../src/hover-intent.ts'

describe('hover intent', () => {
  it.effect('a rest opens the card only once its chunk is in, so the sidebar and status bar load it on first hover', () =>
    Effect.gen(function* () {
      assert.isUndefined(hoverIntent.previewCard(), 'nothing loads the card before a rest')
      const [rest] = hoverIntent.subscriptions({
        key: 'row',
        state: hoverIntent.pointed(hoverIntent.idle, 't1'),
        rested: id => id,
        closed: () => '',
        restMillis: 0,
      })
      assert.isNotFalse(rest)
      const rested = yield* Stream.runCollect(rest.stream)
      assert.deepStrictEqual(rested, ['t1'])
      assert.isDefined(hoverIntent.previewCard(), 'the rested card can draw')
    }),
  )
})
