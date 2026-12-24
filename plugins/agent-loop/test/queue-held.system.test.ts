import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, liveTimeout, openLiveSession, platform, press, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The queue behind a failed turn on the real app: a message waits while the turn works, the turn fails on its account's
 * limit, and the strip above the composer says that the queue waits and why, with Send now beside it. Nothing goes out
 * until the person presses it. On a phone the reason wraps and Send now keeps its 44 px.
 *
 * Screenshots under `plugins/agent-loop/artifacts/queue-held/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify(
  viewports.flatMap(viewport => [
    { match: `Write on ${viewport.name}`, toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] },
    { match: `Write on ${viewport.name}`, fail: 'quota' },
    // A `match` reads the thread's first message, on its later turns too.
    { match: `Write on ${viewport.name}`, text: ['Sent after the limit.'] },
  ]),
)

describe('web: the queue says why it waits after a failed turn', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'holds the waiting message after a spent limit, names the reason, and Send now sends it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const { open, paths, pageErrors } = yield* openLiveSession(script, { artifacts: path.resolve(import.meta.dirname, '..', 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'queue-held'), { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Write on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')
            yield* fill(page, '#message-draft', `Then this on ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeVisible(page, `[data-queued]:has-text("Then this on ${viewport.name}")`, 10_000)

            yield* Effect.promise(() => page.locator('#approval #approve').first().click())
            yield* seeVisible(page, '#run-failure', 30_000)
            yield* seeText(page, '[data-part="queue-paused"]', 'Queue paused after the turn failed: scripted quota is exhausted')
            yield* seeVisible(page, `[data-queued]:has-text("Then this on ${viewport.name}")`, 10_000)
            const strip = page.locator('[data-part="queue-paused"]')
            const send = strip.getByRole('button', { name: 'Send now' })
            const box = yield* Effect.promise(() => send.boundingBox())
            assert.isNotNull(box, 'Send now is on the strip')
            if (viewport.touch === true) assert.isAtLeast(box.height, 44, 'a thumb reaches Send now')
            assert.isAtMost(box.x + box.width, viewport.width, 'the reason leaves Send now on the screen')
            yield* paths.shoot(page, `queue-held/${viewport.name}-01-limit.png`)

            yield* Effect.promise(() => send.click())
            yield* seeText(page, '#messages', 'Sent after the limit.')
            yield* seeGone(page, '[data-part="queue-paused"]')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the server, then per viewport a turn that fails and one that answers.
      liveTimeout,
    )
  })
})
