import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { contributeUi } from '@notrecode/runtime-contracts/ui'

/**
 * The Browser panel as data (`ui.contributions`): the page of the thread's browser, live, beside the thread it belongs
 * to, with its tabs and address bar and the hand-off that keeps agents out while a person drives.
 * `Island`: the body is this plugin's own Effect UI component (`src/ui/browser-panel.ts`), loaded from its
 * `./ui/browser-panel` export when the panel first draws, so the page pays nothing for it until then.
 *
 * `multiple: true`: a panel opened on a thread (`threadId`) stays on it, so two threads' browsers are two panels with
 * their own tabs, page and holder (writing plugins, rule 7). It declares no `params`, as the VCS graph does: opened
 * without a thread, by the rail's button or the palette, it shows the focused thread's browser and follows the focus.
 * `beside`: the page stands to the right of the conversation about it.
 */
const browserPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-browser',
  id: 'agent-browser',
  title: 'Browser',
  category: 'agents',
  // The globe every browser is known by. The screen is the theme button's in the rail foot, and the device cockpit's.
  icon: 'globe',
  multiple: true,
  opensIn: 'beside',
  threadLauncher: true,
  // The tabs and the address bar are its top, as in any browser.
  header: 'own',
  description: 'The page of the thread’s browser, live: the one you and its agents share.',
  keywords: 'web page localhost preview chrome chromium cdp dev server site',
  source: { _tag: 'Island', module: '@notrecode/agent-browser/ui/browser-panel' },
} satisfies UiContribution

/**
 * The Browser button at the foot of the left rail (a row of the phone's More sheet): the panel is one press away without
 * knowing the palette. It names no thread, so the panel it opens, or the one already open, follows the focused one. Rank
 * 90: before the Board (100), the other launcher of a view.
 */
export const browserLauncher = {
  _tag: 'SlotItem',
  plugin: 'agent-browser',
  slot: 'shell.rail-foot',
  id: 'open-browser',
  title: 'Browser',
  icon: 'globe',
  rank: 90,
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'agent-browser' } },
} satisfies UiContribution

/**
 * The panel and its button as a contribution, from the plugin's own `setup`: guarded by `whenLoaded`, so a kernel without
 * the layout plugin skips the declaration and still loads the browser. A plugin that never contributed UI costs the page
 * nothing; this one costs the entry chunk nothing either, because the body is an island.
 */
export const browserPanelUi = contributeUi({ plugin: 'agent-browser', entries: [browserPanel, browserLauncher] })
