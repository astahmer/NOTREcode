/**
 * The Problems panel as data, in the shape `ui.contributions` lists. Typed by `@notrecode/docklayout/contracts`, the same
 * way `plugins/goals` does it: `contributeUi` guards the declaration with `whenLoaded`, so a kernel without the layout
 * plugin still loads code-intel.
 *
 * `multiple: true`: two Problems panels are two views of their own — each keeps its own thread, its own file groups and
 * its own Refresh (writing plugins, rule 7). `params: ['threadId']`: the kind shows one thread, so the palette and
 * `page.panel.open` fill it from the focused thread and offer the kind only while one is focused, and the launcher and the
 * rail `+` leave it out (owner round 28: it opened with no thread).
 */
import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The diagnostics panel: what `code.diagnostics` finds in the files a thread changed. The code loads only when a panel
 * first draws it, from this package's `./ui/problems` export, so a page that never opens it pays nothing for it.
 */
export const problemsPanel = {
  _tag: 'PanelKind',
  plugin: 'code-intel',
  id: 'problems',
  title: 'Problems',
  category: 'code',
  description: 'Type and lint problems in the files the focused thread changed.',
  icon: 'alert',
  multiple: true,
  params: ['threadId'],
  source: { _tag: 'Island', module: '@notrecode/code-intel/ui/problems' },
} satisfies UiContribution
