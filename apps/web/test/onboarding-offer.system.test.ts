import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A skipped setup step stays skipped across a reload, and offering it again sticks too (ON3, `plans/onboarding.md`): the
 * card writes `onboarding.skip` under the installation home, so a fresh page reading `onboarding.status` draws the same
 * step as skipped, with the one control that offers it again; the reverse reload brings the pending step back with its
 * Skip button. The card holds no decision of its own: what it draws is the home's file, read back through
 * `onboarding.status`.
 *
 * The step is an optional one left to do on any fresh installation home (no thread exists yet) and it stays behind "More
 * (optional)": skipping it leaves the card standing, while skipping the last essential step completes the checklist and
 * hides the card, which is the end of onboarding rather than a round trip.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 720 }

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
        const drawn = await page.locator(`[data-step="${step}"]`).first().getAttribute('data-status')
        throw new Error(`${step} is drawn as ${drawn ?? 'nothing'}, never ${status}`)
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

describe('the first-run card', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps a skipped step skipped across a reload, and offers it again after the reverse',
      () =>
        Effect.gen(function* () {
          const { home, open, pageErrors } = yield* openLiveSession('[]', { env: { NOTRECODE_SCRIPTED_MODEL: undefined } })
          const page = yield* open(desktop)
          yield* allSteps(page)
          yield* expectStep(page, 'todo')

          // Skip: the step turns skipped on the card, and the installation home holds exactly that.
          yield* showStep(page)
          yield* seeText(page, byId(`onboarding-skip-${stepId}`), 'Skip')
          yield* Effect.promise(() => page.locator(byId(`onboarding-skip-${stepId}`)).click())
          yield* expectStep(page, 'skipped')
          const recorded = yield* skippedInHome(home)
          assert.deepStrictEqual(recorded, [step], 'onboarding.skip records the step under the home')
          assert.deepStrictEqual((yield* skippedOnCard(page)).toSorted(), [...recorded].toSorted(), 'the card draws what the home holds')

          // The reload keeps it: the card reads the same skipped set, and its one control offers the step again.
          yield* reload(page)
          yield* expectStep(page, 'skipped')
          yield* showStep(page)
          yield* seeText(page, byId(`onboarding-unskip-${stepId}`), 'Offer again')

          // Offer again: back to pending, with its Skip, and the home forgets the skip.
          yield* Effect.promise(() => page.locator(byId(`onboarding-unskip-${stepId}`)).click())
          yield* expectStep(page, 'todo')
          yield* showStep(page)
          yield* seeText(page, byId(`onboarding-skip-${stepId}`), 'Skip')
          assert.deepStrictEqual(yield* skippedInHome(home), [], 'offering it again clears the skip')

          // And the second reload does not resurrect the skip either.
          yield* reload(page)
          yield* expectStep(page, 'todo')
          yield* showStep(page)
          yield* seeText(page, byId(`onboarding-skip-${stepId}`), 'Skip')
          assert.deepStrictEqual(yield* skippedInHome(home), [], 'the cleared skip stays cleared')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
