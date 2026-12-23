import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The UI kit panel as data, in the shape `ui.contributions` lists, so the launcher and the palette open it without
 * loading a view. `multiple: true`: two panels keep their own search, component, scheme and width (writing plugins rule 7).
 */
export const kitPanel = {
  _tag: 'PanelKind',
  plugin: 'ui-kit',
  id: 'ui-kit',
  title: 'UI kit',
  category: 'code',
  description: 'Every shared component in its variants and states, and every design token.',
  // A kit of parts, not the generic panel square the rail and the + menu fall back to (`@notrecode/web-plugin/icons`).
  icon: 'package',
  multiple: true,
  // A catalog beside the picked component, whose name is the heading.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/ui-kit/ui/kit' },
} satisfies UiContribution
