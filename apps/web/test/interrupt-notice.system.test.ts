import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fill, platform, press, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Who stopped a turn (watchtower gap 6, Claude Code's `Interrupt` event): a person presses Stop on a turn parked on an
 * approval, and the timeline draws "Stopped by <who>" where the turn ended, at 1280 and 390 px. The row is the
 * `agent.interrupt` notice the agent loop posts from the run journal, so a deadline, a parent run or the budget guard
 * reads the same way. `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/interrupt-notice-{desktop,phone}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** Each viewport's turn parks on the `demo_write` approval, the one a person then stops. */
const script = JSON.stringify(
  viewports.map(() => ({ match: 'Write the note', text: ['Writing the note.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] })),
)

describe('web: a stopped turn says who stopped it', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Stop on a parked turn draws a "Stopped by" notice in the timeline at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openLiveSession(script)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Write the note (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#run-state[data-state="waitingApproval"]', 'Needs approval')
            yield* Effect.promise(() => page.locator('#interrupt').click())
            yield* seeText(page, '#messages', 'Stopped by you')
            yield* paths.shoot(page, `interrupt-notice-${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
