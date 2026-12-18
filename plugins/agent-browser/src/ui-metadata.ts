import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { contributeUi } from '@notrecode/runtime-contracts/ui'

/**
 * The thread browser panel as data (`ui.contributions`): the live frame beside the thread the browser belongs to, the
 * URL it is on, the hand-off that gives a person the input and takes it back, and the close that leaves no Chromium.
 * `Island`: the body is this plugin's own Effect UI component (`src/ui/browser-panel.ts`), loaded from its
 * `./ui/browser-panel` export when the panel first draws, so the page pays nothing for it until then.
 *
 * `multiple: true`: a panel reads its thread from its own panel params, so two threads' browsers are two panels with
 * their own URL, frame and holder (writing plugins, rule 7). Open it from the palette (⌘K, "Open Thread browser") or
 * with a thread: the shell opens one per thread beside the one it is about.
 */
export const browserPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-browser',
  id: 'agent-browser',
  workSurface: true,
  title: 'Thread browser',
  category: 'agents',
  // A screen, the thing this panel is: the mask the shell draws before the entry.
  icon: 'monitor',
  multiple: true,
  // The browser of one thread: the palette opens it on the focused thread, the launcher leaves it to threads.
  params: ['threadId'],
  source: { _tag: 'Island', module: '@notrecode/agent-browser/ui/browser-panel' },
} satisfies UiContribution

/**
 * The panel as a contribution, from the plugin's own `setup`: guarded by `whenLoaded`, so a kernel without the layout
 * plugin skips the declaration and still loads the browser. A plugin that never contributed UI costs the page nothing;
 * this one costs the entry chunk nothing either, because the body is an island.
 */
export const browserPanelUi = contributeUi({ plugin: 'agent-browser', entries: [browserPanel] })
