// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { BudgetEntry, BudgetStatus } from '../src/contracts.ts'
import { Effect, Schema } from 'effect'
import scenes from '../ui/scenes.ts'
import * as budgetsUi from '../src/ui-metadata.ts'
import { AskResume, BudgetsMessage, BudgetsNoDeps, LoadBudget, RemoveBudget, ResumeHeldRun, SaveBudget } from '../src/ui/budgets.ts'

/**
 * The Budgets section (`plans/sandbox.md` chunk A, `plans/work/ui-parity.md`): every budget's spend in its window, the runs a
 * budget held, and the form that creates one — with the Remove and Resume each row offers.
 *
 * The values are the plugin's scenes (`plugins/budgets/ui/scenes.ts`): the same fixtures the browser showcase and the
 * screenshots render, decoded through the operations' own Schemas by the scene's fake kernel. A case asserts the same
 * text, the same commands and the same events as before — only where its data comes from changed.
 */

/** The declaration's scenes and states, so a renamed or dropped state fails here rather than in a capture. */
const declared = scenes.scenes.map(scene => `${scene.id} ${scene.state} ${scene.viewport}`)

/** The success fixture of one operation in one scene, or a failed test: a case never runs on a scene that lacks it. */
const outputOf = (scene: string, operation: string) => {
  const found = scenes.scenes.find(each => each.id === scene)
  assert.isDefined(found, `scene ${scene} is declared`)
  const fixture = found.fixtures.find(each => each.operation === operation)
  assert.isDefined(fixture, `${operation} is answered in scene ${scene}`)
  assert.isTrue(fixture.reply.ok, `${operation} succeeds in scene ${scene}`)
  return fixture.reply.ok ? fixture.reply.output : undefined
}

/** The `budgets.list` entries a scene shows, decoded through the operation's own Schema. */
const entriesOf = (scene: string): ReadonlyArray<BudgetEntry> => Schema.decodeUnknownSync(Schema.Array(BudgetEntry))(outputOf(scene, 'budgets.list'))

/** The `budgets.status` rows a scene shows, decoded through the operation's own Schema. */
const statusesOf = (scene: string): ReadonlyArray<BudgetStatus> => Schema.decodeUnknownSync(Schema.Array(BudgetStatus))(outputOf(scene, 'budgets.status'))

/** The error a scene's read fails with, as the island reports it in its alert. */
const errorOf = (scene: string): string => {
  const found = scenes.scenes.find(each => each.id === scene)?.fixtures.find(each => each.operation === 'budgets.list')
  assert.isDefined(found, `scene ${scene} answers budgets.list`)
  assert.isFalse(found.reply.ok, `budgets.list fails in scene ${scene}`)
  return found.reply.error
}

const loaded = (scene: string) => BudgetsMessage.Loaded({ entries: [...entriesOf(scene)], statuses: [...statusesOf(scene)] })

const newBudget = HtmlLocator.role('button', { name: 'New budget' })

