import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Policies panel as data (`plans/work/plugin-ui.md` §7, this plugin's own row): the palette opens it, and the shell
 * loads its code only then, from the plugin's own `./ui/policies` export — nothing of the panel is in the page's entry
 * chunk. The icon is one the shell already draws (`@notrecode/web-plugin/icons`), so the panel needs no asset of its own.
 *
 * `multiple: true`: two Policies panels are two independent views (their own typed operation id, their own last answer,
 * their own pending removal), which is what a second panel of one kind means (writing plugins, rule 7).
 */
export const policiesPanel = {
  _tag: 'PanelKind',
  plugin: 'policies',
  id: 'policies',
  title: 'Policies',
  category: 'people',
  description: 'Permission policies that deny, ask or allow a call by tool and input, optionally from Claude Code’s settings, whatever its approval mode says.',
  // A guardrail, not the stop square the composer draws on a running turn.
  icon: 'shield',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/policies/ui/policies' },
} satisfies UiContribution
