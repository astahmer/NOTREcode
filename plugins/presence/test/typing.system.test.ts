import { assert, describe, it } from '@effect/vitest'
import { desktop, platform, servedSession, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'

/**
 * Who is typing on the real app (plan §8.1, §8.2.3): one real `notre serve` with presence on, a two-second typing
 * window and a one-second heartbeat. The teammate types in the composer of a thread the owner shared with her (no draft
 * shared yet); the owner, on that thread, reads "mate is typing…" above her composer, and on her thread list the
 * teammate's row face wears the typing dot. A few seconds of quiet takes both away; typing again and sending ends it at
 * once. The teammate never reads herself.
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

const openThread = (page: Page, threadId: string) =>
  Effect.gen(function* () {
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'attached' })
  })

describe('web: who is typing', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the owner reads the teammate typing above her composer and on the thread's row, until a pause or a send",
      () =>
        Effect.gen(function* () {
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000, typingMillis: 2_000 } } },
          })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const shared = decode(yield* call('owner', 'threads.create', { title: 'Pairing notes' }))
          yield* call('owner', 'threads.share', { thread: shared.id, with: 'mate' })

          const owner = yield* open(desktop, 'owner')
          yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(owner)
          yield* openThread(owner, shared.id)

          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* openThread(mate, shared.id)
          const composer = mate.locator(`[data-thread-panel="${shared.id}"] notre-composer-editor:visible`).first()
          yield* Effect.promise(() => composer.click())
          yield* Effect.promise(() => composer.pressSequentially('Shall we', { delay: 40 }))

          const line = owner.locator(`[data-thread-panel="${shared.id}"] [data-presence="typing"]`)
          yield* waitStep({ page: owner, step: 'the typing line above the composer', locator: line, state: 'visible', timeout: 15_000 })
          assert.match(yield* Effect.promise(() => line.innerText()), /is typing…/u)
          const dot = owner.locator(`#threads li[data-thread="${shared.id}"] [data-presence="row"] [data-watcher="mate"][data-typing="on"]`)
          yield* waitStep({ page: owner, step: "the typing dot on the teammate's row face", locator: dot, state: 'visible', timeout: 15_000 })
          assert.strictEqual(
            yield* Effect.promise(() => mate.locator(`[data-thread-panel="${shared.id}"] [data-presence="typing"]`).count()),
            0,
            'the teammate never reads herself typing',
          )

          // A pause past the two-second window: the line and the dot go on their own.
          yield* waitStep({ page: owner, step: 'the line gone after a pause', locator: line, state: 'detached', timeout: 15_000 })
          yield* waitStep({ page: owner, step: 'the dot gone after a pause', locator: dot, state: 'detached', timeout: 15_000 })

          // Typing again, then sending: it ends at once, well inside the window.
          yield* Effect.promise(() => composer.pressSequentially(' pair?', { delay: 40 }))
          yield* waitStep({ page: owner, step: 'the typing line again', locator: line, state: 'visible', timeout: 15_000 })
          yield* Effect.promise(() => composer.press('Enter'))
          yield* waitStep({ page: owner, step: 'the line gone on send', locator: line, state: 'detached', timeout: 1_500 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, two Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
