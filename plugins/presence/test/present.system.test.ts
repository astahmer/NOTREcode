import { assert, describe, it } from '@effect/vitest'
import { desktop, platform, servedSession, shootInto, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M12 on the real app: Present (spotlight). One real `notre serve` (a scratch home, the run's shared bundle)
 * with presence on and a one-second heartbeat. Sam (the owner) shares two threads with Lee (a guest) and presses Present
 * in the header's people list; Lee's header offers "… is presenting · Follow / Ignore", never forcing it (D7). Lee
 * presses Follow, and when Sam opens the second thread Lee is taken there (`presence.whereabouts`). Sam's Escape ends it.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/present-desktop-0{1-banner,2-following-across}.png`.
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

const openThread = (page: Page, threadId: string) =>
  Effect.gen(function* () {
    yield* showRow(page, threadId)
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'visible' })
  })

describe('web: present (spotlight)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "Lee accepts Sam's banner and follows Sam across two threads; Sam's Escape ends it",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Off in the shipped profile; a one-second heartbeat, so a banner comes and goes within the waits.
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const first = decode(yield* call('owner', 'threads.create', { title: 'Release plan' }))
          const second = decode(yield* call('owner', 'threads.create', { title: 'Release notes' }))
          // Lee can read both threads: a thread the follower cannot read is never named, so the follow would stop there.
          yield* call('owner', 'threads.share', { thread: first.id, with: 'mate' })
          yield* call('owner', 'threads.share', { thread: second.id, with: 'mate' })

          const sam = yield* open(desktop, 'sam')
          yield* Effect.promise(async () => sam.goto(await Effect.runPromise(loginLink('owner'))))
          yield* connected(sam)
          yield* openThread(sam, first.id)
          const lee = yield* open(desktop, 'lee')
          yield* Effect.promise(async () => lee.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(lee)
          yield* openThread(lee, first.id)

          // Sam presses Present in the header's people list.
          yield* waitStep({ page: sam, step: 'the watching chip', locator: sam.locator('#presence-chip'), state: 'visible', timeout: 30_000 })
          yield* Effect.promise(() => sam.locator('#presence-chip').click())
          yield* Effect.promise(() => sam.locator('[data-part="present"]').click())
          const presenting = sam.locator('[data-presence="presenting-self"]')
          yield* waitStep({ page: sam, step: 'Presenting · Stop', locator: presenting, state: 'visible' })
          assert.include(yield* Effect.promise(() => presenting.innerText()), 'Presenting')

          // Lee is offered, never made, to follow: the banner names Sam in Sam's colour, and Lee's page stays put.
          const banner = lee.locator('[data-presence="presenting"]')
          yield* waitStep({ page: lee, step: "Sam's banner", locator: banner, state: 'visible', timeout: 30_000 })
          assert.include(yield* Effect.promise(() => banner.innerText()), 'is presenting')
          assert.strictEqual(yield* Effect.promise(() => banner.getAttribute('role')), 'status')
          assert.strictEqual(yield* Effect.promise(() => lee.locator('#follow-frame').count()), 0, 'nobody is made to follow (D7)')
          yield* shoot(lee, 'present-desktop-01-banner.png')

          // Lee accepts: the existing follow starts, and the banner goes.
          yield* Effect.promise(() => banner.locator('[data-part="present-follow"]').click())
          yield* waitStep({ page: lee, step: 'the follow frame', locator: lee.locator('#follow-frame'), state: 'visible', timeout: 30_000 })
          yield* waitStep({ page: lee, step: 'the banner gone once following', locator: banner, state: 'detached' })

          // Sam opens the second thread: still presenting there, and Lee is taken along.
          yield* openThread(sam, second.id)
          yield* waitStep({ page: sam, step: 'presenting on the second thread', locator: presenting, state: 'visible', timeout: 30_000 })
          yield* waitStep({
            page: lee,
            step: "Lee on Sam's second thread",
            locator: lee.locator(`[data-thread-panel="${second.id}"]`),
            state: 'visible',
            timeout: 30_000,
          })
          yield* waitStep({ page: lee, step: 'still following', locator: lee.locator('#follow-frame'), state: 'visible' })
          yield* shoot(lee, 'present-desktop-02-following-across.png')

          // Back to the first thread: Lee follows again.
          yield* openThread(sam, first.id)
          yield* waitStep({
            page: lee,
            step: "Lee back on Sam's first thread",
            locator: lee.locator(`[data-thread-panel="${first.id}"]`),
            state: 'visible',
            timeout: 30_000,
          })

          // Lee's own Escape ends Lee's follow, never Sam's presentation: the banner offers it again.
          yield* Effect.promise(() => lee.keyboard.press('Escape'))
          yield* waitStep({ page: lee, step: 'the follow ended', locator: lee.locator('#follow-frame'), state: 'detached', timeout: 30_000 })
          yield* waitStep({ page: lee, step: "Sam's banner again", locator: banner, state: 'visible', timeout: 30_000 })

          // Sam's Escape ends presenting, for Sam's header and everyone's banner.
          yield* Effect.promise(() => sam.keyboard.press('Escape'))
          yield* waitStep({ page: sam, step: 'presenting ended', locator: presenting, state: 'detached', timeout: 30_000 })
          yield* waitStep({ page: lee, step: 'no banner once Sam stopped', locator: banner, state: 'detached', timeout: 30_000 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, two Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