describe('Budgets on Effect UI', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(declared, [
      'budgets-empty empty desktop',
      'budgets-loading loading desktop',
      'budgets-error error desktop',
      'budgets-populated populated desktop',
      'budgets-phone phone phone',
      'budgets-phone-new phone phone',
    ])
  })

  it.effect('scene: while the first read runs nothing claims there is no budget', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.expect(Locator.attr('data-budgets-loading'))
        .toExist()
        .expect(Locator.attr('data-budgets-empty'))
        .toBeAbsent()
        .expectHas(LoadBudget)
        .resolve(LoadBudget, loaded('budgets-empty'))
    }),
  )

  it.effect('scene: with no budget it offers New budget, which opens the form on its limit and Cancel closes it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-empty'))
        .expect(Locator.attr('data-budgets-empty'))
        .toHaveText('No budgetsNew budget')
        .expect(Locator.attr('id', 'budget-form-card'))
        .toBeAbsent()
        .click(newBudget)
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: false })
        .expect(Locator.attr('id', 'budget-form-card'))
        .toExist()
        // The limit is asked in dollars (the sign in the field), and the budget names itself from what it counts.
        .expect(Locator.inside(Locator.attr('id', 'budget-form-card'), Locator.attr('id', 'budget-unit')))
        .toHaveText('$')
        // The name is folded: the form names the budget from what it counts, until a person asks to name it.
        .expect(Locator.attr('id', 'budget-name-toggle'))
        .toExist()
        .expect(Locator.attr('id', 'budget-name'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Cancel' }))
        .expect(Locator.attr('id', 'budget-form-card'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a budget row is named by what it counts, says its spend in its unit, and a held one offers Resume', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-populated'))
        .expect(Locator.inside(Locator.attr('data-budget', 'daily-tokens'), Locator.attr('data-budget-title')))
        .toHaveText('Tokens per day')
        .expect(Locator.text('42,000 tokens of 200,000 tokens today · forecast 51,000 tokens'))
        .toExist()
        .expect(Locator.text('34 calls of 40 calls in total'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-budget', 'monthly-spend'), Locator.attr('data-budget-title')))
        .toHaveText('Spend per month')
        .expect(Locator.text('$5.20 of $5.00 this month · 1 run held'))
        .toExist()
        .expect(Locator.attr('data-budget-percent', '104'))
        .toHaveText('104%')
        .expect(Locator.attr('data-state', 'exhausted'))
        .toExist()
        .expect(Locator.inside(HtmlLocator.role('meter', { name: 'Spend per month 104% spent' }), Locator.attr('data-tone', 'danger')))
        .toExist()
        .expect(HtmlLocator.role('meter', { name: 'Spend per month 104% spent' }))
        .toHaveAttribute('aria-valuenow', '100')
        // One held run resumes from its own card: no second "resume all" button for the same run.
        .expect(Locator.attr('id', 'resume-monthly-spend'))
        .toBeAbsent()
        .click(Locator.attr('id', 'resume-run-run-exhausted'))
        // Resuming spends, so a person is asked first in the page dialog: nothing runs before their yes.
        .resolve(AskResume, BudgetsMessage.ResumeConfirmed({ id: 'monthly-spend', runId: 'run-exhausted', mode: 'paused' }))
        .expectExact(ResumeHeldRun.make({ id: 'monthly-spend', runId: 'run-exhausted', mode: 'paused' }))
        // Resumed: the run is no longer held, so the row drops its card and the scene's other two rows stay.
        .resolve(
          ResumeHeldRun,
          BudgetsMessage.Loaded({
            entries: [...entriesOf('budgets-populated')],
            statuses: statusesOf('budgets-populated').filter(status => status.held.length === 0),
          }),
        )
        .expect(Locator.attr('id', 'resume-run-run-exhausted'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a stored budget ships Remove, and a failed write shows why as an alert', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-populated'))
        .click(Locator.attr('id', 'remove-agent-calls'))
        .expectExact(RemoveBudget.make({ id: 'agent-calls' }))
        .resolve(RemoveBudget, BudgetsMessage.Failed({ message: errorOf('budgets-error') }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(errorOf('budgets-error'))
    }),
  )

  it.effect('scene: a read that fails says why, claims no empty list, and New budget still opens the form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, BudgetsMessage.Failed({ message: errorOf('budgets-error') }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(errorOf('budgets-error'))
        .expect(Locator.attr('data-budgets-empty'))
        .toBeAbsent()
        .click(newBudget)
        .resolve(HtmlCommand.Focus, { found: false })
        .expect(Locator.attr('id', 'budget-save'))
        .toExist()
    }),
  )

  it.effect('story: a form save stores the budget and tells the page, and a run refresh reads the statuses again', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(BudgetsNoDeps, {})
      assert.deepStrictEqual(s.subscriptions, ['budgetRefresh'])
      s.resolve(LoadBudget, loaded('budgets-empty')).send(BudgetsMessage.AddAsked()).resolve(HtmlCommand.Focus, { found: true }).send(BudgetsMessage.Saved())
      // Save is off until the sentence is true, so a press with no limit changes nothing and says nothing wrong.
      assert.strictEqual(s.model.error, '', 'no limit, nothing saved and nothing red')
      assert.strictEqual(s.model.busy, false, 'no save was sent')
      s.send(BudgetsMessage.Drafted({ field: 'limit', value: '25' }))
        .send(BudgetsMessage.Saved())
        .expectExact(SaveBudget.make({ draft: { id: '', scope: 'installation', metric: 'costMicros', window: 'month', limit: '25' } }))
        .resolve(SaveBudget, loaded('budgets-populated'))
      assert.strictEqual(s.model.statuses.length, 3)
      assert.isFalse(s.model.adding, 'a save that landed closes the form')
      s.send(BudgetsMessage.Refresh()).expectExact(LoadBudget)
      s.resolve(LoadBudget, loaded('budgets-empty'))
      assert.strictEqual(s.model.statuses.length, 0)
    }),
  )
})

describe('the Budgets panel is the budgets plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(budgetsUi.budgetsPanel, { _tag: 'PanelKind', plugin: 'budgets', id: 'budgets', title: 'Budgets', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(budgetsUi.budgetsPanel.source, { _tag: 'Island', module: '@notrecode/budgets/ui/budgets' })
    assert.notProperty(budgetsUi, 'budgetsSettingsSection')
  })

  it.effect('draws the shared panel page: the Budgets header above the budgets and the runs they hold', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-populated'))
        .expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Budgets')))
        .toExist()
        .expect(Locator.attr('id', 'budgets-list'))
        .toExist()
    }),
  )
})
