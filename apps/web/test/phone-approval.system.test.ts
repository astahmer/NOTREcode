import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { fill, phone, platform, press, seeText } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A phone's approval, denied with words (Orca; owner, 2026-12-16): the reason typed under the answers goes with Reject,
 * and the turn goes on. Where the answers, the back-to-newest pill and the turn arrows sit is `card-boxes`'.
 */
const reason = 'Use the staging bucket first'
const script = JSON.stringify([{ text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }, { text: ['Not written.'] }])

const Threads = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) })

describe('the approval on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'sends the reason typed under the answers with Reject',
      () =>
        Effect.gen(function* () {
          const { invoke, open, pageErrors } = yield* openLiveSession(script)
          const page = yield* open(phone)
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')
          const bounds = yield* Effect.promise(() =>
            page.locator('#approval').evaluate(card => {
              const body = card.querySelector('[data-part="approval-body"]')
              const copy = body?.firstElementChild
              if (!body || !copy) throw new Error('Expected the approval copy')
              const reasonLine = document.createElement('p')
              reasonLine.textContent = 'long-path-segment'.repeat(20)
              copy.append(reasonLine)
              try {
                const { left, right } = card.getBoundingClientRect()
                return { left, right, overflow: Math.max(card.scrollWidth - card.clientWidth, body.scrollWidth - body.clientWidth) }
              } finally {
                reasonLine.remove()
              }
            }),
          )
          assert.isAtLeast(bounds.left, 0)
          assert.isAtMost(bounds.right, phone.width)
          assert.equal(bounds.overflow, 0, 'long approval text wraps inside the card')
          yield* fill(page, '#approval [id$="reject-reason"]', reason)
          yield* seeText(page, '#approval #reject', 'Reject with reason')
          yield* Effect.promise(() => page.locator('#approval #reject').click())
          yield* Effect.promise(() => page.locator('#approval').waitFor({ state: 'detached', timeout: 30_000 }))
          yield* seeText(page, '#messages', 'Not written.')
          const thread = Schema.decodeUnknownSync(Threads)(yield* invoke('threads.list', {})).threads[0]?.id ?? ''
          const messages = JSON.stringify(yield* invoke('messages.list', { thread }))
          assert.include(messages, `the user rejected demo.write: ${reason}`, 'the agent reads the typed words')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
