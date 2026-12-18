import { assert, describe, it } from '@effect/vitest'
import { bothViewports, desktop, openThreads, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M22 on the real app: the way back after a follow, and who just left. One real `notre serve` (a scratch
 * home, the run's shared bundle) with presence on and a one-second heartbeat. The teammate reads "Release notes"; the
 * owner reads "Release plan", follows her from Here now's eye and is taken to her thread. When the follow stops (Escape
 * at 1280 px, a tap at 390 px: a finger's tap ends it, a resting thumb does not), the thread view offers
 * "← Back to where I was" at its top, a 44 px target; a press takes the owner back to "Release plan", and an offer left
 * alone goes after 10 s. Then the teammate closes her page: the owner's Here now keeps her, dimmed, "left just now",
 * outside the count.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/presence/artifacts/back-{desktop,phone}-01-chip.webp` and
 * `left-desktop-01-recent.webp`.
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

/** Follows the teammate as a person does: Here now's eye in the sidebar, or in the phone header's sheet. */
const followMate = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    if (viewport.touch === true) {
      const chip = page.locator('[data-here-now="chip"] [data-part="here-chip"]:visible')
      yield* waitStep({ page, step: 'the "Here now" chip', locator: chip, state: 'visible', timeout: 30_000 })
      yield* Effect.promise(() => chip.click())
      const eye = page.locator('[data-here-now="sheet"] li[data-here="mate"] [data-part="here-follow"]')
      yield* waitStep({ page, step: 'the teammate in the sheet', locator: eye, state: 'visible' })
      yield* Effect.promise(() => eye.click())
    } else {
      const eye = page.locator('[data-here-now="shown"] li[data-here="mate"] [data-part="here-follow"]')
      yield* waitStep({ page, step: 'the teammate in "Here now"', locator: eye, state: 'visible', timeout: 30_000 })
      yield* Effect.promise(() => eye.click())
    }
    yield* waitStep({ page, step: 'following the teammate', locator: page.locator('#follow-frame'), state: 'attached', timeout: 30_000 })
  })

/** The follower's own input: Escape at a desk, a finger's tap on the thread on a phone. */
const stopFollowing = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) {
      const box = yield* Effect.promise(() => page.locator(`[data-thread-panel="${threadId}"] [id^="thread-scroll"]:visible`).first().boundingBox())
      if (box === null) throw new Error('no thread on screen to tap')
      yield* Effect.promise(() => page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2))
    } else {
      yield* Effect.promise(() => page.keyboard.press('Escape'))
    }
    yield* waitStep({ page, step: 'the follow ended', locator: page.locator('#follow-frame'), state: 'detached', timeout: 30_000 })
  })

const chipIn = (page: Page, threadId: string) => page.locator(`[data-thread-panel="${threadId}"] [data-presence="back-chip"] [data-part="back-chip"]:visible`)

/** No tip or hover card over the shot: the pointer rests on the thread's empty middle and nothing holds the focus. */
const calm = (page: Page) =>
  Effect.promise(async () => {
    await page.mouse.move(640, 420)
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await page.waitForFunction(() => document.querySelectorAll('[popover]:popover-open').length === 0, null, { timeout: 5_000 })
  })

/** The page does not scroll sideways (390 px). */
const noSideScroll = (page: Page) =>
  Effect.gen(function* () {
    const overflow = yield* Effect.promise(() =>
      page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
    )
    assert.strictEqual(overflow.scroll, overflow.client, 'the page does not scroll sideways')
  })

describe('web: back to where I was, and recently left', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a stopped follow offers the way back for 10 s at 1280 and 390 px, and one who just left stays listed, dimmed',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            guests: ['mate'],
            // Off in the shipped profile; a one-second heartbeat, so a follow and a leaving are heard within the waits.
            plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } },
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })
          const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))
          const plan = decode(yield* call('owner', 'threads.create', { title: 'Release plan' }))
          const notes = decode(yield* call('owner', 'threads.create', { title: 'Release notes' }))
          yield* call('owner', 'threads.share', { thread: plan.id, with: 'mate' })
          yield* call('owner', 'threads.share', { thread: notes.id, with: 'mate' })

          // The teammate reads "Release notes".
          const mate = yield* open(desktop, 'mate')
          yield* Effect.promise(async () => mate.goto(await Effect.runPromise(loginLink('mate'))))
          yield* connected(mate)
          yield* openThread(mate, desktop, notes.id)

          const owners: Array<Page> = []
          for (const viewport of bothViewports) {
            const owner = yield* open(viewport, `owner ${viewport.name}`)
            owners.push(owner)
            yield* Effect.promise(async () => owner.goto(await Effect.runPromise(loginLink('owner'))))
            yield* connected(owner)
            yield* openThread(owner, viewport, plan.id)

            // Following her takes the owner to her thread; the follower's own input stops it there.
            yield* followMate(owner, viewport)
            yield* waitStep({ page: owner, step: "the teammate's thread", locator: owner.locator(`[data-thread-panel="${notes.id}"]`), state: 'visible' })
            yield* stopFollowing(owner, viewport, notes.id)

            // The thread view the follow stopped on offers the way back, at its top, as a status.
            const chip = chipIn(owner, notes.id)
            yield* waitStep({ page: owner, step: `"Back to where I was" (${viewport.name})`, locator: chip, state: 'visible' })
            assert.include(yield* Effect.promise(() => chip.innerText()), 'Back to where I was')
            assert.strictEqual(yield* Effect.promise(() => chip.getAttribute('aria-label')), 'Back to where I was before following')
            const box = yield* Effect.promise(() => chip.boundingBox())
            if (box === null) throw new Error('no chip on screen')
            // The press target is 44 px tall at every width: the chip itself on a phone, its hit area around a 32 px chip at a desk.
            const target = yield* Effect.promise(() => chip.evaluate(element => Number.parseFloat(getComputedStyle(element, '::before').height)))
            assert.isAtLeast(Math.max(box.height, target), 44, 'a 44 px target')
            if (viewport.touch === true) {
              assert.isAtLeast(Math.round(box.height), 44, 'a thumb-sized chip on a phone')
              yield* noSideScroll(owner)
            } else {
              assert.strictEqual(Math.round(box.height), 32, 'a 32 px chip at a desk')
            }
            const composer = yield* Effect.promise(() => owner.locator(`[data-thread-panel="${notes.id}"] notre-composer-editor:visible`).first().boundingBox())
            if (composer !== null) assert.isBelow(box.y + box.height, composer.y, 'the chip sits above the composer')
            if (viewport.touch !== true) yield* calm(owner)
            yield* shoot(owner, `back-${viewport.name}-01-chip.png`)

            // A press takes the owner back to the thread they were reading, and the chip goes.
            yield* Effect.promise(() => chip.click())
            yield* waitStep({ page: owner, step: 'back on "Release plan"', locator: owner.locator(`[data-thread-panel="${plan.id}"]`), state: 'visible' })
            yield* waitStep({ page: owner, step: 'the chip, taken', locator: owner.locator('[data-part="back-chip"]:visible'), state: 'detached' })
            assert.strictEqual(yield* Effect.promise(() => owner.locator('#follow-frame').count()), 0, 'going back follows no one')
          }

          // An offer left alone goes after 10 s.
          const [owner] = owners
          if (owner === undefined) throw new Error('no owner page')
          yield* followMate(owner, desktop)
          yield* stopFollowing(owner, desktop, notes.id)
          yield* waitStep({ page: owner, step: 'offered again', locator: chipIn(owner, notes.id), state: 'visible' })
          yield* waitStep({ page: owner, step: 'gone after 10 s', locator: chipIn(owner, notes.id), state: 'detached', timeout: 20_000 })
          yield* openThread(owner, desktop, plan.id)

          // She closes her page: Here now keeps her, dimmed, "left just now", and counts only who is here.
          yield* Effect.promise(() => mate.close({ runBeforeUnload: true }))
          const gone = owner.locator('[data-here-now="shown"] li[data-part="here-left"][data-left="mate"]')
          yield* waitStep({ page: owner, step: 'the teammate, recently left', locator: gone, state: 'visible', timeout: 30_000 })
          assert.include(yield* Effect.promise(() => gone.innerText()), 'left just now')
          assert.include(yield* Effect.promise(() => gone.innerText()), 'Release notes', 'where she was last')
          assert.strictEqual(yield* Effect.promise(() => gone.evaluate(element => getComputedStyle(element).opacity)), '0.4', 'dimmed')
          assert.strictEqual(yield* Effect.promise(() => owner.locator('[data-here-now="shown"] li[data-here]').count()), 0, 'nobody live is listed')
          assert.strictEqual(yield* Effect.promise(() => gone.locator('[data-part="here-follow"]').count()), 0, 'nobody to follow')
          assert.strictEqual(yield* Effect.promise(() => owner.locator(`#threads li[data-thread="${notes.id}"] [data-left]`).count()), 0, 'never on a row')
          assert.strictEqual(yield* Effect.promise(() => owner.locator('[data-here-now="shown"] [data-part="here-count"]').count()), 0, 'never in the count')
          yield* calm(owner)
          yield* shoot(owner, 'left-desktop-01-recent.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A real `notre serve`, three Chromium contexts and a 10 s wait: cross-process, on a loaded machine.
      300_000,
    )
  })
})
