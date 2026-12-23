import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, liveTimeout, openLiveSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A message sent into a run parked on an approval (a steer) splits that run's rows in the timeline. Each part used to
 * end with its own turn footer, and the footer slot (`timeline.turn.footer`, keyed by run) was drawn twice: Foldkit
 * threw `duplicate h.submodel slotId`, the page showed "Application crash" and the conversation unmounted. The run now
 * gets one footer, after its last step.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const script = JSON.stringify([{ text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] }, { text: ['Saved.'] }])

describe('web: steering a turn parked on an approval', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a steer into a parked turn, then the approval: the run resumes and draws one footer, with no crash',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(script)
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')
          yield* fill(page, '#message-draft', 'One more thing')
          // Alt+Enter steers the running turn (Enter would queue it for after the turn).
          yield* press(page, '#message-draft', 'Alt+Enter')
          yield* seeText(page, '#messages', 'One more thing')
          yield* Effect.promise(() => page.getByRole('button', { name: 'Allow once', exact: true }).click())
          yield* seeText(page, '#messages', 'Saved.')
          yield* seeAttached(page, '#run-state[data-state="completed"]')
          assert.isAtMost(yield* Effect.promise(() => page.locator('[data-part="turn-footer"]').count()), 1, 'one footer for the one run')
          assert.deepStrictEqual(pageErrors, [], 'no page errors (the duplicate slotId crash)')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
