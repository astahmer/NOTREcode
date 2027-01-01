import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import { type UiContribution, type UiDeclaration, contributeUi } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The one Landing queue panel as data: the palette, the layout and the TUI reach it without loading a view
 * (`ui-metadata` is the module the shell reads, `ui/landing` the island it draws). It shows the thread landing queue and
 * the fleet landing queue as one panel, with a filter for the source; `integration-queue-fleet` is an alias of it, so a
 * saved layout tab or link from the split-panel days opens the one panel. `contributeUi` is guarded by `whenLoaded`, so
 * a kernel without the layout plugin still loads the queue.
 *
 * `multiple: true`: two Landing queue panels are two independent views (their own filter, pending confirmation and
 * scroll), which is what a second panel of one kind means (writing plugins, rule 7).
 */
export const queuePanel: UiDeclaration = {
  _tag: 'PanelKind',
  plugin: 'integration-queue',
  id: 'integration-queue',
  title: 'Landing queue',
  category: 'code',
  description: 'Thread landings and the fleet landing queue, filtered by source.',
  icon: 'merge',
  keywords: 'fleet queue landings merge queue',
  aliases: ['integration-queue-fleet'],
  multiple: true,
  // The integrations still in flight, read again on each queue change.
  badge: { operation: 'integrations.list', input: { status: ['queued', 'running'], limit: 100 }, watch: 'integrations.watch', watchSnapshot: false },
  source: { _tag: 'Island', module: '@notrecode/integration-queue/ui/landing' },
}

/** Dismiss on the Landing card: the thread's settled landings leave the card and stay in the queue's history. */
const dismissLandingCommand = {
  _tag: 'PageCommand',
  plugin: 'integration-queue',
  id: 'page.integrationqueue.dismiss',
  title: 'Dismiss a failed landing',
  description:
    "Takes the thread `threadId`'s failed, refused or conflicted landings off its Landing card (`integrations.dismiss`); they stay in the Landing queue's history. Runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'integrations.dismiss', input: { thread: '{input.threadId}' } },
} satisfies UiContribution

/**
 * The context column's Landing card (owner 2026-12-17, item 2; GitHub's merge-queue box): the thread's landing while it
 * is queued or landing, with its place in that state and how long it has been there, and one that failed, was refused
 * or conflicted until a person dismisses it or enqueues the thread again (owner 2026-12-17, follow-up a). A landed one
 * leaves at once: the Changes card then says what is left to land.
 *
 * `watchSnapshot: false`: `integrations.watch` opens with the entries that match its input, which is none while the
 * thread has nothing queued, so every event it sends is a change. Taken as a snapshot the card's first event would be
 * dropped — the very enqueue this card exists for — and the column waited for its 30 s re-read instead
 * (`apps/web/test/view-boxes.system.test.ts` was red on that wait once).
 */
export const landingCard = {
  _tag: 'ContextCard',
  plugin: 'integration-queue',
  id: 'landing',
  title: 'Landing',
  icon: 'merge',
  rank: 690,
  query: {
    operation: 'integrations.list',
    input: { thread: '{threadId}', status: ['queued', 'running', 'conflicted', 'refused', 'failed'], dismissed: false },
    watch: 'integrations.watch',
    watchSnapshot: false,
  },
  has: { field: '0' },
  summary: ['{0.status}'],
  rows: {
    label: ['{description}', '{base}'],
    value: ['{status}'],
    state: 'status',
    since: 'enqueuedAt',
    open: { command: 'page.panel.open', input: { kind: 'integration-queue', params: {} } },
  },
  actions: [
    { id: 'queue', title: 'Landing queue', command: 'page.panel.open', input: { kind: 'integration-queue', params: {} }, quiet: true },
    {
      id: 'dismiss',
      title: 'Dismiss',
      command: 'page.integrationqueue.dismiss',
      input: { threadId: '{threadId}' },
      when: { field: '0.settledAt' },
    },
  ],
} satisfies UiContribution

/** Every UI entry this plugin contributes: its one Landing queue panel and the thread's Landing card. */
/**
 * A landing a message names as `land:1702` (owner 2026-12-18; GitHub's `#123`): a bare number is any count, so only the
 * typed `land:` form is a chip. It opens the Landing queue; its hover card says how the attempt ended.
 */
export const landChip = {
  _tag: 'SlotItem',
  plugin: 'integration-queue',
  slot: 'markdown.inline:land',
  id: 'integration-queue.land',
  title: 'Landing',
  when: [{ param: 'value', matches: '^[1-9][0-9]{0,6}$' }],
  source: { _tag: 'Island', module: '@notrecode/integration-queue/ui/land-chip' },
} satisfies UiContribution

export const queueUi = contributeUi({ plugin: 'integration-queue', entries: [queuePanel, landingCard, dismissLandingCommand, landChip] })
