import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M11 on the real app: who else is on a thread, on its row in the thread list (D20, D42). One real
 * `notre serve` (a scratch home, the run's shared bundle) with presence on and a one-second heartbeat. The teammate reads
 * a thread the owner shared with her; the owner's thread list, at 1280 and 390 px, draws her circle on that thread's row
 * and on no other, named for a screen reader, and the circle goes once she closes her page.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/rows-{desktop,phone}-01-mate-here.webp`.
 */

const CreatedThread = Schema.Struct({ id: Schema.String })

/** The page is signed in and live. */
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

describe('web: who is on a thread row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the owner sees the teammate's avatar on the row of the thread she reads, and on no other, at 1280 and 390 px",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Off in the shipped profile (fdd717fa76f6); a one-second heartbeat, so a row hears a reader arrive and leave within the waits.
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const shared = decode(yield* call('owner', 'threads.create', { title: 'Pairing notes' }))
          const quiet = decode(yield* call('owner', 'threads.create', { title: 'Nobody here' }))
          yield* call('owner', 'threads.share', { thread: shared.id, with: 'mate' })

          // The teammate reads the shared thread: her header heartbeats a lease there.
          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* openThread(mate, desktop, shared.id)

          const onRow = (threadId: string) => `#threads li[data-thread="${threadId}"] [data-presence="row"]`
          for (const viewport of bothViewports) {
            const owner = yield* open(viewport, `owner ${viewport.name}`)
            yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
            yield* connected(owner)
            if (viewport.touch === true) yield* openThreads(owner, viewport)
            yield* showRow(owner, shared.id)
            const face = owner.locator(`${onRow(shared.id)} [data-watcher="mate"]`)
            yield* waitStep({ page: owner, step: `the teammate on the shared row (${viewport.name})`, locator: face, state: 'visible' })
            assert.strictEqual(yield* Effect.promise(() => face.getAttribute('data-shape')), 'circle', 'a person is a circle')
            assert.include(yield* Effect.promise(() => owner.locator(onRow(shared.id)).getAttribute('aria-label')), 'mate', 'the row names who is here')
            const box = yield* Effect.promise(() => face.boundingBox())
            assert.isAtMost(box?.height ?? 99, 20, 'a row avatar is smaller than the header one: the row is the quietest place')
            yield* showRow(owner, quiet.id)
            assert.strictEqual(yield* Effect.promise(() => owner.locator(onRow(quiet.id)).count()), 0, 'a thread nobody else reads draws no one')
            yield* shoot(owner, `rows-${viewport.name}-01-mate-here.png`)
            if (viewport.touch === true) {
              const overflow = yield* Effect.promise(() =>
                owner.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
              )
              assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways at 390 px')
            }
          }

          // She closes her page: it leaves, and every row the owner draws lets her go.
          yield* Effect.promise(() => mate.close({ runBeforeUnload: true }))
          const owner = yield* open(desktop, 'owner after')
          yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(owner)
          yield* showRow(owner, shared.id)
          yield* waitStep({ page: owner, step: 'the teammate gone from the row', locator: owner.locator(onRow(shared.id)), state: 'detached', timeout: 30_000 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, four Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
