import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The terminal panel (DSH's terminal drawer, VS Code's integrated terminal): a shell for the thread it opens on, in the
 * layout's bottom dock by default. Several may be open; each instance keeps its own shell.
 */
export const terminalPanel = {
  _tag: 'PanelKind',
  plugin: 'terminal',
  id: 'terminal',
  title: 'Terminal',
  category: 'code',
  description: 'A shell in the thread’s workspace that survives reloads and restarts.',
  icon: 'terminal',
  multiple: true,
  // A shell fills its pane: no centered page, and its edge is the terminal's own (owner 2026-12-08, pageColumn).
  pageColumn: false,
  opensIn: 'bottom',
  paletteLabel: 'Open a terminal',
  keywords: 'shell console pty command line',
  // The shell starts at the pane’s edge.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/terminal/ui/terminal' },
} satisfies UiContribution

/** The most a terminal takes in one `terminal.input`: a longer block is copied by hand. */
const longestRun = 65_536

/**
 * Run in terminal: a new terminal panel on the thread, which types the code into its shell once, Enter included, as
 * opencode's code block action and VS Code's "Run in Terminal" do. A new tab each time, so nothing lands in a shell
 * that is busy with something else.
 */
export const runInTerminalCommand = {
  _tag: 'PageCommand',
  plugin: 'terminal',
  id: 'page.terminal.run',
  title: 'Run in terminal',
  description:
    "Open a terminal in a thread's workspace and run `text` in its shell, as if typed and followed by Enter. Owner only; runs only when the user asked.",
  input: PageCommands.input(
    Schema.Struct({
      thread: Schema.NonEmptyString,
      text: Schema.NonEmptyString.check(Schema.isMaxLength(longestRun)),
    }),
  ),
  authority: 'human',
  run: { _tag: 'OpenPanel', kind: 'terminal', params: { thread: '{input.thread}', run: '{input.text}' } },
} satisfies UiContribution

/** The Run in terminal button on a shell block of an answer: the block's code, in the thread the answer is in. */
export const runCodeBlock = {
  _tag: 'CodeBlockAction',
  plugin: 'terminal',
  id: 'run',
  title: 'Run in terminal',
  icon: 'terminal',
  languages: ['sh', 'bash', 'shell', 'zsh', 'fish'],
  command: 'page.terminal.run',
  input: { thread: '{threadId}', text: '{text}' },
} satisfies UiContribution
