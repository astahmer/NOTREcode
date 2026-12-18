import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Prompts panel as data, in the shape `ui.contributions` lists: the palette, the layout and the TUI reach it without
 * loading a view. Typed by the layout's own contract (`satisfies`, a type-only import), so a field the contract gains or
 * renames is a type error here instead of a panel that silently draws nothing.
 *
 * `multiple: true`: two Prompts panels are two independent views (their own search box, their own open prompt, their own
 * half-typed Save), which is what a second panel of one kind means (writing plugins, rule 7).
 */

/** The prompt library panel: its own `./ui/prompts` export, loaded when a panel first draws it. */
export const promptsPanel = {
  _tag: 'PanelKind',
  plugin: 'prompt-stash',
  id: 'prompts',
  title: 'Prompts',
  category: 'agents',
  description: 'Prompts you saved to send again.',
  // A name from the page's own outline set (`@notrecode/web-plugin/icons`); an unknown one draws no glyph.
  // The bookmark its own "Saved prompts…" command draws, so the library reads as the saved prompts it holds.
  icon: 'bookmark',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/prompt-stash/ui/prompts' },
} satisfies UiContribution

/** DSH's \"Saved prompts…\" in the composer's ⋯ menu (owner round 5): the Prompts panel. */
export const savedPromptsCommand = {
  _tag: 'ComposerCommand',
  plugin: 'prompt-stash',
  id: 'prompts.saved',
  slash: 'prompts',
  title: 'Saved prompts…',
  description: 'Reuse a prompt you saved',
  icon: 'bookmark',
  section: 'commands',
  run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'prompts' } },
  more: true,
} satisfies UiContribution
