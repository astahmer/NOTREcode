import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution, UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import type { ThreadAutomationsPlacement } from './settings.ts'

/** The wake-ups the page offers for the focused thread: `wake.me` on a timer, after one of these. */
const RemindAfter = Schema.Literals(['30m', '2h', '1d'])

/**
 * "Remind me about this thread" (DSH's thread reminders): a page command the palette lists for the focused thread and a
 * person runs. It arms `wake.me` on a timer for that thread; the thread's automations part above the composer and its
 * context card list it.
 */
export const remindCommand = {
  _tag: 'PageCommand',
  plugin: 'triggers',
  id: 'page.triggers.remind',
  title: 'Remind me about this thread',
  description:
    "Wakes the focused thread after 30 minutes, 2 hours or a day (`wake.me` on a timer); the reminder shows in the thread's triggers above the composer and in its context card. Runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({ after: RemindAfter })),
  authority: 'human',
  needsThread: true,
  run: { _tag: 'Operation', operation: 'wake.me', input: { threadId: '{threadId}', on: 'timer', target: '{input.after}' } },
  palette: [
    { label: 'Remind me in 30 minutes', icon: 'clock', keywords: 'wake reminder timer later', input: { after: '30m' }, onQuery: true },
    { label: 'Remind me in 2 hours', icon: 'clock', keywords: 'wake reminder timer later', input: { after: '2h' }, onQuery: true },
    { label: 'Remind me tomorrow', icon: 'clock', keywords: 'wake reminder timer later day', input: { after: '1d' }, onQuery: true },
  ],
} satisfies UiContribution

const TriggerIdInput = Schema.Struct({ triggerId: Schema.NonEmptyString })

/**
 * Run now on a thread's automation, as its dock row and context card do: fires the trigger once through its own checks
 * and keeps it armed. The web column's action runs the same page command the palette and WebMCP do.
 */
export const runTriggerCommand = {
  _tag: 'PageCommand',
  plugin: 'triggers',
  id: 'page.triggers.run',
  title: 'Run a trigger now',
  description:
    'Runs the trigger `triggerId` now (`triggers.runNow`) with a test event, through the same filter, dedup, rate limit and loop checks, and keeps it armed. Runs only when the person asked.',
  input: PageCommands.input(TriggerIdInput),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'triggers.runNow', input: { id: '{input.triggerId}', summary: 'run now from the thread' } },
} satisfies UiContribution

/** Cancel on a thread's automation: disarms the trigger without deleting it or its history (`triggers.enable` reverses it). */
export const cancelTriggerCommand = {
  _tag: 'PageCommand',
  plugin: 'triggers',
  id: 'page.triggers.cancel',
  title: 'Disable a trigger',
  description:
    'Disables the trigger `triggerId` (`triggers.disable`) without deleting it or its history; `triggers.enable` enables it again. Runs only when the person asked.',
  input: PageCommands.input(TriggerIdInput),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'triggers.disable', input: { id: '{input.triggerId}' } },
} satisfies UiContribution

/**
 * The thread's automations in the stack above the composer (DSH's thread automations): under the goal (200), above the
 * queue (400). A thread with nothing armed draws nothing.
 */
export const threadRemindersItem = {
  _tag: 'SlotItem',
  plugin: 'triggers',
  slot: 'thread.composer.dock',
  id: 'triggers.reminders',
  rank: 300,
  folds: true,
  title: 'Triggers',
  source: { _tag: 'Island', module: '@notrecode/triggers/ui/thread-reminders' },
} satisfies UiContribution

/**
 * What the automations say while they are folded into the thread's one line: how many are armed, or, with none armed, how
 * many archiving the thread turned off, so a restored thread shows there is something to turn on again.
 */
export const threadAutomationsBand = {
  _tag: 'ThreadBand',
  plugin: 'triggers',
  id: 'automations',
  title: 'Triggers',
  rank: 200,
  query: { operation: 'triggers.list', input: { threadId: '{threadId}', spentLimit: 0 }, watch: 'triggers.watch' },
  counts: [
    { where: { field: 'enabled', equals: true }, text: ['{count|plural:trigger|triggers}'] },
    { where: { field: 'offBy', equals: 'archive' }, text: ['{count|plural:trigger|triggers} disabled'] },
  ],
} satisfies UiContribution

/**
 * The thread's automations in the right context column (t3code's and Claude's right-side cards): what each armed
 * trigger will do (its prompt or title) and when it next fires, with the same Run now and Cancel as the folded line's
 * rows. A thread with nothing armed shows no card.
 */
