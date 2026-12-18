import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Evals panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it without
 * loading a view. One panel: it lists the install's tasks and stored results, which two panels would only repeat.
 */
export const evalsPanel = {
  _tag: 'PanelKind',
  plugin: 'evals',
  id: 'evals',
  title: 'Evals',
  category: 'work',
  description: 'Eval tasks and their scores per configuration.',
  icon: 'check',
  multiple: false,
  source: { _tag: 'Island', module: '@notrecode/evals/ui/evals' },
} satisfies UiContribution
