import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Best-of panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it without
 * loading a view. Typed by the layout's own contract (`satisfies`, a type-only import), so a field the contract gains or
 * renames is a type error here instead of a panel that silently draws nothing.
 *
 * `multiple: true`: two Best-of panels are two independent views (their own open batch, their own pick, their own
 * confirm), which is what a second panel of one kind means (writing plugins, rule 7).
 */

/** The fan-out panel: its own `./ui/best-of` export, loaded when a panel first draws it. */
export const bestOfPanel = {
  _tag: 'PanelKind',
  plugin: 'best-of',
  id: 'best-of',
  title: 'Best of',
  category: 'work',
  description: 'One task run in several workspaces, compared to keep the best.',
  icon: 'branch',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/best-of/ui/best-of' },
} satisfies UiContribution
