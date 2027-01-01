import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * DSH's per-turn subagent rows (owner item 2): under a finished turn, every subagent it started — a notrecode delegation
 * or the external CLI's own `Agent` call — with its state, its task and its outcome or elapsed time; a press opens it.
 */
export const turnSubagentsItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'timeline.turn.footer',
  id: 'delegation.turn',
  title: 'Subagents of this turn',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/turn-subagents' },
} satisfies UiContribution

/**
 * The thread's subagents as one row above the composer, folded into the thread's one line with the other bands (owner,
 * 2026-12-24): the running turn's own and whoever an earlier turn started that still works, from the first one until they
 * settled and the turn ended. In `thread.composer.dock` under the processes (110) and above the goal (200).
 */
export const threadSubagentsItem = {
  ...turnSubagentsItem,
  slot: 'thread.composer.dock',
  id: 'delegation.subagents',
  rank: 120,
  folds: true,
  title: 'Subagents',
} satisfies UiContribution

/** What the row says while it is folded into the thread's one line: how many work and, apart, how many only wait. */
export const subagentsBand = {
  _tag: 'ThreadBand',
  plugin: 'delegation',
  id: 'subagents',
  title: 'Subagents',
  rank: 40,
  query: {
    operation: 'delegation.threadSubagents',
    // The read takes the one thread, the watch a list of them.
    input: { threadId: '{threadId}', threads: ['{threadId}'] },
    watch: 'delegation.subagentsWatch',
  },
  live: [
    { when: { field: 'running' }, text: ['{running|plural:subagent|subagents} running'] },
    { when: { field: 'waiting' }, text: ['{waiting|plural:subagent|subagents} waiting'] },
  ],
  // Only the ones that work stand in the jump row: a waiting child is live too, never its own button.
  edge: { icon: 'users', when: { field: 'running' }, text: ['{running|plural:subagent|subagents}'], strip: 'subagents' },
} satisfies UiContribution

/**
 * A working thread's subagents under its row in the thread list (`thread.row.children`), as dshfiles lists them: the
 * running turn's delegations and the CLI's own `Agent` calls, read by `delegation.running`.
 */
export const rowSubagentsItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'thread.row.children',
  id: 'delegation.row',
  rank: 100,
  title: 'Running subagents',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/row-subagents' },
} satisfies UiContribution

/**
 * The rest of a subagent call's timeline row, as dshfiles reads it (owner 2026-12-14): a launch's model and "Done · 1h
 * 19m", a message's recipient and "Message delivered" (`delegation.callSubagents`). Claude Code's launch tools and the
 * one it writes to a running subagent with.
 */
export const callSubagentItems = ['Agent', 'Task', 'SendMessage'].map(
  tool =>
    ({
      _tag: 'SlotItem',
      plugin: 'delegation',
      slot: `timeline.tool.meta:${tool}`,
      id: `delegation.call.${tool}`,
      title: 'Subagent call',
      source: { _tag: 'Island', module: '@notrecode/delegation/ui/call-subagent' },
    }) satisfies UiContribution,
)

/**
 * A card of follow-up tasks an agent suggests to a person (`delegation.suggestTasks`): each row is started from the card
 * with Start session, Do it here, Options or Start all; a started row opens its thread in a tab.
 */
export const suggestedTasksItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'timeline.part:delegation.suggestedTasks',
  id: 'delegation.suggestedTasks',
  title: 'Suggested tasks',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/suggested-tasks' },
} satisfies UiContribution

/**
 * The subagents' reports in the coordinator's thread (owner 2026-12-16): each `delegation.results` part draws the
 * reporting subagents by title, outcome and one-line result (a failed one says what failed), and consecutive reports group
 * into one row (`group`) instead of a stack of identical "subagent reported back" lines.
 */
export const resultsNoticeItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'timeline.part:delegation.results',
  id: 'delegation.results',
  title: 'Subagent results',
  group: true,
  brief: true,
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/results-notice' },
} satisfies UiContribution

