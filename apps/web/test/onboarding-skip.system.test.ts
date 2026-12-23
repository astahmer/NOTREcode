import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { platform, seeAttached, seeText, type Shoot, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The first-run card's Skip and Offer again, on a fresh installation home, wide and at 390 px
 * (ON3, `plans/onboarding.md`): Skip turns the step skipped on the card, `onboarding.status` reports it from the home's
 * `onboarding.json`, a reload keeps it, and Offer again brings the pending step back — with the reload agreeing again.
 * The card holds no decision of its own, so every step of the round trip is read back from the file the operations wrote.
 *
 * The step is an optional one left to do on any fresh installation home (no thread exists yet), so it stays behind
 * "More (optional)": skipping it leaves the card standing rather than completing the checklist.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 720 }

const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const step = 'harness/first-thread'

/** The same step as the card spells its ids: `<plugin>-<id>`, so `onboarding-skip-<…>` names one element. */
const stepId = step.replace('/', '-')

/** `<NOTRECODE_HOME>/onboarding.json`: the skipped set `onboarding.status` reports each step's status from. */
const OnboardingState = Schema.fromJsonString(Schema.Struct({ skipped: Schema.Array(Schema.String) }))

const skippedInHome = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(home, 'onboarding.json')
    if (!(yield* fs.exists(file))) return []
    const state = yield* Schema.decodeUnknownEffect(OnboardingState)(yield* fs.readFileString(file))

    return state.skipped
  })

/** The steps the card draws as skipped: what `onboarding.status` answered, read back through the DOM. */
const skippedOnCard = (page: Page) =>
  Effect.promise(() =>
    page.locator('#onboarding [data-status="skipped"]').evaluateAll(elements => elements.map(element => element.getAttribute('data-step') ?? '')),
  )

/** An id the card writes (`onboarding-skip-<plugin>-<step>`): read it as an attribute, next to a className that is not one. */
const byId = (id: string) => `[id="${id}"]`

/** How many elements a selector matches, for the control that must be gone. */
const drawn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/**
 * The card opens one question at a time, an essential one: this optional step sits in the checklist All steps opens. A
 * fresh page starts on one question again, so every load passes through here.
 */
const allSteps = (page: Page) =>
  Effect.gen(function* () {
    yield* seeText(page, '#onboarding-layout', 'All steps')
    yield* Effect.promise(() => page.locator('#onboarding-layout').click())
    yield* seeText(page, '#onboarding-layout', 'One at a time')
  })

/**
 * Opens one step: its fold first (an optional step hides behind "More (optional)"), then the row, whose details — its
 * Skip button, or its "Offer again" — are drawn only while it is the open one.
 */
const showStep = (page: Page) =>
  Effect.gen(function* () {
    const folded = yield* Effect.promise(() => page.locator('#onboarding-optional').evaluate(element => element.hasAttribute('hidden')))
    if (folded) yield* Effect.promise(() => page.locator('#onboarding-more-toggle').click())
    const opened = yield* Effect.promise(() => page.locator(`[data-step="${step}"]`).first().getAttribute('data-open'))
    if (opened !== 'true') yield* Effect.promise(() => page.locator(byId(`onboarding-toggle-${stepId}`)).click())
    yield* seeAttached(page, `[data-step="${step}"][data-open="true"]`)
  })

/**
 * The status the card draws for the step, with its own budget: a card that never reaches it fails naming the state it
 * stayed in, instead of spending the test's whole deadline on one wait.
 */
const expectStep = (page: Page, status: 'todo' | 'skipped') =>
  Effect.promise(() =>
    page
      .locator(`[data-step="${step}"][data-status="${status}"]`)
      .waitFor({ state: 'attached', timeout: 15_000 })
      .catch(async () => {
        const drawnStatus = await page.locator(`[data-step="${step}"]`).first().getAttribute('data-status')
        throw new Error(`${step} is drawn as ${drawnStatus ?? 'nothing'}, never ${status}`)
      }),
  )

/** A reload is a new page reading `onboarding.status`: it counts once the card is back and the connection is live. */
const reload = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.reload())
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* allSteps(page)
    yield* seeAttached(page, `#onboarding [data-step="${step}"]`)
  })

/** The round trip on one viewport: Skip, reload, Offer again, reload, with a picture at each settled state. */
const roundTrip = (options: { readonly page: Page; readonly home: string; readonly viewport: Viewport; readonly shoot: Shoot }) =>
  Effect.gen(function* () {
    const { page, home, viewport, shoot } = options
    const name = (shot: string) => `onboarding-skip-${viewport.name}-${shot}.png`
    yield* expectStep(page, 'todo')
    yield* showStep(page)
    yield* seeText(page, byId(`onboarding-skip-${stepId}`), 'Skip')
    yield* shoot(page, name('01-todo'))

    // Skip: the step turns skipped on the card, its Skip gone and its one control offering it again.
    yield* Effect.promise(() => page.locator(byId(`onboarding-skip-${stepId}`)).click())
    yield* expectStep(page, 'skipped')
    yield* seeText(page, byId(`onboarding-unskip-${stepId}`), 'Offer again')
    assert.strictEqual(yield* drawn(page, byId(`onboarding-skip-${stepId}`)), 0, 'Skip leaves once the step is skipped')
    yield* showStep(page)
    yield* shoot(page, name('02-skipped'))
    const recorded = yield* skippedInHome(home)
    assert.deepStrictEqual(recorded, [step], 'onboarding.skip records the step under the home')
    assert.deepStrictEqual((yield* skippedOnCard(page)).toSorted(), [...recorded].toSorted(), 'the card draws what the home holds')

    // The reload keeps it: `onboarding.status` reads the same skipped set and the card draws it again.
    yield* reload(page)
    yield* expectStep(page, 'skipped')
    yield* showStep(page)
    yield* seeText(page, byId(`onboarding-unskip-${stepId}`), 'Offer again')
    yield* shoot(page, name('03-reloaded-skipped'))
    assert.deepStrictEqual(yield* skippedInHome(home), [step], 'the skip survives the reload')

    // Offer again: back to pending with its Skip, and the home forgets the skip.
    yield* Effect.promise(() => page.locator(byId(`onboarding-unskip-${stepId}`)).click())
    yield* expectStep(page, 'todo')
    yield* showStep(page)
    yield* seeText(page, byId(`onboarding-skip-${stepId}`), 'Skip')
    yield* shoot(page, name('04-offered-again'))
    assert.deepStrictEqual(yield* skippedInHome(home), [], 'offering it again clears the skip')

    // And the second reload does not resurrect the skip either.
    yield* reload(page)
    yield* expectStep(page, 'todo')
    yield* showStep(page)
    yield* seeText(page, byId(`onboarding-skip-${stepId}`), 'Skip')
    assert.deepStrictEqual(yield* skippedInHome(home), [], 'the cleared skip stays cleared')
  })

describe('the first-run card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'skips a step and offers it again, wide and at 390 px',
      () =>
        Effect.gen(function* () {
          for (const viewport of [desktop, phone]) {
            // One session per viewport: each round trip starts on the fresh installation home its own dev app created.
            yield* Effect.scoped(
              Effect.gen(function* () {
                const { home, open, pageErrors, paths } = yield* openLiveSession('[]', { env: { NOTRECODE_SCRIPTED_MODEL: undefined } })
                const page = yield* open(viewport)
                yield* allSteps(page)
                yield* roundTrip({ page, home, viewport, shoot: paths.shoot })
                assert.deepStrictEqual(pageErrors, [], `no page errors at ${String(viewport.width)} px`)
              }),
            )
          }
        }),
      liveTimeout,
    )
  })
})
