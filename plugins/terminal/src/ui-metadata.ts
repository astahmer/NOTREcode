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

/** The most `terminal.run` takes: a longer block is copied by hand. */
const longestRun = 65_536

/** What both Run in terminal commands take: the thread, the code and the folder it runs in. */
const runInput = PageCommands.input(
  Schema.Struct({
    thread: Schema.NonEmptyString,
    text: Schema.NonEmptyString.check(Schema.isMaxLength(longestRun)),
    folder: Schema.optionalKey(Schema.String),
  }),
)

/** Both Run in terminal commands' common part: a human page command in the terminal plugin. */
const runInTerminalParts = {
  _tag: 'PageCommand' as const,
  plugin: 'terminal',
  input: runInput,
  authority: 'human' as const,
}

/**
 * The run both commands share: `open` lets the server pick among the open terminals of the thread; left out it always
 * opens a new one. The key is the page's made id for a new terminal ({new.key}), so the panel it opens at once carries
 * it.
 */
const runFrom = (open: boolean) => ({
  _tag: 'OpenPanel' as const,
  kind: 'terminal',
  params: { thread: '{input.thread}' },
  from: {
    operation: 'terminal.run',
    input: open
      ? { thread: '{input.thread}', text: '{input.text}', folder: '{input.folder}', open: '{open.key}', key: '{new.key}' }
      : { thread: '{input.thread}', text: '{input.text}', folder: '{input.folder}', key: '{new.key}' },
    params: { key: 'key' },
  },
})

/**
 * Run in terminal: runs the code once, Enter included, in the terminal already open on the thread, as VS Code's "Run
 * Selected Text in Active Terminal" does. With none open, or while each one runs something, a new terminal takes it. The
 * server picks among the open ones (`terminal.run`), since only it knows which shell is at its prompt; the page shows the
 * one it answers.
 */
export const runInTerminalCommand = {
  ...runInTerminalParts,
  id: 'page.terminal.run',
  title: 'Run in terminal',
  description:
    "Run `text` in the terminal open on a thread, as if typed and followed by Enter; with none open, or while it runs something, in a new terminal in the thread's workspace. `folder` runs it in that folder of the workspace (empty: its root). Owner only; runs only when the person asked.",
  run: runFrom(true),
} satisfies UiContribution

/**
 * Run in a new terminal: runs the code in a new terminal of the thread even while a terminal is open and free, also
 * while the same code still runs in another one. With no `open` the server always opens a new terminal (`terminal.run`
 * input without `open`).
 */
export const runInNewTerminalCommand = {
  ...runInTerminalParts,
  id: 'page.terminal.runnew',
  title: 'Run in a new terminal',
  description:
    'Run `text` in a new terminal on the thread, as if typed and followed by Enter, also while the same code still runs in another terminal. `folder` runs it in that folder of the workspace (empty: its root). Owner only; runs only when the person asked.',
  run: runFrom(false),
} satisfies UiContribution

/**
 * Show or hide the open thread's terminal (`page.terminal.show`): a terminal panel of the thread exists → show the bottom
 * panel and focus it; the bottom panel is shown with a terminal focused → hide the panel (the toggle); otherwise open a
 * terminal in the bottom panel. The page's shell action `terminal.show` runs the decision (`show.ts`); this PageCommand
 * carries the command's data and palette row. Human only: a terminal is the machine.
 */
export const showTerminalCommand = {
  _tag: 'PageCommand',
  plugin: 'terminal',
  id: 'page.terminal.show',
  title: 'Show or hide the terminal',
  description:
    "Shows the open thread's terminal in the bottom panel and focuses it; while the bottom panel already shows a focused terminal it hides the panel, and with no terminal open it opens one in the bottom panel. Owner only; runs only when the person asked.",
  input: PageCommands.input(Schema.Struct({})),
  authority: 'human',
  needsThread: true,
  run: { _tag: 'OpenPanel', kind: terminalPanel.id, params: { thread: '{threadId}' } },
  palette: [
    {
      label: 'Show or hide the terminal',
      icon: 'terminal',
      keywords: 'terminal shell console pty command line bottom panel toggle hide show',
      input: {},
      onQuery: true,
    },
  ],
} satisfies UiContribution

