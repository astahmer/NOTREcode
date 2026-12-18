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
  // An open board is a canvas that fills its pane; a centered page column would cap it. The list keeps its own lane.
  pageColumn: false,
  source: { _tag: 'Island', module: '@notrecode/whiteboard/ui/boards' },
} satisfies UiContribution
