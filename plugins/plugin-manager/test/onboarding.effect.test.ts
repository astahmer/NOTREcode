// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { MarketEntry, MarketFeature, OnboardingReport, OnboardingStepStatus } from '../src/contracts.ts'
import { Effect } from 'effect'
import {
  LoadFeatures,
  LoadOnboarding,
  OnboardingEvents,
  OnboardingMessage,
  OnboardingNoDeps,
  RunOnboardingAction,
  SkipOnboardingStep,
} from '../src/ui/onboarding.ts'

/**
 * The first-run card on Effect UI (`plans/30-effect-ui.md`, phase 1): the page reads `onboarding.status` and hands the
 * report over as props, so the card mounts already showing the essentials, folds the finished steps into one line, opens
 * exactly one step with its one action, and keeps the extras under "More (optional)". Optional steps never block: the
 * card is a suggestion, the composer under it works whatever it says.
 */

const step = (over: Partial<OnboardingStepStatus> & Pick<OnboardingStepStatus, 'plugin' | 'id' | 'title'>): OnboardingStepStatus => ({
  status: 'todo',
  optional: false,
  unattended: 'run',
  hint: `${over.title} hint.`,
  command: null,
  action: null,
  ...over,
})

const report = (steps: ReadonlyArray<OnboardingStepStatus>): OnboardingReport => ({ complete: false, steps: [...steps] })

const essentials = [
  step({ plugin: 'harness', id: 'trust', title: 'Trust this project', status: 'done', hint: 'Trust the project.', command: 'notre trust' }),
  step({
    plugin: 'ai-accounts',
    id: 'adopt-logins',
    title: 'Use the CLI sign-ins already on this machine',
    optional: true,
    action: { operation: 'accounts.adopt', input: {}, label: 'Adopt sign-ins', prompts: [] },
    command: 'notre accounts adopt',
  }),
  step({
    plugin: 'harness',
    id: 'model-source',
    title: 'Add an account',
    action: { operation: 'accounts.adopt', input: {}, label: 'Adopt sign-ins', prompts: [] },
    command: 'notre accounts adopt',
  }),
  step({
    plugin: 'ai-accounts',
    id: 'import-dsh',
    title: 'Import your DSH accounts',
    action: {
      operation: 'config.set',
      input: { key: 'ai-accounts.importFrom', value: '{{model}}' },
      label: 'Import',
      prompts: [{ key: 'model', label: 'Model', default: 'claude-haiku', choices: ['claude-haiku', 'codex-mini'], multiple: false, labels: [] }],
    },
    command: 'notre config set ai-accounts.importFrom <profile>',
  }),
  step({
    plugin: 'harness',
    id: 'approvals',
    title: 'Choose what agents may do unasked',
    action: {
      operation: 'config.set',
      input: { key: 'approvals.mode', value: '{{mode}}' },
      label: 'Set approvals',
      prompts: [{ key: 'mode', label: 'Approval mode', default: 'ask', choices: ['ask', 'auto-edit', 'full-access'], multiple: false, labels: [] }],
    },
    command: 'notre config set approvals.mode ask',
  }),
] as const

const extras = [
  step({ plugin: 'ai-accounts', id: 'agent-runtimes', title: 'Enable the runtime of your subscription', optional: true }),
  step({ plugin: 'harness', id: 'network-sandbox', title: 'Network for isolated plugins', status: 'unavailable', optional: true }),
  step({ plugin: 'sessions', id: 'import-recent', title: 'Import your most recent sessions', status: 'skipped', optional: true }),
] as const

const given = report([...essentials, ...extras])

