import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M12 on the real app: Present (spotlight). One real `notre serve` (a scratch home, the run's shared bundle)
 * with presence on and a one-second heartbeat. Sam (the owner) shares two threads with Lee (a guest) and presses Present
 * in the header's people list. A 32 px bar under the header (never over the composer) reads "Presenting · N following"
 * with a Stop for Sam, and "Sam is presenting · Follow / Ignore" for Lee, at 1280 and 390 px, never forcing it (D7);
 * after 8 s it shrinks to a chip in the header. Lee presses Follow, and when Sam opens the second thread Lee is taken
 * there (`presence.whereabouts`). Lee's Escape ends only Lee's follow; Sam's Stop ends the presentation for everyone, and
 * whoever still followed Sam stops following (Figma).
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/present-{desktop,phone}-0….png`.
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
    yield* waitStep({ page, step: 'the thread panel', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'visible' })
  })

/** The bar under the header for one role. */
const barOf = (page: Page, role: 'viewer' | 'presenter') => page.locator(`[data-presence="present-bar"][data-role="${role}"]:visible`)
/** The bar, or the header chip it shrank to after 8 s: either way the same moves are in sight. */
const presentOf = (page: Page, role: 'viewer' | 'presenter') =>
  barOf(page, role)
    .or(page.locator(`[data-presence="present-chip"][data-role="${role}"]:visible`))
    .first()

const boxOf = (page: Page, role: 'viewer' | 'presenter') =>
  Effect.promise(async () => {
    const box = await barOf(page, role).boundingBox()
    if (box === null) throw new Error(`no ${role} bar on screen`)
    return box
  })

/** The page does not scroll sideways (390 px). */
const noSideScroll = (page: Page) =>
  Effect.gen(function* () {
    const overflow = yield* Effect.promise(() =>
      page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
    )
    assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways')
  })

describe('web: present (spotlight)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "Sam presents under the header at 1280 and 390 px; Lee follows Sam across two threads, Lee's Escape ends only Lee's follow, and Sam's Stop ends it for everyone",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Off in the shipped profile; a one-second heartbeat, so a bar comes and goes within the waits.
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const first = decode(yield* call('owner', 'threads.create', { title: 'Release plan' }))
          const second = decode(yield* call('owner', 'threads.create', { title: 'Release notes' }))
          // Lee can read both threads: a thread the follower cannot read is never named, so the follow would stop there.
          yield* call('owner', 'threads.share', { thread: first.id, with: 'mate' })
          yield* call('owner', 'threads.share', { thread: second.id, with: 'mate' })

          const signIn = (viewport: Viewport, name: string, who: 'owner' | 'mate') =>
            Effect.gen(function* () {
              const page = yield* open(viewport, name)
              yield* Effect.promise(async () => page.goto(await Effect.runPromise(loginLink(who))))
              yield* connected(page)
              yield* openThread(page, viewport, first.id)

              return page
            })
          const sam = yield* signIn(desktop, 'sam', 'owner')
          const lee = yield* signIn(desktop, 'lee', 'mate')
          const leePhone = yield* signIn(phone, 'lee phone', 'mate')

          // Sam presses Present in the header's people list: Sam's bar reads "Presenting · 0 following" with a Stop.
          yield* waitStep({ page: sam, step: 'the watching chip', locator: sam.locator('#presence-chip'), state: 'visible', timeout: 30_000 })
          yield* Effect.promise(() => sam.locator('#presence-chip').click())
          yield* Effect.promise(() => sam.locator('[data-part="present"]').click())
          yield* waitStep({ page: sam, step: 'Presenting · 0 following · Stop', locator: barOf(sam, 'presenter'), state: 'visible' })
          assert.match(yield* Effect.promise(() => barOf(sam, 'presenter').innerText()), /Presenting · 0 following/u)
          assert.isTrue(yield* Effect.promise(() => barOf(sam, 'presenter').locator('[data-part="present-stop"]').isVisible()), 'a Stop in sight')

          // Lee is offered, never made, to follow: the bar names Sam in Sam's colour, and Lee's pages stay put.
          for (const [viewport, page] of [
            [desktop, lee],
            [phone, leePhone],
          ] as const) {
            const bar = barOf(page, 'viewer')
            yield* waitStep({ page, step: `Sam's bar (${viewport.name})`, locator: bar, state: 'visible', timeout: 30_000 })
            assert.match(yield* Effect.promise(() => bar.innerText()), /is presenting/u)
            assert.strictEqual(yield* Effect.promise(() => bar.getAttribute('role')), 'status')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#follow-frame').count()), 0, 'nobody is made to follow (D7)')
            const box = yield* boxOf(page, 'viewer')
            assert.strictEqual(Math.round(box.height), 32, 'a 32 px bar')
            // Under the header, never over the composer: the bar ends above the thread's composer.
            const composer = yield* Effect.promise(() => page.locator(`[data-thread-panel="${first.id}"] notre-composer-editor:visible`).first().boundingBox())
            if (composer !== null) assert.isBelow(box.y + box.height, composer.y, 'the bar sits above the composer')
            if (viewport.touch === true) yield* noSideScroll(page)
            yield* shoot(page, `present-${viewport.name}-01-banner.png`)
          }
          yield* shoot(sam, 'present-desktop-02-presenting.png')

          // Lee accepts at 1280 px: the existing follow starts, Lee's bar goes, and Sam reads "1 following".
          yield* Effect.promise(() => barOf(lee, 'viewer').locator('[data-part="present-follow"]').click())
          yield* waitStep({ page: lee, step: 'the follow frame', locator: lee.locator('#follow-frame'), state: 'visible', timeout: 30_000 })
          yield* waitStep({ page: lee, step: 'no bar once following', locator: presentOf(lee, 'viewer'), state: 'detached' })
          yield* waitStep({ page: sam, step: '1 following', locator: presentOf(sam, 'presenter').getByText('1 following'), state: 'visible', timeout: 30_000 })

          // After 8 s the bar shrinks to a chip in the header, keeping "N following" and Stop; Lee's phone keeps Follow.
          const samChip = sam.locator('[data-presence="present-chip"][data-role="presenter"]:visible')
          yield* waitStep({ page: sam, step: "Sam's bar shrunk to the header", locator: samChip, state: 'visible', timeout: 30_000 })
          assert.match(yield* Effect.promise(() => samChip.innerText()), /1 following/u)
          assert.isTrue(yield* Effect.promise(() => samChip.locator('[data-part="present-stop"]').isVisible()), 'the chip keeps a Stop in sight')
          yield* shoot(sam, 'present-desktop-03-chip.png')
          const leeChip = leePhone.locator('[data-presence="present-chip"][data-role="viewer"]:visible')
          yield* waitStep({ page: leePhone, step: "Sam's chip at 390 px", locator: leeChip, state: 'visible', timeout: 30_000 })
          assert.isTrue(yield* Effect.promise(() => leeChip.locator('[data-part="present-follow"]').isVisible()), 'the chip keeps Follow')
          yield* noSideScroll(leePhone)
          yield* shoot(leePhone, 'present-phone-02-chip.png')

          // Sam opens the second thread: still presenting there, and Lee is taken along.
          yield* openThread(sam, desktop, second.id)
          yield* waitStep({ page: sam, step: 'presenting on the second thread', locator: presentOf(sam, 'presenter'), state: 'visible', timeout: 30_000 })
          yield* waitStep({
            page: lee,
            step: "Lee on Sam's second thread",
            locator: lee.locator(`[data-thread-panel="${second.id}"]`),
            state: 'visible',
            timeout: 30_000,
          })
          yield* waitStep({ page: lee, step: 'still following', locator: lee.locator('#follow-frame'), state: 'visible' })
          yield* shoot(lee, 'present-desktop-04-following-across.png')

          // Lee's own Escape ends Lee's follow, never Sam's presentation: Sam is offered again.
          yield* Effect.promise(() => lee.keyboard.press('Escape'))
          yield* waitStep({ page: lee, step: 'the follow ended', locator: lee.locator('#follow-frame'), state: 'detached', timeout: 30_000 })
          yield* waitStep({ page: lee, step: 'Sam offered again', locator: presentOf(lee, 'viewer'), state: 'visible', timeout: 30_000 })
          yield* waitStep({ page: sam, step: 'Sam still presenting', locator: presentOf(sam, 'presenter'), state: 'visible' })

          // Lee follows again; Sam's Stop ends it for everyone, and Lee stops following with it (Figma).
          yield* Effect.promise(() => presentOf(lee, 'viewer').locator('[data-part="present-follow"]').click())
          yield* waitStep({ page: lee, step: 'following again', locator: lee.locator('#follow-frame'), state: 'visible', timeout: 30_000 })
          yield* Effect.promise(() => presentOf(sam, 'presenter').locator('[data-part="present-stop"]').click())
          yield* waitStep({ page: sam, step: 'presenting ended', locator: presentOf(sam, 'presenter'), state: 'detached', timeout: 30_000 })
          yield* waitStep({
            page: lee,
            step: 'the follow ends with the presentation',
            locator: lee.locator('#follow-frame'),
            state: 'detached',
            timeout: 30_000,
          })
          yield* waitStep({ page: leePhone, step: 'no bar once Sam stopped', locator: presentOf(leePhone, 'viewer'), state: 'detached', timeout: 30_000 })
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, three Chromium contexts: cross-process, on a loaded machine.
      240_000,
    )
  })
})
