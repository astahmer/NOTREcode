// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { lookValue, pageLooks, wearPageLooks } from '../src/page-looks.ts'

const attribute = (name: string) => document.documentElement.getAttribute(name)

describe('the page looks (web.contextPlacement, web.replyMeta, web.workSummary)', () => {
  it.effect('wears each setting as its root attribute, in the order of the list', () =>
    Effect.gen(function* () {
      yield* wearPageLooks(['card', 'hidden', 'actions'])
      assert.strictEqual(attribute('data-context-placement'), 'card')
      assert.strictEqual(attribute('data-reply-meta'), 'hidden')
      assert.strictEqual(attribute('data-work-summary'), 'actions')
      yield* wearPageLooks(['column', 'shown', 'counts'])
      assert.strictEqual(attribute('data-context-placement'), 'column')
      assert.strictEqual(attribute('data-work-summary'), 'counts')
    }),
  )

  it.effect('an unset setting or a value the look does not name wears today’s look, the first value', () =>
    Effect.gen(function* () {
      yield* wearPageLooks([undefined, 'loud', 3])
      assert.strictEqual(attribute('data-context-placement'), 'column')
      assert.strictEqual(attribute('data-reply-meta'), 'shown')
      assert.strictEqual(attribute('data-work-summary'), 'counts')
      for (const look of pageLooks) assert.strictEqual(lookValue(look, null), look.values[0])
    }),
  )
})
