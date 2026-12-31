import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Drop panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it without
 * loading a view. Typed by the layout's own contract (`satisfies`, a type-only import), so a field the contract gains or
 * renames is a type error here instead of a panel that silently draws nothing.
 *
 * `multiple: true`: two Drop panels are two independent views (their own box, their own open drop, their own revealed
 * secret), which is what a second panel of one kind means (writing plugins, rule 7).
 */

/** The drop inbox panel: its own `./ui/drop` export, loaded when a panel first draws it. */
export const dropsPanel = {
  _tag: 'PanelKind',
  plugin: 'drop',
  id: 'drop',
  title: 'Drops',
  category: 'people',
  description: 'Files and secrets sent between people and other installations.',
  icon: 'send',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/drop/ui/drop' },
} satisfies UiContribution