/**
 * The Run in terminal button on a shell block of an answer: the block's code, in the thread the answer is in, at that
 * thread's workspace root (`folder: ''`), so a terminal someone moved elsewhere still runs the block where it belongs.
 */
export const runCodeBlock = {
  _tag: 'CodeBlockAction',
  plugin: 'terminal',
  id: 'run',
  title: 'Run in terminal',
  icon: 'terminal',
  languages: ['sh', 'bash', 'shell', 'zsh', 'fish'],
  command: 'page.terminal.run',
  prepares: 'processes.prepare',
  input: { thread: '{threadId}', text: '{text}', folder: '' },
} satisfies UiContribution

/**
 * The same block's code on purpose in a terminal of its own: right after Run in terminal and before Open in <app>, and
 * always a new terminal (`page.terminal.runnew`), also while the same code still runs in another.
 */
export const runCodeBlockAgain = {
  ...runCodeBlock,
  id: 'run-new',
  title: 'Run in a new terminal',
  command: 'page.terminal.runnew',
  rank: 1,
} satisfies UiContribution

/**
 * `page.terminal.openapp { thread }`: the thread's workspace folder in this machine's desktop terminal (Ghostty, iTerm2 or
 * Terminal), a window of the person's own; nothing of any block runs in it. `terminal.openApp` refuses an agent, a page
 * from another machine and a machine that is not macOS, so the page only offers it where it will work.
 */
export const openInAppCommand = {
  _tag: 'PageCommand',
  plugin: 'terminal',
  id: 'page.terminal.openapp',
  title: 'Open in terminal app',
  description:
    'Open the thread’s workspace folder in the desktop terminal app this machine has (`terminal.openApp`): a window on the machine notrecode runs on, at that folder, running nothing. Only a person, only from a page on that machine, only on macOS; runs only when the person asked.',
  input: PageCommands.input(
    Schema.Struct({
      thread: Schema.NonEmptyString,
    }),
  ),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'terminal.openApp', input: { thread: '{input.thread}' } },
} satisfies UiContribution

/**
 * Open in <app> on a shell block, after Run in terminal: the block's thread, at its workspace folder, in the app this
 * machine has. Its words name that app (`app`, read once when the plugin loads), and the action is only contributed at all
 * on a macOS machine that has one; `local` keeps it off a page served from another machine, where a window on this
 * machine's screen is not the reader's (`local` asks `terminal.apps`).
 */
export const openCodeBlockInApp = (app: string, machine: string) =>
  ({
    _tag: 'CodeBlockAction',
    plugin: 'terminal',
    id: 'open-app',
    title: `Open in ${app} on ${machine}`,
    icon: 'terminal',
    languages: ['sh', 'bash', 'shell', 'zsh', 'fish'],
    command: 'page.terminal.openapp',
    input: { thread: '{threadId}' },
    // The row order a person reads: the block's own commands first, the window on their machine after them.
    rank: 2,
    local: { asks: 'terminal.apps', path: 'here' },
  }) satisfies UiContribution

/**
 * The plugin's page-side read (`shell.overlays`, drawing nothing): whether this page is the server's own machine, as
 * `terminal.apps` answers it, published so the bar's `local` button is drawn only there.
 */
export const localButtons = {
  _tag: 'SlotItem',
  plugin: 'terminal',
  slot: 'shell.overlays',
  id: 'terminal.local',
  title: 'Open in the terminal app',
  rank: 901,
  requires: ['terminal.apps'],
  source: { _tag: 'Island', module: '@notrecode/terminal/ui/local' },
} satisfies UiContribution