const inStep = (key: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-step', key), locator)
const button = (name: string | RegExp) => HtmlLocator.role('button', { name })

/** One feature of a plugin's `features.json`, as `plugins.catalog` serves it: the user-facing line and where it lives. */
const catalogFeature = (id: string, title: string, summary: string, surfaces: ReadonlyArray<string>): MarketFeature => ({ id, title, summary, surfaces })

/** One marketplace entry: the plugin's manifest summary and, when it has one, its feature list. */
const catalogEntry = (id: string, over: Partial<MarketEntry> & Pick<MarketEntry, 'description'>): MarketEntry => ({
  id,
  name: id,
  kind: 'builtin',
  status: 'enabled',
  version: '0.0.0',
  source: 'builtin',
  area: null,
  tags: [],
  icon: null,
  core: false,
  onboarding: 0,
  pitch: null,
  useCases: [],
  features: [],
  screenshots: [],
  install: null,
  path: null,
  integrity: null,
  signature: null,
  signer: null,
  listedBy: null,
  recommended: false,
  updatedAt: null,
  ...over,
})

/** The catalog keyed as the card reads it: one entry per plugin id, never a second copy of the catalog. */
const catalog = (entries: ReadonlyArray<MarketEntry>) => Object.fromEntries(entries.map(entry => [entry.id, entry]))
const NO_CATALOG = OnboardingMessage.FeaturesLoaded({ features: {} })

describe('the first-run card', () => {
  /** The card as the page mounts it: the checklist the page read, no step open yet. */
  it.effect('scene: essentials first, one step open, the finished ones folded into one line, extras under More (optional)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
        // The checklist: every step at once, past the one-question screen.
        .click(button('All steps'))
        .expect(Locator.text('Set up NOTREcode'))
        .toExist()
        // The essentials, in the report's order; the done one is not one of them.
        .expect(Locator.attr('id', 'onboarding-essentials'))
        .toHaveText(/Use the CLI sign-ins already on this machine[\s\S]*Add an account[\s\S]*Import your DSH accounts[\s\S]*Choose what agents may do unasked/u)
        // Counted over the steps the card lists, not the optional extras behind More (dogfood 2026-12-04 #8).
        .expect(Locator.text('1 of 5 done'))
        .toExist()
        // Exactly one step is open: the first essential left to do, with the Accounts view inline (chunk I4).
        .expect(Locator.attr('data-inline-accounts', 'ai-accounts/adopt-logins'))
        .toExist()
        .expect(inStep('harness/model-source', Locator.attr('data-inline-accounts')))
        .toBeAbsent()
        // A finished step folds away, still reachable behind its one line.
        .expect(Locator.attr('id', 'onboarding-done-toggle'))
        .toHaveText('✓ 1 done')
        .expect(Locator.attr('id', 'onboarding-done'))
        .toHaveAttribute('hidden')
        // Optional steps never take a row in the essentials: they sit folded under one line.
        .expect(Locator.attr('id', 'onboarding-more-toggle'))
        .toHaveText(/More \(optional\)/)
        .expect(Locator.attr('id', 'onboarding-optional'))
        .toHaveAttribute('hidden')
        .expect(inStep('harness/network-sandbox', Locator.text('Network for isolated plugins')))
        .toExist()
        // The last row teaches the one shortcut that reaches every action.
        .expect(Locator.attr('id', 'onboarding-shortcut'))
        .toHaveText(/^Press (⌘K|Ctrl\+K) to find any action$/u)
    }),
  )

  it.effect('scene: the done line expands to the finished steps, and More (optional) to the extras', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
        // The checklist: every step at once, past the one-question screen.
        .click(button('All steps'))
        .click(button(/✓ 1 done/u))
        .expect(Locator.attr('id', 'onboarding-done'))
        .toHaveAttribute('hidden', false)
        .expect(inStep('harness/trust', Locator.text('Trust this project')))
        .toExist()
        .click(button(/More \(optional\)/u))
        .expect(Locator.attr('id', 'onboarding-optional'))
        .toHaveAttribute('hidden', false)
        .click(button('Import your most recent sessions'))
        .expect(inStep('sessions/import-recent', Locator.text('Offer again')))
        .toExist()
    }),
  )

  it.effect('scene: an essential prompt runs its action with the answer, and every pending step offers Skip', () =>
    Effect.gen(function* () {
      // The first step left to do is the default model: its select offers the choices the server filled.
      const ready = report([
        { ...essentials[0], status: 'done', action: null },
        { ...essentials[1], status: 'done', action: null },
        { ...essentials[2], status: 'done', action: null },
        essentials[3],
        essentials[4],
        ...extras,
      ])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(ready) })
      s.resolve(LoadFeatures, NO_CATALOG)
        .expect(inStep('ai-accounts/import-dsh', Locator.text('Import')))
        .toExist()
        .click(inStep('ai-accounts/import-dsh', button('Import')))
        .expectExact(RunOnboardingAction.make({ operation: 'config.set', input: { key: 'ai-accounts.importFrom', value: 'claude-haiku' } }))
        .resolve(RunOnboardingAction, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: ready }))
        // A pending step can always be left: skipping is the user's own setup state.
        .expect(inStep('ai-accounts/import-dsh', button('Skip')))
        .toExist()
    }),
  )

  it.effect('scene: the card opens the full-page setup flow, the same steps one screen at a time', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
        .expect(HtmlLocator.role('link', { name: 'Open setup' }))
        .toHaveAttribute('href', '?setup')
    }),
  )

  // QA 2026-12-12 #9: after Finish later the new-thread page drew a second full card, whose button sat under the composer.
  // Owner 2026-12-15: Continue setup tunnelled into the full page even with almost every step done; it opens what is left
  // in place, and the full page stays one link away.
  it.effect('scene: after Finish later the card is one line whose count opens the steps left in place', () =>
    Effect.gen(function* () {
      const left: OnboardingReport = { ...given, resume: { screen: 'accounts', savedAt: 1 } }
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(left) })
      s.expect(Locator.attr('data-onboarding-collapsed', ''))
        .toExist()
        .expect(Locator.attr('id', 'onboarding-essentials'))
        .toBeAbsent()
        .click(button('4 left'))
        .resolve(LoadFeatures, NO_CATALOG)
        .expect(Locator.attr('data-onboarding-collapsed', ''))
        .toBeAbsent()
        .expect(Locator.text('Use the CLI sign-ins already on this machine'))
        .toExist()
        .expect(HtmlLocator.role('link', { name: 'Continue setup' }))
        .toHaveAttribute('href', '?setup')
    }),
  )

  /** The setup line after Finish later, over `steps`: what it shows is decided by the report alone. */
  const line = (steps: ReadonlyArray<OnboardingStepStatus>) => {
    const left: OnboardingReport = { complete: false, steps: [...steps], resume: { screen: 'accounts', savedAt: 1 } }
    return HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(left) })
  }
  const settled = (status: OnboardingStepStatus['status']) => essentials.map(each => ({ ...each, status }))
  const plugins = step({
    plugin: 'harness',
    id: 'recommended-plugins',
    title: 'Enable the recommended plugins',
    action: { operation: 'plugins.applyRecommended', input: {}, label: 'Enable', prompts: [] },
  })

  // Council 2026-12-15: the line names the next step to do, not a ratio of done ones.
  it.effect('scene: the setup line names the next step and how many are left, not how many are done', () =>
    Effect.gen(function* () {
      const s = yield* line(given.steps)
      s.expect(Locator.attr('id', 'onboarding-next'))
        .toHaveText('Use the CLI sign-ins already on this machine')
        .expect(button('4 left'))
        .toExist()
        .expect(Locator.text('1 of 5 done'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: with one step left the line drops the count, and Trust opens the card at the trust step instead of granting', () =>
    Effect.gen(function* () {
      const s = yield* line([{ ...essentials[0], status: 'todo' }, ...settled('done').slice(1)])
      s.expect(Locator.attr('id', 'onboarding-left'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'onboarding-next'))
        .toHaveText('Trust this project')
        .click(button('Trust'))
        .expectExact(LoadFeatures)
        .resolve(LoadFeatures, NO_CATALOG)
        .expect(Locator.attr('data-onboarding-collapsed', ''))
        .toBeAbsent()
        .expect(Locator.attr('id', 'onboarding-question'))
        .toHaveText('Trust this project')
    }),
  )

  it.effect('scene: an account step on the line opens the card at it rather than signing in from the line', () =>
    Effect.gen(function* () {
      const s = yield* line(given.steps)
      s.click(button('Adopt sign-ins'))
        .expectExact(LoadFeatures)
        .resolve(LoadFeatures, NO_CATALOG)
        .expect(Locator.attr('data-inline-accounts', 'ai-accounts/adopt-logins'))
        .toExist()
    }),
  )

  it.effect('scene: a one-click step runs from the line, and its Skip skips only that step', () =>
    Effect.gen(function* () {
      const s = yield* line([...settled('done'), plugins])
      s.click(button('Enable'))
        .expectExact(RunOnboardingAction.make({ operation: 'plugins.applyRecommended', input: {} }))
        .resolve(RunOnboardingAction, OnboardingMessage.ActionDone({ output: {} }))
        .expectExact(LoadOnboarding)
        .resolve(
          LoadOnboarding,
          OnboardingMessage.Loaded({ report: { complete: false, steps: [...settled('done'), plugins], resume: { screen: 'accounts', savedAt: 1 } } }),
        )
        .click(button('Skip'))
        .expectExact(SkipOnboardingStep.make({ plugin: 'harness', step: 'recommended-plugins', skipped: true }))
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .expectExact(LoadOnboarding)
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: { complete: false, steps: [...settled('done'), { ...plugins, status: 'skipped' }] } }))
        .expect(Locator.attr('id', 'onboarding'))
        .toHaveAttribute('hidden')
    }),
  )

  it.effect('scene: skipped steps are settled, so a line with nothing left to do goes away', () =>
    Effect.gen(function* () {
      const s = yield* line([...settled('skipped'), ...extras])
      s.expect(Locator.attr('id', 'onboarding')).toHaveAttribute('hidden')
    }),
  )

  it.effect('scene: Skip all of setup moves into the open card’s header', () =>
    Effect.gen(function* () {
      const s = yield* line(given.steps)
      s.expect(button('Skip all of setup')).toBeAbsent().click(button('4 left')).resolve(LoadFeatures, NO_CATALOG).expect(button('Skip all of setup')).toExist()
    }),
  )

  it.effect('story: the card opened after Finish later stays open when a step lands and the report reloads', () =>
    Effect.gen(function* () {
      const left: OnboardingReport = { ...given, resume: { screen: 'accounts', savedAt: 1 } }
      const s = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify(left) })
      assert.strictEqual(s.model.collapsed, true)
      s.send(OnboardingMessage.Expanded({})).expectExact(LoadFeatures)
      s.resolve(LoadFeatures, NO_CATALOG)
      s.send(OnboardingMessage.Generation()).expectExact(LoadOnboarding, LoadFeatures)
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: left })).resolve(LoadFeatures, NO_CATALOG)
      assert.strictEqual(s.model.collapsed, false)
    }),
  )

  it.effect('story: Skip sends onboarding.skip for that step', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      // The card loads its own checklist at mount (a write reloads it in place, never through the page).
      s.resolve(LoadFeatures, NO_CATALOG)
      s.send(OnboardingMessage.Skipped({ plugin: 'ai-accounts', step: 'adopt-logins', skipped: true })).expectExact(
        SkipOnboardingStep.make({ plugin: 'ai-accounts', step: 'adopt-logins', skipped: true }),
      )
      assert.strictEqual(s.model.running, 'ai-accounts/adopt-logins')
      s.resolve(SkipOnboardingStep, OnboardingMessage.Done())
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
    }),
  )

  it.effect('story: Offer again is the same onboarding.skip, back to skipped: false, then the list reloads', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
      s.send(OnboardingMessage.Skipped({ plugin: 'ai-accounts', step: 'adopt-logins', skipped: false })).expectExact(
        SkipOnboardingStep.make({ plugin: 'ai-accounts', step: 'adopt-logins', skipped: false }),
      )
      assert.strictEqual(s.model.running, 'ai-accounts/adopt-logins')
      s.resolve(SkipOnboardingStep, OnboardingMessage.Done())
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
    }),
  )

  it.effect('scene: Skip sends skipped: true, and Offer again on the reloaded step sends skipped: false', () =>
    Effect.gen(function* () {
      // The card with the account steps behind it: the open step is one that runs an action, so it carries both buttons
      // (an account step draws the Accounts view in their place).
      const pending = report([
        { ...essentials[0], status: 'done', action: null },
        { ...essentials[1], status: 'done', action: null },
        { ...essentials[2], status: 'done', action: null },
        essentials[3],
        essentials[4],
        ...extras,
      ])
      // What the server answers once the person skipped that step: the row keeps its status, the card opens the next one.
      const skipped = report([...pending.steps.slice(0, 3), { ...essentials[3], status: 'skipped' }, essentials[4], ...extras])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(pending) })
      s.resolve(LoadFeatures, NO_CATALOG)
        // The checklist: every step at once, past the one-question screen.
        .click(button('All steps'))
        .click(inStep('ai-accounts/import-dsh', button('Skip')))
        .expectExact(SkipOnboardingStep.make({ plugin: 'ai-accounts', step: 'import-dsh', skipped: true }))
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: skipped }))
        // Skipping is the person's own setup state, so the row opens again with the one way to undo it.
        .expect(inStep('ai-accounts/import-dsh', button('Offer again')))
        .toBeAbsent()
        .click(inStep('ai-accounts/import-dsh', button(/Import your DSH accounts/u)))
        .expect(inStep('ai-accounts/import-dsh', button('Offer again')))
        .toExist()
        .click(inStep('ai-accounts/import-dsh', button('Offer again')))
        .expectExact(SkipOnboardingStep.make({ plugin: 'ai-accounts', step: 'import-dsh', skipped: false }))
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: pending }))
        .expect(inStep('ai-accounts/import-dsh', button('Skip')))
        .toExist()
        .expect(inStep('ai-accounts/import-dsh', button('Offer again')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an account step draws the Accounts view inline, and a write reloads the checklist', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
        // The checklist: every step at once, past the one-question screen.
        .click(button('All steps'))
        // The open step is the account one: the same Accounts view Settings draws, inside the card.
        .expect(Locator.attr('data-inline-accounts', 'ai-accounts/adopt-logins'))
        .toExist()
        // The other account step draws the same view, not a bare button.
        .click(inStep('harness/model-source', button('Add an account')))
        .expect(Locator.attr('data-inline-accounts', 'harness/model-source'))
        .toExist()
    }),
  )

  it.effect('story: the inline Accounts view’s write re-reads onboarding.status, where model usability decides the step', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
      s.send(OnboardingMessage.AccountsChanged()).expectExact(LoadOnboarding)
      s.resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: given }))
    }),
  )

  it.effect('scene: every required step done, or skipped, hides the card', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify({ complete: true, steps: [] }) })
      s.expect(Locator.attr('id', 'onboarding')).toHaveAttribute('hidden')
    }),
  )

  it.effect('story: Skip all of setup is the card’s one event, which the page turns into keeping it away', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, NO_CATALOG)
      s.send(OnboardingMessage.Dismissed()).emitted(OnboardingEvents.Dismissed()).expectNone()
      assert.isTrue(s.model.dismissed)
    }),
  )

  /**
   * VISION §2.12: a plugin step says what the plugin does for you, where it lives and how to try it, from the same
   * projection Discover reads — one catalog, never a second list written for the card.
   */
  it.effect('scene: a pending plugin step shows that plugin’s own feature lines, not only its generic hint', () =>
    Effect.gen(function* () {
      const entries = catalog([
        catalogEntry('ai-accounts', {
          description: 'The model accounts this installation may use.',
          features: [
            catalogFeature(
              'adopt-logins',
              'Use the subscriptions already signed in',
              'Adopts the Claude Code and Codex logins this machine already has; `notre accounts adopt` lists what it found first.',
              ['web', 'cli', 'agent'],
            ),
            catalogFeature(
              'runtimes',
              'Run a subscription through its official CLI',
              'Turns a signed-in subscription into an agent at no cost per call, one profile per account.',
              ['agent'],
            ),
          ],
        }),
      ])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, OnboardingMessage.FeaturesLoaded({ features: entries }))
        // Both lines of the plugin's own list, where the open step belongs to that plugin.
        .expect(Locator.attr('data-features', 'ai-accounts'))
        .toHaveText(/Use the subscriptions already signed in[\s\S]*Run a subscription through its official CLI/u)
        .expect(Locator.attr('data-feature', 'adopt-logins'))
        .toExist()
        // Where it lives, in the reader's words, and the one place its summaries are written in full.
        .expect(inStep('ai-accounts/adopt-logins', Locator.text('Where it lives: Web, CLI, agent tools')))
        .toExist()
        .expect(Locator.attr('data-features-more', 'ai-accounts'))
        .toHaveText(/^What each one does, and how to try it: press (⌘K|Ctrl\+K) and pick Discover$/u)
    }),
  )

  /** A card is a card: three lines say what the plugin does, and the rest are one line and one keypress away. */
  it.effect('scene: a plugin with more features than the card shows ends on a line naming where the rest live', () =>
    Effect.gen(function* () {
      const features = catalog([
        catalogEntry('ai-accounts', {
          description: 'The model accounts this installation may use.',
          features: [1, 2, 3, 4].map(index =>
            catalogFeature(`feature-${index}`, `Feature number ${index}`, `What feature ${index} does, and how to try it.`, ['agent']),
          ),
        }),
      ])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, OnboardingMessage.FeaturesLoaded({ features }))
        .expect(Locator.attr('data-feature', 'feature-3'))
        .toExist()
        .expect(Locator.attr('data-feature', 'feature-4'))
        .toBeAbsent()
        .expect(Locator.attr('data-features-more', 'ai-accounts'))
        .toHaveText(/^1 more\. What each one does, and how to try it: press (⌘K|Ctrl\+K) and pick Discover$/u)
    }),
  )

  /** A plugin whose folder ships no `features.json` still says what it is: its manifest summary, never an empty block. */
  it.effect('scene: a plugin with no feature list falls back to its manifest summary, and a page with no catalog to the step’s hint', () =>
    Effect.gen(function* () {
      const features = catalog([catalogEntry('sessions', { description: 'Imports the sessions other harnesses left on this machine.' })])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.resolve(LoadFeatures, OnboardingMessage.FeaturesLoaded({ features }))
        // The checklist: every step at once, past the one-question screen.
        .click(button('All steps'))
        .click(button(/More \(optional\)/u))
        .click(button('Import your most recent sessions'))
        .expect(Locator.attr('data-features', 'sessions'))
        .toHaveText('Imports the sessions other harnesses left on this machine.')
      // A build that serves no catalog adds nothing: the step's own hint is still the card's one line.
      const none = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      none
        .resolve(LoadFeatures, NO_CATALOG)
        .click(button('All steps'))
        .click(button(/More \(optional\)/u))
        .click(button('Import your most recent sessions'))
        .expect(Locator.attr('data-features', 'sessions'))
        .toBeAbsent()
        .expect(inStep('sessions/import-recent', Locator.text('Import your most recent sessions hint.')))
        .toExist()
    }),
  )

  /**
   * Golden rule 11: a step the card can run shows its form, and the form is the step — the terminal twin would only
   * repeat it. `notre plugins configure models '{"accounts":[…]'` was printed under the API-key form and cut off mid-JSON.
   * A step with no form left (done, unavailable, skipped) keeps its command: it is the one next step the card can give.
   */
  it.effect('scene: a step the card runs shows its form and no CLI line, and a step it cannot run keeps its command', () =>
    Effect.gen(function* () {
      const pending = report([
        step({ plugin: 'harness', id: 'trust', title: 'Trust this project', status: 'done', command: 'notre trust' }),
        step({
          plugin: 'ai-accounts',
          id: 'import-dsh',
          title: 'Import your DSH accounts',
          action: {
            operation: 'config.set',
            input: { key: 'ai-accounts.importFrom', value: '{{model}}' },
            label: 'Import',
            prompts: [{ key: 'model', label: 'Model', default: 'claude-haiku', choices: ['claude-haiku'], multiple: false, labels: [] }],
          },
          command: 'notre config set ai-accounts.importFrom claude-haiku',
        }),
        step({
          plugin: 'sessions',
          id: 'import-recent',
          title: 'Import your most recent sessions',
          optional: true,
          status: 'skipped',
          command: 'notre sessions index && notre sessions import <id>',
        }),
      ])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(pending) })
      s.resolve(LoadFeatures, NO_CATALOG)
        // The checklist: every step at once, past the one-question screen.
        .click(button('All steps'))
        // The form is the step: its select, its button, and no command line under them.
        .expect(inStep('ai-accounts/import-dsh', button('Import')))
        .toExist()
        .expect(inStep('ai-accounts/import-dsh', Locator.text('notre config set', { exact: false })))
        .toBeAbsent()
        // A step the card cannot run keeps the command that does the same from a terminal.
        .click(button(/More \(optional\)/u))
        .click(button('Import your most recent sessions'))
        .expect(inStep('sessions/import-recent', Locator.text('notre sessions index', { exact: false })))
        .toExist()
    }),
  )

  /**
   * Marketplace D11 (Raycast's onboarding): the recommended plugins are one step with a row per plugin — its name and
   * pitch, ticked by default — and the button turns on the ones still ticked.
   */
  it.effect('scene: the recommended plugins step is a row per plugin, ticked by default, and runs with the ones left ticked', () =>
    Effect.gen(function* () {
      const recommended = step({
        plugin: 'harness',
        id: 'recommended-plugins',
        title: 'Enable recommended plugins',
        optional: true,
        action: {
          operation: 'plugins.applyRecommended',
          input: { ids: '{{plugins}}' },
          label: 'Enable',
          prompts: [
            {
              key: 'plugins',
              label: 'Recommended plugins',
              default: 'backlog,whiteboard',
              choices: ['backlog', 'whiteboard'],
              multiple: true,
              labels: [
                { value: 'backlog', label: 'Backlog', detail: 'A kanban board shared by people and agents.' },
                { value: 'whiteboard', label: 'Whiteboard', detail: 'Sketch with an agent.' },
              ],
            },
          ],
        },
      })
      const pending = report([step({ plugin: 'harness', id: 'trust', title: 'Trust this project', status: 'done' }), recommended])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(pending) })
      s.resolve(LoadFeatures, NO_CATALOG)
        .expect(inStep('harness/recommended-plugins', Locator.text('A kanban board shared by people and agents.')))
        .toExist()
        .expect(inStep('harness/recommended-plugins', HtmlLocator.role('checkbox', { name: 'Backlog' })))
        .toBeChecked()
        .click(inStep('harness/recommended-plugins', HtmlLocator.role('checkbox', { name: 'Whiteboard' })))
        .expect(inStep('harness/recommended-plugins', HtmlLocator.role('checkbox', { name: 'Whiteboard' })))
        .toBeChecked(false)
        .click(inStep('harness/recommended-plugins', button('Enable')))
        .expectHas(RunOnboardingAction.make({ operation: 'plugins.applyRecommended', input: { ids: 'backlog' } }))
        .resolve(RunOnboardingAction, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: report([{ ...recommended, status: 'done', action: null }]) }))
    }),
  )

  /**
   * Linear's onboarding: one question per screen, the step count, the question as a heading, a big button and Skip;
   * answering moves to the next question, and All steps shows the checklist (with the way back to one at a time).
   */
  it.effect('scene: one question per screen, the next one after an answer, and All steps for the checklist', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      const answered = report(
        [...essentials, ...extras].map(each => (each.plugin === 'ai-accounts' && each.id === 'adopt-logins' ? { ...each, status: 'skipped' as const } : each)),
      )
      s.resolve(LoadFeatures, NO_CATALOG)
        .expect(Locator.attr('id', 'onboarding-question'))
        .toHaveText('Use the CLI sign-ins already on this machine')
        .expect(Locator.attr('id', 'onboarding-position'))
        .toHaveText('Step 2 of 5')
        // One screen: the other questions and the folds wait.
        .expect(Locator.attr('data-step', 'ai-accounts/import-dsh'))
        .toBeAbsent()
        .expect(button(/More \(optional\)/u))
        .toBeAbsent()
        // Skip answers this screen too: the next question follows.
        .click(inStep('ai-accounts/adopt-logins', button('Skip')))
        .resolve(SkipOnboardingStep, OnboardingMessage.Done())
        .resolve(LoadOnboarding, OnboardingMessage.Loaded({ report: answered }))
        .expect(Locator.attr('id', 'onboarding-question'))
        .toHaveText('Add an account')
        .expect(Locator.attr('id', 'onboarding-position'))
        .toHaveText('Step 3 of 5')
        .click(button('All steps'))
        .expect(Locator.attr('data-step', 'ai-accounts/import-dsh'))
        .toExist()
        .click(button('One at a time'))
        .expect(Locator.attr('id', 'onboarding-question'))
        .toHaveText('Add an account')
    }),
  )
})

