import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Instructions panel: the instruction files every agent reads, and why each applies. `rail: true` gives it a tab in
 * the left rail; the palette opens it in the main area (`opensIn: 'main'`). Settings › Instructions keeps only the
 * plugin's configuration (`nativeRules` and `globalRules`).
 */
export const instructionsPanel = {
  _tag: 'PanelKind',
  plugin: 'instructions',
  id: 'instructions',
  title: 'Instructions',
  icon: 'plan',
  multiple: false,
  rail: true,
  opensIn: 'main',
  description: 'The instruction files every agent reads, and why each applies.',
  keywords: 'instructions agents md rules files',
  source: { _tag: 'Island', module: '@notrecode/instructions/ui/instructions' },
} satisfies UiContribution

/**
 * `/init`: inspect the open thread's project and write AGENTS.md. A plugin's composer command, so the TUI and the REPL
 * both bind `/init` to `instructions.init`; when AGENTS.md already exists the answer is the preview, and `/init
 * --overwrite` starts the turn that rewrites it. The web composer offers the same command.
 */
export const instructionsInitCommand = {
  _tag: 'ComposerCommand',
  plugin: 'instructions',
  id: 'instructions.init',
  slash: 'init',
  title: 'Write AGENTS.md',
  description: 'Inspect this project and write AGENTS.md at its root.',
  icon: 'file',
  section: 'thread',
  run: { _tag: 'Operation', operation: 'instructions.init', input: { threadId: '{threadId}' } },
  needsThread: true,
} satisfies UiContribution
