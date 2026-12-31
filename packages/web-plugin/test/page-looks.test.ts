// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { lookValue, pageLooks, wearPageLooks } from '../src/page-looks.ts'

const attribute = (name: string) => document.documentElement.getAttribute(name)

describe('the page looks (web.contextPlacement, web.replyMeta, web.workSummary, web.composerStart, web.settingsFrame)', () => {
  it.effect('wears each setting as its root attribute, in the order of the list', () =>
    Effect.gen(function* () {
      yield* wearPageLooks(['card', 'hidden', 'actions', 'clip', 'wide'])
      assert.strictEqual(attribute('data-context-placement'), 'card')
      assert.strictEqual(attribute('data-reply-meta'), 'hidden')
      assert.strictEqual(attribute('data-work-summary'), 'actions')
      assert.strictEqual(attribute('data-composer-start'), 'clip')
      assert.strictEqual(attribute('data-settings-frame'), 'wide')
      yield* wearPageLooks(['column', 'shown', 'counts', 'plus'])
      assert.strictEqual(attribute('data-context-placement'), 'column')
      assert.strictEqual(attribute('data-work-summary'), 'counts')
    }),
  )

  it.effect('wears every look’s second value when the pack picks it, top bars through terminal chrome', () =>
    Effect.gen(function* () {
      yield* wearPageLooks(pageLooks.map(look => look.values[1]))
      for (const look of pageLooks) assert.strictEqual(attribute(look.attribute), look.values[1], look.key)
      assert.strictEqual(attribute('data-top-bars'), 'open')
      assert.strictEqual(attribute('data-thread-start'), 'top')
      assert.strictEqual(attribute('data-work-row'), 'ruled')
      assert.strictEqual(attribute('data-settings-rows'), 'bare')
      assert.strictEqual(attribute('data-settings-controls'), 'switches')
      assert.strictEqual(attribute('data-start-heading'), 'regular')
      assert.strictEqual(attribute('data-terminal-chrome'), 'floating')
    }),
  )

  it.effect('an unset setting or a value the look does not name wears today’s look, the first value', () =>
    Effect.gen(function* () {
      yield* wearPageLooks([undefined, 'loud', 3])
      assert.strictEqual(attribute('data-context-placement'), 'column')
      assert.strictEqual(attribute('data-reply-meta'), 'shown')
      assert.strictEqual(attribute('data-work-summary'), 'counts')
      assert.strictEqual(attribute('data-composer-start'), 'plus')
      for (const look of pageLooks) assert.strictEqual(lookValue(look, undefined), look.values[0])
    }),
  )
})