describe('what the first-run card reads', () => {
  // Lazy audit 2026-12-19: every cold load paid `plugins.catalog` (495 kB) and a second `onboarding.status` for a card the
  // page had handed its checklist, even when the card stayed hidden or folded to its line.
  it.effect('story: a card handed a finished, dismissed or folded checklist reads nothing', () =>
    Effect.gen(function* () {
      const finished = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify({ complete: true, steps: [] }) })
      finished.expectNone()
      const away = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify(given), dismissed: true })
      away.expectNone()
      const folded = yield* Story.make(OnboardingNoDeps, { report: JSON.stringify({ ...given, resume: { screen: 'accounts', savedAt: 1 } }) })
      folded.expectNone()
    }),
  )

  it.effect('scene: an open card reads the catalog alone and shows its steps only once the plugins’ lines are there', () =>
    Effect.gen(function* () {
      const entries = catalog([
        catalogEntry('ai-accounts', { description: 'Signs agents in.', features: [catalogFeature('adopt', 'Adopt CLI logins', 'Reuses them.', ['settings'])] }),
      ])
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(given) })
      s.expectExact(LoadFeatures)
        .expect(Locator.attr('id', 'onboarding'))
        .toHaveAttribute('hidden')
        .resolve(LoadFeatures, OnboardingMessage.FeaturesLoaded({ features: entries }))
        .expect(Locator.attr('id', 'onboarding'))
        .toHaveAttribute('hidden', false)
        .expect(Locator.attr('data-features', 'ai-accounts'))
        .toExist()
    }),
  )

  it.effect('scene: the folded line opens only once the catalog answered, at the step it named', () =>
    Effect.gen(function* () {
      const left: OnboardingReport = { ...given, resume: { screen: 'accounts', savedAt: 1 } }
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(left) })
      s.click(button('Adopt sign-ins'))
        .expectExact(LoadFeatures)
        .expect(Locator.attr('data-onboarding-collapsed', ''))
        .toExist()
        .resolve(LoadFeatures, NO_CATALOG)
        .expect(Locator.attr('data-onboarding-collapsed', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-inline-accounts', 'ai-accounts/adopt-logins'))
        .toExist()
    }),
  )
})

describe('a read the first-run card can do without', () => {
  // The card reads `plugins.catalog` for its steps' feature lines: without an answer it keeps its checklist and says
  // nothing about it (dogfood 2026-12-04 #8).
  it.effect('the first-run card keeps its checklist when the catalog read failed', () =>
    Effect.gen(function* () {
      const report: OnboardingReport = { complete: false, steps: [] }
      const s = yield* HtmlScene.make(OnboardingNoDeps, { report: JSON.stringify(report) })
      s.resolve(LoadFeatures, NO_CATALOG).expect(Locator.attr('id', 'onboarding')).toExist().expect(Locator.attr('id', 'onboarding-catalog')).toBeAbsent()
    }),
  )
})
