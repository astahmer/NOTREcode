import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Fiber, Path, Schema } from 'effect'

/**
 * Who is typing on the real app (plan §8.1, §8.2.3): one real `notre serve` with presence on, a two-second typing
 * window and a one-second heartbeat. The teammate types in the composer of a thread the owner shared with her (no draft
 * shared yet); the owner, on that thread, reads "mate is typing…" above her composer, and on her thread list the
 * teammate's row face wears the typing dot. A few seconds of quiet takes both away; typing again and sending ends it at
 * once, Enter or the Send button alike. The teammate never reads herself. The owner reads it at 1280 and 390 px.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/typing-{desktop,phone}-01-mate-typing.png`.
 */

const CreatedThread = Schema.Struct({ id: Schema.String })

const connected = (page: Page) =>
  waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })

/** A thread nothing was sent in yet waits in the closed "Empty drafts" group: one press opens the group. */
const showRow = (page: Page, threadId: string) =>
  Effect.promise(async () => {
    const row = page.locator(`#threads li[data-thread="${threadId}"]`)
    const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
    await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
    if ((await row.count()) === 0) await folded.click()
    await row.waitFor({ state: 'attached', timeout: 30_000 })
  })

const openThread = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

describe('web: who is typing', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the owner reads the teammate typing above her composer and on the thread's row, at 1280 and 390 px, until a pause or a send",
      () =>
        Effect.gen(function* () {
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000, typingMillis: 2_000 } } },
          })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const shared = decode(yield* call('owner', 'threads.create', { title: 'Pairing notes' }))
          yield* call('owner', 'threads.share', { thread: shared.id, with: 'mate' })

          const path = yield* Path.Path
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const owners = []
          for (const viewport of bothViewports) {
            const page = yield* open(viewport, `owner ${viewport.name}`)
            yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink('owner'))))
            yield* connected(page)
            yield* openThread(page, viewport, shared.id)
            owners.push({ viewport, page })
          }

          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* openThread(mate, desktop, shared.id)
          const composer = mate.locator(`[data-thread-panel="${shared.id}"] notre-composer-editor:visible`).first()
          yield* Effect.promise(() => composer.click())
          // Slow typing, about six seconds: each owner page is read and shot while the beat renews, not as it lapses.
          const typing = yield* Effect.forkChild(Effect.promise(() => composer.pressSequentially('Shall we pair on the notes', { delay: 220 })))

          const lineOn = (page: Page) => page.locator(`[data-thread-panel="${shared.id}"] [data-presence="typing"]`)
          for (const { viewport, page } of owners) {
            const line = lineOn(page)
            yield* waitStep({ page, step: `the typing line above the composer (${viewport.name})`, locator: line, state: 'visible', timeout: 15_000 })
            assert.match(yield* Effect.promise(() => line.innerText()), /mate is typing…/u)
            if (viewport.touch === true) {
              const overflow = yield* Effect.promise(() =>
                page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            } else {
              // At 1280 px the thread list stays beside the panel: the teammate's row face wears the dot.
              const dot = page.locator(`#threads li[data-thread="${shared.id}"] [data-presence="row"] [data-watcher="mate"][data-typing="on"]`)
              yield* waitStep({ page, step: "the typing dot on the teammate's row face", locator: dot, state: 'visible', timeout: 15_000 })
              assert.strictEqual(yield* Effect.promise(() => dot.getAttribute('data-shape')), 'circle', 'a typist is a person: a circle')
            }
            yield* shoot(page, `typing-${viewport.name}-01-mate-typing.png`)
          }
          assert.strictEqual(yield* Effect.promise(() => lineOn(mate).count()), 0, 'the teammate never reads herself typing')
          yield* Fiber.join(typing)

          // A pause past the two-second window: the line and the dot go on their own.
          const owner = owners[0]?.page ?? mate
          const line = lineOn(owner)
          const dot = owner.locator(`#threads li[data-thread="${shared.id}"] [data-presence="row"] [data-watcher="mate"][data-typing="on"]`)
          yield* waitStep({ page: owner, step: 'the line gone after a pause', locator: line, state: 'detached', timeout: 15_000 })
          yield* waitStep({ page: owner, step: 'the dot gone after a pause', locator: dot, state: 'detached', timeout: 15_000 })

          // Typing again, then sending with Enter: it ends at once, well inside the window.
          yield* Effect.promise(() => composer.pressSequentially(' today?', { delay: 40 }))
          yield* waitStep({ page: owner, step: 'the typing line again', locator: line, state: 'visible', timeout: 15_000 })
          yield* Effect.promise(() => composer.press('Enter'))
          yield* waitStep({ page: owner, step: 'the line gone on Enter', locator: line, state: 'detached', timeout: 1_500 })

          // And with the composer's seat button (Send, or Queue or Steer while a turn runs), which is no form submit: the
          // emptied field ends it as fast.
          yield* Effect.promise(() => composer.pressSequentially('One more thing', { delay: 40 }))
          yield* waitStep({ page: owner, step: 'the typing line once more', locator: line, state: 'visible', timeout: 15_000 })
          yield* Effect.promise(() => mate.locator(`[data-thread-panel="${shared.id}"] [data-part="composer-seat"] button:visible`).first().click())
          yield* waitStep({ page: owner, step: 'the line gone on the seat button', locator: line, state: 'detached', timeout: 1_500 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, three Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
