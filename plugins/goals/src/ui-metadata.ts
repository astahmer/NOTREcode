import type { UiContribution } from '@notrecode/runtime-contracts/ui'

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
  folds: true,
  title: 'Goal',
  source: { _tag: 'Island', module: '@notrecode/goals/ui/goal-row' },
} satisfies UiContribution

/**
 * What the row says while it is folded into the thread's one line. A goal that stopped by itself needs the person; one
 * they paused is only counted (plans/work/web-thread-ux.md RM-4).
 */
export const goalBand = {
  _tag: 'ThreadBand',
  plugin: 'goals',
  id: 'goal',
  title: 'Goal',
  rank: 100,
  query: { operation: 'goals.get', input: { threadId: '{threadId}' }, watch: 'goals.watch' },
  needs: [
    { when: { field: 'goal.phase', equals: 'blocked' }, text: ['Goal blocked'] },
    { when: { field: 'goal.reason.code', equals: 'budget' }, text: ['Goal out of budget'] },
    { when: { field: 'goal.reason.code', equals: 'round-limit' }, text: ['Goal at its round limit'] },
  ],
  counts: [
    { when: { field: 'goal.phase', equals: 'active' }, text: ['1 goal'] },
    { when: { field: 'goal.phase', equals: 'paused' }, text: ['1 goal paused'] },
    { when: { field: 'goal.phase', equals: 'complete' }, text: ['1 goal done'] },
  ],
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
  strip: false,
  query: { operation: 'goals.get', input: { threadId: '{threadId}' }, watch: 'goals.watch' },
  has: { field: 'goal' },
  // A paused or blocked goal is what a person must look at: the head says which, and the facts below say why it stopped,
  // once, the same way the row draws it.
  needs: { field: 'goal.reason', reason: ['{goal.phase}'] },
  summary: ['{goal.rounds}/{goal.maxRounds} rounds · {goal.phase}'],
  facts: [
    { label: 'Objective', value: ['{goal.objective}'] },
    // A card's summary is its folded line, so an open card borrows its rounds from the facts instead.
    { label: 'Rounds', value: ['{goal.rounds} of {goal.maxRounds}'] },
    { label: 'Evidence', value: ['{goal.evidence}'] },
    { label: 'Why it stopped', value: ['{goal.reason.code}: {goal.reason.message}'] },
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
