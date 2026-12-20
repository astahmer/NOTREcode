// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { BudgetEntry, BudgetStatus } from '../src/contracts.ts'
import { Effect, Schema } from 'effect'
import scenes from '../ui/scenes.ts'
import { BudgetsMessage, BudgetsNoDeps, LoadBudget, SaveBudget } from '../src/ui/budgets.ts'

/**
 * Settings › Budgets, the new-budget form after the r85 forms round (owner: "HORRIBLE", a 15-field form, red borders
 * before anything was typed, a validation sentence floating above). The form asks three things and says what it
 * builds as a sentence, which is also its own gate: Save is off until the sentence is true, a failure is one line
 * under the field it belongs to, and the name is only for the few budgets that need one.
 */

/** The success fixture of one operation in one scene: the same fixtures the browser showcase renders. */
const outputOf = (scene: string, operation: string) => scenes.scenes.find(each => each.id === scene)?.fixtures.find(each => each.operation === operation)?.reply

const loaded = (scene: string) => {
  const entries = outputOf(scene, 'budgets.list')
  const statuses = outputOf(scene, 'budgets.status')
  if (entries === undefined || !entries.ok || statuses === undefined || !statuses.ok)
    throw new Error(`scene ${scene} does not answer budgets.list and budgets.status`)
  return BudgetsMessage.Loaded({
    entries: [...Schema.decodeUnknownSync(Schema.Array(BudgetEntry))(entries.output)],
    statuses: [...Schema.decodeUnknownSync(Schema.Array(BudgetStatus))(statuses.output)],
  })
}

const newBudget = HtmlLocator.role('button', { name: 'New budget' })

const form = Locator.attr('id', 'budget-form-card')
/** One control inside the open form card: `inForm(Locator.attr('id', 'budget-limit'))`. */
const inForm = (target: Locator.Locator) => Locator.inside(form, target)

describe('Settings › Budgets, a budget is three questions and one sentence', () => {
  it.effect('the sentence follows the draft: what it counts, the window, who, and the limit in its own unit', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-empty'))
        .click(newBudget)
        .resolve(HtmlCommand.Focus, { found: false })
        .expect(form)
        .toExist()
        // A blank draft is already a true sentence: nothing is red until a person typed something wrong.
        .expect(Locator.attr('id', 'budget-sentence'))
        .toExist()
        .expect(Locator.attr('id', 'budget-sentence'))
        .toHaveText(/Spend each month, for the installation: set an amount/iu)
        .expect(Locator.attr('id', 'budget-problem'))
        .toBeAbsent()
        .type(inForm(Locator.attr('id', 'budget-limit')), '25')
        .expect(Locator.attr('id', 'budget-sentence'))
        .toHaveText(/Spend at most \$25 each month for the installation/iu)
        // The unit belongs to the field: a dollar amount asks for dollars, and never for micro-dollars.
        .expect(Locator.attr('id', 'budget-unit'))
        .toHaveText('$')
      s.click(inForm(Locator.attr('data-choice-metric', 'tokens')))
      s.expect(Locator.attr('id', 'budget-sentence'))
        .toHaveText(/Use at most 25 tokens each month for the installation/iu)
        .expect(Locator.attr('id', 'budget-unit'))
        .toBeAbsent()
    }),
  )

  it.effect('the threshold sentence says when it warns and when it stops, in the limit’s unit', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-empty'))
        .click(newBudget)
        .resolve(HtmlCommand.Focus, { found: false })
        .type(inForm(Locator.attr('id', 'budget-limit')), '25')
        .expect(Locator.attr('id', 'budget-thresholds'))
        .toHaveText(/Warn at 80% \(\$20\), stop runs at 100% \(\$25\)/iu)
    }),
  )

  it.effect('a wrong limit is one line under the field, and Save is off until the form is true', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-empty'))
        .click(newBudget)
        .resolve(HtmlCommand.Focus, { found: false })
        // Nothing typed: Save waits, nothing is red, nothing floats above the form.
        .expect(inForm(Locator.attr('id', 'budget-save')))
        .toHaveAttribute('data-disabled', '')
        .expect(Locator.attr('id', 'budget-problem'))
        .toBeAbsent()
        .type(inForm(Locator.attr('id', 'budget-limit')), '-3')
        .expect(Locator.attr('id', 'budget-problem'))
        .toHaveText(/A limit is a number above zero/iu)
        .type(inForm(Locator.attr('id', 'budget-limit')), '25')
        .expect(Locator.attr('id', 'budget-problem'))
        .toBeAbsent()
      // With the amount fixed the sentence is true, and nothing is red any more.
      s.expect(inForm(Locator.attr('id', 'budget-save'))).toExist()
    }),
  )

  it.effect('Save sits with the amount, and saving sends exactly the draft the sentence described', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-empty'))
        .click(newBudget)
        .resolve(HtmlCommand.Focus, { found: false })
        .expect(inForm(Locator.attr('id', 'budget-save')))
        .toExist()
        .type(inForm(Locator.attr('id', 'budget-limit')), '25')
        .click(Locator.inside(form, Locator.attr('id', 'budget-save')))
        .expectExact(SaveBudget.make({ draft: { id: '', scope: 'installation', metric: 'costMicros', window: 'month', limit: '25' } }))
        .resolve(SaveBudget, loaded('budgets-populated'))
        .expect(form)
        .toBeAbsent()
    }),
  )

  it.effect('the name is folded away, and the form names the budget for whoever never opens it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, loaded('budgets-empty'))
        .click(newBudget)
        .resolve(HtmlCommand.Focus, { found: false })
        .expect(inForm(Locator.attr('id', 'budget-name')))
        .toBeAbsent()
        .click(inForm(HtmlLocator.role('button', { name: 'Name this budget…' })))
        .expect(Locator.attr('id', 'budget-name'))
        .toHaveAttribute('placeholder', draftPlaceholder)
    }),
  )
})

/** The placeholder the folded name field carries: the id the budget would get. */
const draftPlaceholder = 'spend-month'
