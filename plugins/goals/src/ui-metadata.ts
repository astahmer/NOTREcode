import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Goals panel as data (`plans/work/plugin-ui.md` §7, row `goals`): the palette opens it, and the shell loads its
 * code only then, from the plugin's own `./ui/goals` export — nothing of the panel is in the page's entry chunk.
 *
 * `multiple: true`: two goals panels are two independent lists (their own selection, their own open goal), which is
 * what a second panel of one kind means (writing plugins, rule 7).
 */
export const goalsPanel = {
  _tag: 'PanelKind',
  plugin: 'goals',
  id: 'goals',
  title: 'Goals',
  category: 'work',
  description: 'Long-running objectives agents keep working on.',
  icon: 'target',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/goals/ui/goals' },
} satisfies UiContribution

/**
 * DSH's Ongoing Goal row in the stack above the composer (owner rounds 6 and 10): the thread's goal with edit, stop and
 * pause / resume. In `thread.composer.dock` under the subagents (120) and above the reminders (300).
 */
export const goalRowItem = {
  _tag: 'SlotItem',
  plugin: 'goals',
  slot: 'thread.composer.dock',
  id: 'goals.row',
  rank: 200,
  title: 'Goal',
  source: { _tag: 'Island', module: '@notrecode/goals/ui/goal-row' },
} satisfies UiContribution

/**
 * The thread's running goal in its context column (owner, 2026-12-18): what it is trying to do, how far its rounds got
 * and why it is paused or blocked, folded to one line until read. It shows only while a goal exists, so a profile that
 * ships goals off never meets an empty card.
 */
export const goalCard = {
  _tag: 'ContextCard',
  plugin: 'goals',
  id: 'goal',
  title: 'Goal',
  icon: 'target',
  rank: 310,
  query: { operation: 'goals.get', input: { threadId: '{threadId}' } },
  has: { field: 'goal' },
  // A paused or blocked goal is what a person must look at; the reason is why it stopped.
  needs: { field: 'goal.reason', reason: ['{goal.phase} · {goal.reason}'] },
  summary: ['{goal.rounds}/{goal.maxRounds} rounds · {goal.phase}'],
  facts: [
    { label: 'Objective', value: ['{goal.objective}'] },
    { label: 'Evidence', value: ['{goal.evidence}'] },
    { label: 'Why it stopped', value: ['{goal.reason}'] },
  ],
} satisfies UiContribution

/**
 * The open thread's goal on the status line: rounds spent of its budget and its phase, drawn by every client's generic
 * status-item reader. A thread with no goal fills no label, so the chip draws nothing.
 */
export const goalStatusItem = {
  _tag: 'StatusItem',
  plugin: 'goals',
  id: 'goal',
  title: 'Goal',
  query: { operation: 'goals.get', input: { threadId: '{threadId}' } },
  label: ['goal {goal.rounds}/{goal.maxRounds} {goal.phase}'],
} satisfies UiContribution

const goalCommand = (options: { readonly verb: string; readonly title: string; readonly description: string; readonly icon: string }) =>
  ({
    _tag: 'ComposerCommand',
    plugin: 'goals',
    id: `goal-${options.verb}`,
    slash: `goal-${options.verb}`,
    title: options.title,
    description: options.description,
    icon: options.icon,
    section: 'thread',
    run: { _tag: 'Operation', operation: `goals.${options.verb}`, input: { threadId: '{threadId}' } },
    needsThread: true,
  }) satisfies UiContribution

/**
 * Pause, resume and complete the open thread's goal from any composer. The operation decides which applies to the goal's
 * phase, and `goals.complete` takes the person's own evidence (its form opens on the bare command, or
 * `/goal-complete --evidence "…"`).
 */
export const goalCommands = [
  goalCommand({ verb: 'pause', title: 'Pause the goal', description: 'No more rounds until it is resumed; its rounds and budget are kept.', icon: 'pause' }),
  goalCommand({ verb: 'resume', title: 'Resume the goal', description: 'Continue a paused or blocked goal.', icon: 'play' }),
  goalCommand({ verb: 'complete', title: 'Complete the goal', description: 'Mark it done, with the evidence that proves it.', icon: 'circleCheck' }),
]