/**
 * The context column's Subagents card (owner 2026-12-13, t3code's and Claude's right-side cards): the thread's working
 * subagents and its recent settled ones, counted by state (running and finished); a press opens one in its own tab, or
 * focuses the one already open. After where the thread runs and its changes, before its review and work.
 */
export const subagentsCard = {
  _tag: 'ContextCard',
  plugin: 'delegation',
  id: 'subagents',
  title: 'Subagents',
  icon: 'users',
  rank: 250,
  // The thread's line and its Subagents row say it above the composer already.
  strip: false,
  // A subagent works on its own thread: nothing on this one says that it ended, and the count stood wrong for up to 30 s.
  query: {
    operation: 'delegation.threadSubagents',
    input: { threadId: '{threadId}' },
    watch: 'delegation.subagentsWatch',
    watchInput: { threads: ['{threadId}'] },
  },
  has: { field: 'rows' },
  summary: ['{runningText} · {finishedText}', '{runningText}', '{finishedText}', '{count|plural:subagent|subagents}'],
  rows: {
    list: 'rows',
    label: ['{name}'],
    // The row's value slot holds its live time, so its model and login lead the detail line.
    detail: [
      '{modelName} · {account} · Waiting · {waitingOn}',
      '{modelName} · Waiting · {waitingOn}',
      'Waiting · {waitingOn}',
      '{modelName} · {account} · {current}',
      '{modelName} · {current}',
      '{current}',
      '{modelName} · {account} · {result}',
      '{modelName} · {result}',
      '{result}',
      '{modelName} · {account}',
      '{modelName}',
    ],
    state: 'mark',
    since: 'since',
    open: {
      command: 'page.panel.open',
      input: { kind: '{openKind}', params: { threadId: '{openThreadId}' } },
    },
  },
} satisfies UiContribution

/**
 * The Subagents card's body in the context column (`context.card:<card>`, owner 2026-12-16): the same expandable rows
 * the composer's expanded list draws (`subagent-list.ts`), active ones with their live step and elapsed time, in place
 * of the card's generic rows.
 */
export const subagentsCardBody = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'context.card:delegation.subagents',
  id: 'delegation.subagents.body',
  title: 'Subagents',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/subagents-card' },
} satisfies UiContribution

/**
 * The context column's Background commands card (owner 2026-12-14: "you said a background job started but I can't see it
 * anywhere"): the thread's commands its agent runs in the background (`Bash` with `run_in_background`, `Monitor`), and
 * the jobs of NOTREcode's own agent, each with its live time while it runs, a Stop, and how it ended for a while after.
 * After the subagents, as their sibling. Stop is one press, as Stop is on the turn: it ends that command alone.
 */
export const backgroundJobsCard = {
  _tag: 'ContextCard',
  plugin: 'delegation',
  id: 'background-jobs',
  title: 'Background commands',
  icon: 'terminal',
  rank: 260,
  query: { operation: 'delegation.threadBackgroundJobs', input: { threadId: '{threadId}' } },
  has: { field: 'rows' },
  summary: ['{countText}'],
  rows: {
    list: 'rows',
    label: ['{name}'],
    detail: ['{command}'],
    value: ['{outcome}'],
    state: 'mark',
    since: 'since',
    actions: [
      {
        id: 'stop',
        title: 'Stop',
        icon: 'stop',
        busy: 'Stopping…',
        command: 'page.delegation.stopbackgroundcommand',
        input: { threadId: '{threadId}', id: '{id}' },
        when: { field: 'mark', equals: 'running' },
      },
    ],
  },
} satisfies UiContribution

/** Stop on one background command of a thread (`agent.stopBackgroundCommand`): the turn and every other command go on. */
export const stopBackgroundCommand = {
  _tag: 'PageCommand',
  plugin: 'delegation',
  id: 'page.delegation.stopbackgroundcommand',
  title: 'Stop a background command',
  description:
    'Stops the background command `id` of the thread `threadId` (`agent.stopBackgroundCommand`), as `delegation.threadBackgroundJobs` lists it. The turn and every other background command go on. Runs only when the person asked.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString, id: Schema.NonEmptyString })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'agent.stopBackgroundCommand', input: { threadId: '{input.threadId}', id: '{input.id}' } },
} satisfies UiContribution
