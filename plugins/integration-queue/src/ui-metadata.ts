import { type UiContribution, contributeUi } from '@notrecode/runtime-contracts/ui'

/**
 * The Landing queue panel as data: the palette, the layout and the TUI reach it without loading a view (`ui-metadata`
 * is the module the shell reads, `ui/queue` the island it draws). `contributeUi` is guarded by `whenLoaded`, so a kernel
 * without the layout plugin still loads the queue.
 *
 * `multiple: true`: two Landing queue panels are two independent views (their own pending confirmation, their own
 * scroll), which is what a second panel of one kind means (writing plugins, rule 7).
 */
const queuePanel: UiContribution = {
  _tag: 'PanelKind',
  plugin: 'integration-queue',
  id: 'integration-queue',
  title: 'Landing queue',
  category: 'code',
  description: 'Thread workspaces waiting to land, by target branch.',
  icon: 'merge',
  multiple: true,
  // The integrations still in flight, read again on each queue change.
  badge: { operation: 'integrations.list', input: { status: ['queued', 'running'], limit: 100 }, watch: 'integrations.watch' },
  source: { _tag: 'Island', module: '@notrecode/integration-queue/ui/queue' },
}

/**
 * The Fleet landing queue panel as data: the queue the lead's shell consumer drains, drawn by its own island. It is a
 * second panel kind rather than a tab of the Landing queue because the two queues are different objects (this one is an
 * outside file the consumer owns) with different actions, and a person may want both open at once.
 *
 * `multiple: true`: two Fleet panels keep their own folds (the two-instance test in `test/fleet-queue.ui.effect.test.ts`).
 */
export const fleetQueuePanel: UiContribution = {
  _tag: 'PanelKind',
  plugin: 'integration-queue',
  id: 'integration-queue-fleet',
  title: 'Fleet landing queue',
  category: 'code',
  description: 'The lead’s land queue, read from its files: what runs on which lane, what waits, and why the last attempt refused.',
  icon: 'merge',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/integration-queue/ui/landing-fleet' },
}

/** Every UI entry this plugin contributes: the two queue panels, each drawn by its own island. */
export const queueUi = contributeUi({ plugin: 'integration-queue', entries: [queuePanel, fleetQueuePanel] })
