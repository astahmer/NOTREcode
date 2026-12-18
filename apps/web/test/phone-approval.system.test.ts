import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * A phone's approval, from the coding-agent phone apps (owner, 2026-12-16): Reject and Allow once side by side under one
 * thumb with Allow for this thread under them (Orca); the back-to-newest arrow says what waits below while the run is
 * live (t3code's status pill); the turn arrows sit over the composer, out of the first message's words, and only while
 * the reader is back in the history.
 *
 * Red-first: before the change the three answers stood one over the other, the arrow said nothing, and the turn arrows
 * floated under the top bar at the newest message.
 */
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** A long first answer, so the timeline scrolls; the turn then parks on the demo tool's approval. */
const longAnswer = ['Writing.', ...Array.from({ length: 40 }, (_, line) => `\n\nLine ${line + 1} of a long answer that fills the column.`)]
const script = JSON.stringify([{ text: ['First answer.'] }, { text: longAnswer, toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }])

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    if (found === null) throw new Error(`${selector} is not on screen`)
    return found
  })

describe('the approval on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'puts Reject and Allow once under one thumb, names the wait on the back-to-newest pill and keeps the turn arrows off the words',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(script)
          const page = yield* open(phone)
          yield* fill(page, '#message-draft', 'Plan the note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'First answer.')
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')

          // Reject and Allow once share a row, each about half the card; Allow for this thread spans the row under them.
          const reject = yield* box(page, '#approval #reject')
          const approve = yield* box(page, '#approval #approve')
          const thread = yield* box(page, '#approval #approve-thread')
          assert.approximately(reject.y, approve.y, 1, 'Reject and Allow once share a row')
          assert.isBelow(reject.x, approve.x, 'Reject first, then Allow once')
          assert.isAtLeast(reject.width, 120, 'each answer is half the card, not a small button')
          assert.isAtLeast(approve.height, 44, 'a 44 px target')
          assert.isAbove(thread.y, approve.y + approve.height - 1, 'Allow for this thread sits under them')
          assert.isAtLeast(thread.width, reject.width + approve.width, 'and spans the row')

          // At the newest message the turn arrows are not drawn over the card's answers.
          assert.isFalse(
            yield* Effect.promise(() => page.locator('[data-notre-component="TurnRail"] button').first().isVisible()),
            'no turn arrows at the newest message',
          )

          // Back in the history, the arrow names the wait below and the turn arrows sit over the composer.
          yield* Effect.promise(() => page.locator('[id$="thread-scroll"]').evaluate(node => node.scrollBy(0, -900)))
          yield* seeVisible(page, '[id$="to-bottom"][data-status="waitingApproval"]', 10_000)
          yield* seeText(page, '[id$="to-bottom"]', 'Needs your approval')
          const composer = yield* box(page, '#composer-card, [id$="composer-card"]')
          const rail = yield* box(page, '[data-notre-component="TurnRail"] button:visible')
          assert.isAbove(rail.y, 300, 'the turn arrows sit low, by the thumb, not under the top bar')
          assert.isBelow(rail.y + rail.height, composer.y, 'and above the composer')
          yield* Effect.promise(() => page.locator('[id$="to-bottom"]').click())
          yield* seeVisible(page, '#approval #approve')

          // Orca's deny with words: the reason typed under the answers goes with Reject, and the run records it.
          yield* fill(page, '#approval [id$="reject-reason"]', 'Use the staging bucket first')
          yield* seeText(page, '#approval #reject', 'Reject with reason')
          yield* Effect.promise(() => page.locator('#approval #reject').click())
          yield* Effect.promise(() => page.locator('#approval').waitFor({ state: 'detached', timeout: 30_000 }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, one Chromium and two turns.
      120_000,
    )
  })
})
