import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Agent toolkit panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it
 * without loading a view, and the island chunk loads with the first draw.
 *
 * It declares no `params`: a kind that does waits for a focused thread, and the toolkit also answers outside any thread.
 * It opens on the thread a caller names (`page.panel.open { kind, params: { threadId } }`), else the newest one, and
 * its picker switches. No rail tab: notrecode has no Agents rail group to file it under, and the palette and the new
 * tab's launcher reach it. `multiple: true`: two panels are two views, each with its own thread, tab and filter
 * (writing plugins, rule 7).
 */
export const toolkitPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-toolkit',
  id: 'agent-toolkit',
  title: 'Agent toolkit',
  category: 'agents',
  description: 'The tools, plugins, MCP servers, skills and memory a thread’s agent can use.',
  // A name from the page's own outline set (`@notrecode/web-plugin/icons`).
  icon: 'wrench',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/agent-toolkit/ui/toolkit' },
} satisfies UiContribution
