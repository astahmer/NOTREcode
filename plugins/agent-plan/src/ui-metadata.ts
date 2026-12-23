import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The plan's pinned step in the composer's dock (DSH's todo panel, first in the stack above the card): "Step 2 of 5 ·
 * Fix the rounding bug · 12s", opening every step with its glyph and how long it took. An island, so the page loads the
 * chip's code from the plugin's own `./ui/plan` export and the entry chunk carries none of it. One home per fact (owner
 * round 44): while the context column shows its Plan card, the card is the step's home and this line draws nothing.
 */
export const planStepChip = {
  _tag: 'SlotItem',
  plugin: 'agent-plan',
  slot: 'thread.composer.dock',
  id: 'agent-plan.pinned-step',
  before: ['goals.row'],
  when: [{ param: 'context', not: 'column' }],
  folds: true,
  title: 'Plan',
  source: { _tag: 'Island', module: '@notrecode/agent-plan/ui/plan' },
} satisfies UiContribution

/** What the pinned step says while it is folded into the thread's one line: "Step 2 of 5", until the plan is done. */
export const planBand = {
  _tag: 'ThreadBand',
  plugin: 'agent-plan',
  id: 'plan',
  title: 'Plan',
  rank: 20,
  query: { operation: 'todos.get', input: { threadId: '{threadId}' } },
  counts: [{ when: { field: 'current' }, text: ['{label}'] }],
} satisfies UiContribution

/**
 * DSH's plan progress at the start of the thread's top bar (owner round 5): "3/7 done ⌄", opening the steps. First in
 * `thread.header.lead`, before the ports a thread's processes listen on.
 */
export const planProgressChip = {
  _tag: 'SlotItem',
  plugin: 'agent-plan',
  slot: 'thread.header.lead',
  id: 'agent-plan.progress',
  // The bar's start group is ordered by rank, so neither plugin names the other: plan 100, ports 200.
  rank: 100,
  title: 'Plan progress',
  source: { _tag: 'Island', module: '@notrecode/agent-plan/ui/plan-progress' },
} satisfies UiContribution

/**
 * The plan card in the transcript, under the plan tool's own row (`timeline.card:todos.write`): DSH's plan card (owner
 * 2026-12-12, `dsh-cards` batch), the steps as flat rows with a status glyph, the step's title and how long it took, the
 * step in flight in the foreground, and a fold for a plan longer than six steps. An island, so the page loads it from
 * the plugin's own `./ui/plan-card` export; the row above it is the card's header, so the body carries no frame.
 */
export const planCallCard = {
  _tag: 'SlotItem',
  plugin: 'agent-plan',
  slot: 'timeline.card:todos.write',
  id: 'agent-plan.plan-card',
  title: 'Plan',
  source: { _tag: 'Island', module: '@notrecode/agent-plan/ui/plan-card' },
} satisfies UiContribution

/**
 * The context column's Plan card (owner round 39; the round 38 header decision moves the plan step out of the header):
 * "Step 2 of 5" and every step with its mark, shown while a step is still to do. Steps done since the viewer last read
 * the thread are counted beside the title.
 */
export const planCard = {
  _tag: 'ContextCard',
  plugin: 'agent-plan',
  id: 'plan',
  title: 'Plan',
  icon: 'plan',
  rank: 150,
  query: { operation: 'todos.get', input: { threadId: '{threadId}' } },
  has: { field: 'current' },
  summary: ['{label}'],
  // A narrow pane keeps the step on its own line above the composer (`planStepChip`): the strip naming it too read it
  // twice (round 44 council).
  strip: false,
  delta: { list: 'steps', at: 'completedAt', label: ['{count} done since you looked'] },
  rows: { list: 'steps', label: ['{content}'], state: 'status' },
} satisfies UiContribution
