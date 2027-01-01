import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The Budgets panel: spend in each window and the runs the budgets hold, with their Resume. Status a person watches and
 * acts on, so a rail panel (`opensIn: 'main'`) while budgets is on; Settings › Budgets keeps the plugin's form.
 */
export const budgetsPanel = {
  _tag: 'PanelKind',
  plugin: 'budgets',
  id: 'budgets',
  title: 'Budgets',
  icon: 'pause',
  multiple: false,
  rail: true,
  opensIn: 'main',
  keywords: 'limit spend cost tokens pause held runs',
  description: 'Spend limits per window, and the runs they hold.',
  source: { _tag: 'Island', module: '@notrecode/budgets/ui/budgets' },
} satisfies UiContribution

/**
 * The thread header's budget chip: in the header region itself, at the rank the shell's own chip held (after the title,
 * before the actions), so it never folds behind the actions' `⋯`.
 */
export const budgetChipItem = {
  _tag: 'SlotItem',
  plugin: 'budgets',
  slot: 'thread.header',
  id: 'budgets.chip',
  title: 'Budget',
  rank: 400,
  source: { _tag: 'Island', module: '@notrecode/budgets/ui/chip' },
} satisfies UiContribution

/**
 * The open thread's fullest budget on a terminal status line (`budgets.status` answers fullest first): muted while it is
 * ok, a warning once it alerts, runs out or cannot be read. No budget on the thread draws nothing; with no thread open it
 * reads every budget, so an installation cap that holds runs still shows.
 */
export const budgetStatusItem = {
  _tag: 'StatusItem',
  plugin: 'budgets',
  id: 'thread',
  title: 'Budget',
  icon: 'pause',
  // Re-read on each counted call, quota reading or budget change (and every 5 min for a window that rolls over), never on a 30 s timer.
  query: { operation: 'budgets.status', input: { thread: '{threadId}' }, withoutThread: {}, watch: 'budgets.watch' },
  label: ['budget {0.percent}%'],
  tones: { field: '0.state', values: { alert: 'warning', exhausted: 'warning', unknown: 'warning' } },
} satisfies UiContribution

const BudgetIdInput = Schema.Struct({ budgetId: Schema.NonEmptyString })
const HeldRunInput = Schema.Struct({ budgetId: Schema.NonEmptyString, runId: Schema.NonEmptyString })

/**
 * Resuming what a budget holds spends against a budget that is probably still exhausted: a person decides it (the
 * Budgets panel asks first). Each is one operation, so the palette's answer, WebMCP and a replay say what it did.
 */
export const budgetPageCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'budgets',
    id: 'page.budgets.resume',
    title: 'Resume the runs a budget holds',
    description:
      'Resumes every run the budget `budgetId` paused or refused (`budgets.status` lists them); their next call is checked against it again. Runs only when the person asked.',
    input: PageCommands.input(BudgetIdInput),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'budgets.resume', input: { id: '{input.budgetId}' } },
    // "resume" in the palette reads budgets.status and offers one row per budget holding runs.
    rows: {
      operation: 'budgets.status',
      input: {},
      when: 'held',
      keywords: 'resume budget held runs paused',
      label: ['Resume runs held by {id}'],
      runWith: { budgetId: '{id}' },
    },
  },
  {
    _tag: 'PageCommand',
    plugin: 'budgets',
    id: 'page.budgets.resumerun',
    title: 'Resume one run a budget paused',
    description:
      'Resumes the run `runId` the budget `budgetId` paused (`budgets.status` lists each held run and its mode); its next call is checked again. Runs only when the person asked.',
    input: PageCommands.input(HeldRunInput),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'runs.resume', input: { runId: '{input.runId}' } },
  },
  {
    _tag: 'PageCommand',
    plugin: 'budgets',
    id: 'page.budgets.retryrun',
    title: 'Retry the call a budget refused',
    description:
      'Retries the call the budget `budgetId` refused in the run `runId` (a `refused` held run in `budgets.status`); it is checked again. Runs only when the person asked.',
    input: PageCommands.input(HeldRunInput),
    authority: 'human',
    run: { _tag: 'Operation', operation: 'runs.retry', input: { runId: '{input.runId}' } },
  },
] satisfies ReadonlyArray<UiContribution>
