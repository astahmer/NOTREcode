import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Whiteboards panel as data, in the shape `ui.contributions` lists: the launcher, the palette and the layout reach
 * it without loading a view. `multiple: true`: two panels are two independent views (their own list, open board and
 * half-typed title), writing plugins rule 7.
 */
export const boardsPanel = {
  _tag: 'PanelKind',
  plugin: 'whiteboard',
  id: 'whiteboard',
  title: 'Whiteboards',
  category: 'work',
  description: 'Excalidraw boards you and your agents draw on.',
  icon: 'pencil',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/whiteboard/ui/boards' },
} satisfies UiContribution
