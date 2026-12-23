import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { ToolApproval, ToolView, UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

export const processesPanel = {
  _tag: 'PanelKind',
  plugin: 'processes',
  id: 'processes',
  title: 'Processes',
  category: 'code',
  description: 'Dev servers and watchers this installation supervises.',
  icon: 'play',
  multiple: false,
  // The processes running now, read again each time the supervisor records a change (`processes.watch`), never on a timer.
  badge: { operation: 'processes.count', field: 'running', watch: 'processes.watch' },
  // The view's own actions in the frame round it (VS Code's view title actions): a terminal and the thread's preview
  // inline, the machine's load in the bar's ⋯. Each opens a panel; none acts on a process.
  actions: [
    { id: 'terminal', title: 'New terminal', icon: 'terminal', command: 'page.panel.open', input: { kind: 'terminal' }, primary: true },
    { id: 'preview', title: 'Open preview', icon: 'monitor', command: 'page.processes.preview.open', primary: true },
    { id: 'host', title: 'Show machine load', icon: 'activity', command: 'page.panel.open', input: { kind: 'host' } },
  ],
  source: { _tag: 'Island', module: '@notrecode/processes/ui/processes' },
} satisfies UiContribution

/**
 * DSH's ports at the start of the thread's top bar (owner round 5): "2 ports", the ports the thread's running processes
 * were given, each with its Open link. In `thread.header.lead` after the plan's progress (rank 200; the plan is 100).
 */
export const portsChip = {
  _tag: 'SlotItem',
  plugin: 'processes',
  slot: 'thread.header.lead',
  id: 'processes.ports',
  rank: 200,
  title: 'Ports',
  // One home per fact (owner round 44): the bar keeps the title, who is here, the model, the diff and Share; the ports are
  // reached now and then, so they wait in the thread's ⋯ with Open in editor and the scripts.
  placement: 'menu',
  source: { _tag: 'Island', module: '@notrecode/processes/ui/ports' },
} satisfies UiContribution

/**
 * DSH's process rows in the stack above the composer (owner round 6, r6-img4/5): one card per process the thread started
 * that still runs, with its command, how long it has run, its output and Stop. In `thread.composer.dock` right under the
 * turn's Working row (`core:live`, 100) and above the subagents (120) and the goal (200).
 */
export const processRowsItem = {
  _tag: 'SlotItem',
  plugin: 'processes',
  slot: 'thread.composer.dock',
  id: 'processes.rows',
  rank: 110,
  folds: true,
  title: 'Processes',
  source: { _tag: 'Island', module: '@notrecode/processes/ui/process-rows' },
} satisfies UiContribution

/** What the process rows say while they are folded into the thread's one line: how many still run, as the rows list. */
export const processesBand = {
  _tag: 'ThreadBand',
  plugin: 'processes',
  id: 'processes',
  title: 'Processes',
  rank: 50,
  query: { operation: 'processes.list', input: { thread: '{threadId}' }, watch: 'processes.watch' },
  live: [{ where: { field: 'status', equals: 'running' }, text: ['{count|plural:process|processes} running'] }],
} satisfies UiContribution

/**
 * The preview panel (owner r21 item 9): a small browser beside a thread for the web app it builds, with an address bar,
 * Back, Forward, Reload, the thread's dev servers, a desktop or 390 px width and Open in a new tab. One per thread
 * (`threadId` is its key); `retargets`, so opening it again with an address loads that address in the open panel, and
 * opening it with nothing new reloads it. Its address lives in its params, so a reload of the page finds it.
 */
export const previewPanel = {
  _tag: 'PanelKind',
  plugin: 'processes',
  id: 'preview',
  title: 'Preview',
  category: 'code',
  description: 'The web app a thread builds, in a browser beside it.',
  icon: 'monitor',
  multiple: true,
  // A page loaded in a frame fills its pane; its own viewport is the one that matters.
  pageColumn: false,
  params: ['threadId'],
  retargets: true,
  // Beside the thread, as the Codex app and Claude Code desktop draw their browser; a phone shows it in place.
  opensIn: 'beside',
  keywords: 'browser web page dev server localhost',
  // The address bar is the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/processes/ui/preview' },
} satisfies UiContribution

/**
 * What an agent or a person runs to drive the preview (golden rule 12): open an address in the focused thread's preview,
 * or reload it. Both are layout moves, so an agent may run them (`any`): they show a page, they change nothing on it.
 */
export const previewCommands = [
  {
    _tag: 'PageCommand',
    plugin: 'processes',
    id: 'page.processes.preview.open',
    title: 'Open preview',
    description:
      "Show an address in the focused thread's preview panel, beside the thread: `url` such as `localhost:5173` (a dev server of the thread), or none to open the panel where it was. An open preview loads the new address.",
    input: PageCommands.input(Schema.Struct({ url: Schema.optionalKey(Schema.String) })),
    authority: 'any',
    run: { _tag: 'OpenPanel', kind: 'preview', params: { threadId: '{threadId}', url: '{input.url}' } },
    palette: [{ label: 'Open preview', icon: 'monitor', keywords: 'browser web page dev server localhost', input: {} }],
  },
  {
    _tag: 'PageCommand',
    plugin: 'processes',
    id: 'page.processes.preview.reload',
    title: 'Reload preview',
    description: "Load the focused thread's preview again at the address it shows (after a change the dev server did not hot-reload).",
    input: PageCommands.input(Schema.Struct({})),
    authority: 'any',
    run: { _tag: 'OpenPanel', kind: 'preview', params: { threadId: '{threadId}' } },
    palette: [{ label: 'Reload preview', icon: 'refresh', keywords: 'browser refresh web page', input: {}, onQuery: true }],
  },
] satisfies ReadonlyArray<UiContribution>

const processTarget: NonNullable<ToolApproval['target']> = [
  { field: 'name', read: 'text' },
  { field: 'command', read: 'first-line' },
]
const runsCommand: NonNullable<ToolApproval['risk']> = [
  { when: 'destructive-command', field: 'command', text: 'Deletes files' },
  { when: 'always', text: 'Runs a command' },
]

/**
 * How the timeline and the approval card read a call that starts, restarts or stops a process: "Start a process
 * dev-server" with the command it runs, as Claude Code's prompt leads with the command.
 */
export const processToolViews = [
  {
    _tag: 'ToolView',
    plugin: 'processes',
    id: 'processes.view.processes.start',
    tool: 'processes.start',
    label: 'Start process',
    summary: ['{input.name}: {input.command}', '{input.name}'],
    approval: { verb: 'Start', noun: 'a process', target: processTarget, lines: { field: 'command', read: 'command' }, risk: runsCommand },
  },
  {
    _tag: 'ToolView',
    plugin: 'processes',
    id: 'processes.view.processes.restart',
    tool: 'processes.restart',
    label: 'Restart process',
    summary: ['{input.name}'],
    approval: { verb: 'Restart', noun: 'a process', target: processTarget, lines: { field: 'command', read: 'command' }, risk: runsCommand },
  },
  {
    _tag: 'ToolView',
    plugin: 'processes',
    id: 'processes.view.processes.stop',
    tool: 'processes.stop',
    label: 'Stop process',
    summary: ['{input.name}'],
    approval: { verb: 'Stop', noun: 'a process', target: [{ field: 'name', read: 'text' }] },
  },
] satisfies ReadonlyArray<ToolView>

/**
 * The running processes as a status item: the count on a bar, one row each in `notre status` (`processes.statusLines`).
 * Offered hidden on a bar, where the ports chip already says what serves.
 */
export const processesStatusItem = {
  _tag: 'StatusItem',
  plugin: 'processes',
  id: 'running',
  title: 'Processes',
  query: { operation: 'processes.statusLines', field: 'lines', watch: 'processes.watch' },
  label: ['{count} processes'],
  lines: 'lines',
  hiddenByDefault: true,
  command: { command: 'page.panel.open', input: { kind: 'processes' } },
} satisfies UiContribution
