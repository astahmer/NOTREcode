import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Spaces panel as data (`ui.contributions`): a space's page tree, one page's text, the edit box that saves it and
 * the history sheet that rewinds it. `Island`: the body is this plugin's own Effect UI component
 * (`src/ui/spaces.ts`), loaded from its `./ui/spaces` export when the palette first opens the panel, so the page pays
 * nothing for it until then. More than one instance is allowed: two spaces side by side is how a person compares them.
 */
export const spacesPanel = {
  _tag: 'PanelKind',
  plugin: 'spaces',
  id: 'spaces',
  title: 'Spaces',
  category: 'work',
  description: 'Shared pages a team keeps on the installation.',
  icon: 'archive',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/spaces/ui/spaces' },
} satisfies UiContribution