export const threadAutomationsCard = {
  _tag: 'ContextCard',
  plugin: 'triggers',
  id: 'automations',
  title: 'Triggers',
  icon: 'clock',
  rank: 320,
  query: { operation: 'triggers.list', input: { threadId: '{threadId}', enabled: true }, watch: 'triggers.watch' },
  summary: ['{count}'],
  rows: {
    label: ['{title}'],
    detail: ['{nextText}', '{summary}', '{problem}'],
    actions: [
      { id: 'run', title: 'Run now', icon: 'play', command: 'page.triggers.run', input: { triggerId: '{id}' } },
      { id: 'cancel', title: 'Disable', icon: 'close', command: 'page.triggers.cancel', input: { triggerId: '{id}' } },
    ],
  },
} satisfies UiContribution

/**
 * The Automations card's body (`context.card:triggers.automations`, owner 2026-12-18): Active, All and Past runs tabs,
 * and a hover card per automation, in place of the card's generic rows (`ui/automations-card.ts`).
 */
export const threadAutomationsCardBody = {
  _tag: 'SlotItem',
  plugin: 'triggers',
  slot: 'context.card:triggers.automations',
  id: 'triggers.automations.body',
  title: 'Triggers',
  source: { _tag: 'Island', module: '@notrecode/triggers/ui/automations-card' },
} satisfies UiContribution

/**
 * Where a thread shows its automations (owner 2026-12-17: "we need both"), `threadAutomations` in `TriggersConfig`: the
 * folded line above the composer, the context column's card, both, or neither. With both, the card stays out of a narrow
 * pane's one-line strip, which sat right under the folded line and repeated its count (council 2026-12-17, 3/3).
 */
export const threadAutomationsEntries = (placement: ThreadAutomationsPlacement): ReadonlyArray<UiDeclaration> => {
  if (placement === 'none') return []
  if (placement === 'banner') return [threadRemindersItem, threadAutomationsBand]
  if (placement === 'card') return [threadAutomationsCard, threadAutomationsCardBody]
  return [threadRemindersItem, threadAutomationsBand, { ...threadAutomationsCard, strip: false }, threadAutomationsCardBody]
}

/**
 * The Triggers panel: every trigger this installation has, not one thread's, with each one's history. `rail: true` gives
 * it a tab in the left rail; the palette opens it in the main area (`opensIn: 'main'`). Settings › Triggers keeps only the
 * plugin's configuration (`TriggersConfig`: supervision, reconcile cadence, loop depth, webhooks).
 */
export const triggersPanel = {
  _tag: 'PanelKind',
  plugin: 'triggers',
  id: 'triggers',
  title: 'Triggers',
  icon: 'clock',
  multiple: false,
  params: ['triggerId'],
  rail: true,
  opensIn: 'main',
  description: 'Schedules and events that start work, with each trigger’s history.',
  keywords: 'triggers schedules cron events wake history',
  source: { _tag: 'Island', module: '@notrecode/triggers/ui/triggers' },
} satisfies UiContribution

/** The id `triggers.create` gives a trigger (`trg_` and eight hex digits). */
const triggerIdPattern = '^trg_[0-9a-f]{8}$'

/** A trigger id a message names bare (`trg_ae18f58e`): the chip names the trigger and opens it in the Triggers panel. */
export const triggerIdChip = {
  _tag: 'SlotItem',
  plugin: 'triggers',
  slot: 'markdown.inline:id',
  id: 'triggers.trigger-id',
  title: 'Trigger',
  when: [{ param: 'value', matches: triggerIdPattern }],
  source: { _tag: 'Island', module: '@notrecode/triggers/ui/trigger-chip' },
} satisfies UiContribution

/** The same id written as inline code (`` `trg_ae18f58e` ``). */
export const triggerCodeChip = { ...triggerIdChip, slot: 'markdown.inline:code', id: 'triggers.trigger-code' } satisfies UiContribution

/** A trigger's wake-up in a thread: a card naming the trigger and its schedule over the prompt, as a mail is drawn. */
export const triggerFireCard = {
  _tag: 'SlotItem',
  plugin: 'triggers',
  slot: 'timeline.part:trigger.fire',
  id: 'triggers.runNow-card',
  title: 'Trigger wake-up',
  source: { _tag: 'Island', module: '@notrecode/triggers/ui/trigger-card' },
} satisfies UiContribution
