import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Agents panel (DSH's Agents › Directory) as data, in the shape `ui.contributions` lists. `multiple: true`: two
 * panels are two independent views, each with its own selected agent, tab and half-typed edits (writing plugins, rule 7).
 */
export const agentsPanel = {
  _tag: 'PanelKind',
  plugin: 'agents',
  id: 'agents',
  title: 'Agents',
  category: 'agents',
  description: 'Saved @handles with a brief, a model and tools: edit one, or start a thread that runs it.',
  // A name from the page's outline set (`@notrecode/web-plugin/icons`).
  icon: 'bot',
  multiple: true,
  // A list beside its detail, whose name is the heading.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/agents/ui/agents' },
} satisfies UiContribution

/** Settings › Agents & models › Agent directory ↗ (DSH's): the row opens the Agents panel in the layout. */
export const agentsSettingsLink = {
  _tag: 'SettingsSection',
  plugin: 'agents',
  id: 'agents.directory',
  title: 'Agent directory',
  group: 'harness',
  category: 'models',
  rank: 2,
  icon: 'users',
  keywords: 'agents handles directory brief',
  description: 'Saved @handles with a brief, a model and tools.',
  opens: 'agents',
} satisfies UiContribution
