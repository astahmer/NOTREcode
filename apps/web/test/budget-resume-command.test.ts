// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { BudgetStatus } from '@notrecode/budgets/contracts'
import { resumedNote, resumedRunNote } from '@notrecode/budgets/resume-notes'
import { AskResume, BudgetsMessage, BudgetsNoDeps, LoadBudget, ResumeBudget } from '@notrecode/budgets/ui/budgets'
import { budgetChipItem, budgetPageCommands } from '@notrecode/budgets/ui-metadata'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Schema } from 'effect'
import { loadShellActions } from '../src/web/views/palette.ts'

/**
 * Resuming a held run is one action, said one way (night review 2026-11-30, row 38). Budget resume used
 * to exist twice: the palette invoked `budgets.resume` with no confirm and reported its own "N resumed", while Settings ›
 * Budgets asked first and said what came of every run it released or could not continue. Settings › Budgets now holds the
 * one note formatter both surfaces use. The commands are the budgets plugin's own `PageCommand`s (`page.budgets.resume`,
 * `page.budgets.resumerun` for a paused run, `page.budgets.retryrun` for a refused call), not the shell's.
 *
 * Each command stays human-only: continuing a run spends against a budget that is probably still exhausted, and the confirm
 * that says so is a person's answer, never an agent's.
 */

const now = 1_766_000_000_000
const day = 86_400_000

const status = Schema.decodeUnknownSync(BudgetStatus)({
  id: 'monthly-spend',
  scope: 'installation',
  subject: null,
  metric: 'costMicros',
  window: 'month',
  spent: 5_200_000,
  limit: 5_000_000,
  remaining: 0,
  percent: 104,
  state: 'exhausted',
  windowStart: now - day,
  windowEnd: now + day,
  forecast: null,
  until: null,
  windows: null,
  overrides: 0,
  held: [
    { runId: 'run-parked', mode: 'paused', reason: 'the budget is exhausted', at: now - 120_000 },
    { runId: 'run-refused', mode: 'refused', reason: 'the call over the limit was refused', at: now - 60_000 },
  ],
})

/** Everything a whole-budget resume reports: two continued, one released, one it could not continue. */
const outcome = {
  resumed: ['run-parked', 'run-refused'],
  released: ['run-stale'],
  failed: [{ runId: 'run-stuck', error: 'the budget refused it again' }],
} as const

const actions = (await Effect.runPromise(loadShellActions))()
const decodeContribution = Schema.decodeUnknownSync(UiContribution)

describe('the budgets plugin owns its resume commands', () => {
  const commands = new Map(budgetPageCommands.map(command => [command.id, command]))

  it('each held-run action is one human page command over one operation, and the page names none of them', () => {
    for (const command of budgetPageCommands) {
      assert.doesNotThrow(() => decodeContribution(command), `${command.id} is a valid PageCommand`)
      assert.equal(command.authority, 'human', `${command.id}: resuming spends, so a person answers the confirm`)
      assert.match(command.description, /Run only when the user asked/u)
    }
    assert.deepEqual(commands.get('page.budgets.resume')?.run, { _tag: 'Operation', operation: 'budgets.resume', input: { id: '{input.budgetId}' } })
    // A paused run resumes and a refused one retries its call: two commands, so neither takes a mode it could mistype.
    assert.deepEqual(commands.get('page.budgets.resumerun')?.run, { _tag: 'Operation', operation: 'runs.resume', input: { runId: '{input.runId}' } })
    assert.deepEqual(commands.get('page.budgets.retryrun')?.run, { _tag: 'Operation', operation: 'runs.retry', input: { runId: '{input.runId}' } })
    assert.notInclude(
      actions.map(action => action.name),
      'budget.resume',
      'the shell keeps no budget command of its own',
    )
  })

  it("the header chip is the budgets plugin's item in the thread header, where the shell's own chip was", () => {
    assert.doesNotThrow(() => decodeContribution(budgetChipItem))
    assert.deepInclude(budgetChipItem, { slot: 'thread.header', rank: 400, source: { _tag: 'Island', module: '@notrecode/budgets/ui/chip' } })
  })
})

describe('one resume, one note', () => {
  it('says what a whole-budget resume did, for every part of its outcome', () => {
    assert.equal(
      resumedNote(outcome),
      '2 resumed: run-parked, run-refused · 1 released, no longer held: run-stale · run-stuck could not resume — the budget refused it again',
    )
    // The words `test/budgets-resume.effect.test.ts` has always read off the panel, from the one formatter.
    assert.equal(resumedNote({ resumed: ['run-parked', 'run-refused'], released: [], failed: [] }), '2 resumed: run-parked, run-refused')
    assert.equal(resumedNote({ resumed: [], released: [], failed: [] }), 'No run resumed.')
  })

  it('says what one run’s resume or retry did, in the mode that ran it', () => {
    assert.equal(
      resumedRunNote({ budgetId: 'monthly-spend', runId: 'run-parked', mode: 'paused' }),
      'run-parked resumed — its next call is checked against monthly-spend again.',
    )
    assert.equal(
      resumedRunNote({ budgetId: 'monthly-spend', runId: 'run-refused', mode: 'refused' }),
      'run-refused retried — its next call is checked against monthly-spend again.',
    )
  })

  it.effect('scene: Settings › Budgets shows that note, where the row that asked for it was', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(BudgetsNoDeps, {})
      s.resolve(LoadBudget, BudgetsMessage.Loaded({ entries: [], statuses: [status] }))
        .click(Locator.attr('id', 'resume-monthly-spend'))
        .resolve(AskResume, BudgetsMessage.ResumeConfirmed({ id: 'monthly-spend', runId: null, mode: null }))
        .expectExact(ResumeBudget.make({ id: 'monthly-spend' }))
        .resolve(ResumeBudget, BudgetsMessage.Loaded({ entries: [], statuses: [], note: resumedNote(outcome) }))
        .expect(HtmlLocator.role('status'))
        .toHaveText(resumedNote(outcome))
    }),
  )
})
