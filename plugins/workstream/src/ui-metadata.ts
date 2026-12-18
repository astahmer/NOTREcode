import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import type { ThreadWorkPlacement } from './contracts.ts'

/**
 * The Workstreams panel (owner 2026-12-07, renamed from Work 2026-12-08, plugins/workstream/README.md): every work item and ask of every project by
 * stage, as a list, a board or the landed changelog. An island, so the page loads its code from `./ui/work` only when it
 * opens. `multiple: true`: two Work panels are two views with their own filters in the URL (writing plugins, rule 7).
 * `thread` and `item` are what the thread's Work card opens it with: that thread's rows, and the row it pressed.
 */
export const workPanel = {
  _tag: 'PanelKind',
  plugin: 'workstream',
  id: 'workstream.work',
  title: 'Workstreams',
  category: 'work',
  description: 'Every work item and ask across projects, by stage, with the landed changelog.',
  icon: 'listChecks',
  multiple: true,
  params: ['thread', 'item'],
  instanceKey: 'thread',
  keywords: 'work workstream asks changelog landed queued board',
  source: { _tag: 'Island', module: '@notrecode/workstream/ui/work' },
} satisfies UiContribution

/**
 * Open Workstreams (daily-driver report 2026-12-08, H2): the palette's "Open Workstreams" row is the plugin's own, declared next to the
 * panel it opens, rather than the shell's generic opener wording one for it. The panel is this page's view inside the
 * layout (it writes nothing), so an agent may run it as a person does; ⌘K › Open Workstreams is one step from anywhere.
 */
export const workOpenCommand = {
  _tag: 'PageCommand',
  plugin: 'workstream',
  id: 'page.workstream.open',
  title: 'Open Workstreams',
  description:
    'Open the Workstreams panel: every work item and ask across projects by stage (queued, in progress, built, landed, closed), what waits for your close or decision, and the landed Changelog lines. Read-only.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'workstream.work', params: {} },
  palette: [{ label: 'Open Workstreams', icon: 'plan', keywords: 'work workstream asks items plans stage board changelog landed queue needs you', input: {} }],
} satisfies UiContribution

/**
 * The thread header's work chip (owner 2026-12-12, Linear's and GitHub's reference chips): the first item, plan or
 * workstream the thread works on, by id, and `+N` for the rest. On the bar, after the breadcrumb's family; it draws
 * nothing for a thread linked to no work.
 */
export const threadWorkChip = {
  _tag: 'SlotItem',
  plugin: 'workstream',
  slot: 'thread.header.lead',
  id: 'workstream.thread-work',
  rank: 60,
  title: 'Linked work',
  requires: ['workstream.thread'],
  source: { _tag: 'Island', module: '@notrecode/workstream/ui/thread-work-chip' },
} satisfies UiContribution

/**
 * The context column's Workstream card (t3code's and Claude's right-side cards): the items and asks this thread works on, each
 * with its stage, from the same `workstream.board` read as the panel, limited to the thread. Pinned first while an ask
 * waits for the person's close or decision; a row opens the Workstreams panel on it, where Close and Decline are.
 */
export const workCard = {
  _tag: 'ContextCard',
  plugin: 'workstream',
  id: 'work',
  title: 'Workstream',
  icon: 'plan',
  // After where the thread runs and its changes, before the agent's own scratch plan (agent-plan's card is 400).
  rank: 350,
  query: { operation: 'workstream.board', input: { threadId: '{threadId}' } },
  has: { field: 'rows' },
  needs: { field: 'counts.needsYou', reason: ['{counts.needsYou} waiting for your close or decision'] },
  summary: ['{counts.landed} of {count} landed'],
  rows: {
    list: 'rows',
    label: ['{title}'],
    detail: ['{stageText}'],
    state: 'mark',
    open: { command: 'page.panel.open', input: { kind: 'workstream.work', params: { thread: '{threadId}', item: '{key}' } } },
  },
  actions: [
    {
      id: 'open-work',
      title: 'Open in Workstreams',
      icon: 'listChecks',
      command: 'page.panel.open',
      input: { kind: 'workstream.work', params: { thread: '{threadId}' } },
    },
  ],
} satisfies UiContribution

/**
 * The thread's work in the stack above the composer (owner 2026-12-17, the automations line's twin): after the
 * automations (300), before the queue (400). Folded to one line; a thread linked to no work draws nothing.
 */
export const threadWorkBanner = {
  _tag: 'SlotItem',
  plugin: 'workstream',
  slot: 'thread.composer.dock',
  id: 'workstream.thread-work-banner',
  rank: 350,
  title: 'Workstream',
  source: { _tag: 'Island', module: '@notrecode/workstream/ui/thread-work-banner' },
} satisfies UiContribution

/** Where a thread shows its work, `threadWork` in `WorkstreamOptions`: the folded line, the context column's card, both, or neither. */
export const threadWorkEntries = (placement: ThreadWorkPlacement): ReadonlyArray<UiContribution> => [
  ...(placement === 'banner' || placement === 'both' ? [threadWorkBanner] : []),
  ...(placement === 'card' || placement === 'both' ? [workCard] : []),
]
