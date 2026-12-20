import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * Threads: every thread, grouped by state or project, searchable, with its row actions. One list, so no param; the
 * left sidebar holds it by default (the shell's default layout names this kind).
 */
export const threadListPanel = {
  _tag: 'PanelKind',
  plugin: 'threads',
  id: 'threads',
  title: 'Threads',
  category: 'work',
  icon: 'threads',
  multiple: false,
  description: 'Every thread, grouped by state or project, with search, filters and row actions.',
  // A list that fills a sidebar or a pane, as DSH's thread list does: no centered page.
  pageColumn: false,
  keywords: 'conversations sessions history sidebar',
  // Lists the threads of the project the page's project scope chooses; its own project picker hides while scope is on.
  project: 'follows',
  source: { _tag: 'Island', module: '@notrecode/threads/ui/thread-list' },
} satisfies UiContribution

/**
 * A thread row (`data-thread`, the list's rows and a thread's message box): Mod+. lists the exposed operations that take
 * a thread, Archive on Enter and Fork on Mod+Enter (Raycast's action panel). Two field names, because `threads.archive`
 * names it `thread` and `threads.fork` `threadId`.
 */
export const threadRowKind = {
  _tag: 'RowKind',
  plugin: 'threads',
  id: 'threads.thread',
  kind: 'thread',
  title: 'Thread',
  icon: 'chat',
  tone: 'thread',
  attribute: 'data-thread',
  labelPart: 'row-title',
  fields: ['threadId', 'thread'],
  rowActions: ['threads.archive', 'threads.fork', 'threads.rename', 'threads.unarchive', 'threads.export', 'threads.setProject', 'threads.diff'],
} satisfies UiContribution

/**
 * The thread header's breadcrumb (owner 2026-12-12, dshfiles' subagent lineage): `Parent / Current ⌄` on a sub-thread,
 * `3 sub-threads ⌄` on a root that has some, each with its model. First in the bar's start group (plan progress 100,
 * ports 200), and on the bar, never in the ⋯: it is where the thread sits.
 */
export const threadBreadcrumb = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'thread.header.lead',
  id: 'threads.breadcrumb',
  rank: 50,
  title: 'Thread lineage',
  // A phone folds the start chips into the ⋯: the way up and the family list stay on its one line.
  pinned: true,
  requires: ['threads.tree', 'threads.model', 'threads.facts'],
  source: { _tag: 'Island', module: '@notrecode/threads/ui/breadcrumb' },
} satisfies UiContribution

/**
 * Archive holds: what keeps one thread from archiving (`threads.archiveHolds`), one row per plugin that holds it. One panel
 * per thread, so two threads' holds sit side by side (writing plugins, rule 7).
 */
export const threadHoldsPanel = {
  _tag: 'PanelKind',
  plugin: 'threads',
  id: 'threads.holds',
  title: 'Archive holds',
  category: 'work',
  icon: 'archive',
  multiple: true,
  params: ['threadId'],
  instanceKey: 'threadId',
  needs: ['threadId'],
  description: 'What keeps a thread from archiving, by plugin, and how to release each hold.',
  keywords: 'holds archive unfinished goal blocks kept release why',
  source: { _tag: 'Island', module: '@notrecode/threads/ui/holds' },
} satisfies UiContribution

/** ⌘K › What blocks archiving on the focused thread: opens its holds panel; the thread is not changed. */
export const threadHoldsCommand = {
  _tag: 'PageCommand',
  plugin: 'threads',
  id: 'page.threads.holds',
  title: 'Show what blocks archiving',
  description:
    'Shows what keeps the focused thread from archiving: one row per plugin that holds it, what it holds for and how to release it (`threads.archiveHolds` is the same list). The thread is not changed.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'any',
  readOnly: true,
  needsThread: true,
  run: { _tag: 'OpenPanel', kind: 'threads.holds', params: { threadId: '{threadId}' } },
  // What it does, in a person's words (council r4): the row opens the list of what keeps this thread from archiving, and
  // "Archive holds" named nothing a reader could act on.
  palette: [{ label: 'What blocks archiving', icon: 'archive', keywords: 'holds archive blocked unfinished goal blocks kept release why', input: {} }],
} satisfies UiContribution

/** A phone's new-thread page opens on the threads to resume, above its composer (plans/09-decisions.md, Phone landing). */
export const phoneLandingThreads = {
  _tag: 'SlotItem',
  plugin: 'threads',
  slot: 'shell.phone-landing',
  id: 'threads:landing',
  title: 'Threads',
  rank: 100,
  source: { _tag: 'Island', module: '@notrecode/threads/ui/thread-list-landing' },
} satisfies UiContribution

/**
 * The palette's Threads tab (DSH's ⌘K): its recent threads before anything is typed, each with its state and age read from
 * `threads.facts`, then the threads a query finds by title or text; a pick opens the thread.
 */
export const threadsPaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.threads',
  title: 'Threads',
  prefix: 't',
  rank: 10,
  icon: 'chat',
  kind: 'Thread',
  tone: 'thread',
  rowKind: 'thread',
  search: {
    operation: 'threads.search',
    input: { query: '{query}', limit: '{limit}' },
    list: 'hits',
    target: 'thread.id',
    label: ['{thread.title}'],
    // The row's mark already says working/waiting/failed, and the palette adds the state word only when it is not idle
    // (council 2026-12-14): project and age are what tell two threads of the same title apart. A thread with no project
    // ran on this machine, the word the composer's own folder chip uses, so the line never reads an age alone.
    source: ['{thread.project|name}', 'This machine'],
    detail: ['{thread.updatedAt|ago}'],
    // An archived hit's actions page offers Unarchive, never a second Archive (council 2026-12-14).
    archived: '{thread.archivedAt}',
  },
  recent: {
    title: 'Recent threads',
    operation: 'threads.list',
    input: { limit: '{limit}' },
    list: 'threads',
    target: 'id',
    label: ['{title}'],
    source: ['{project|name}', 'This machine'],
    detail: ['{updatedAt|ago}'],
    archived: '{archivedAt}',
  },
  facts: { operation: 'threads.facts', input: { threads: '{targets}' }, list: 'facts', match: 'thread' },
  state: ['{facts.state}'],
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
} satisfies UiContribution

/** The palette's Messages tab: the message a query matched, under its thread's title; a pick opens that thread. */
export const messagesPaletteScope = {
  _tag: 'PaletteScope',
  plugin: 'threads',
  id: 'threads.messages',
  title: 'Messages',
  prefix: 'm',
  rank: 20,
  icon: 'mail',
  kind: 'Message',
  tone: 'message',
  rowKind: 'thread',
  search: {
    operation: 'threads.search',
    input: { query: '{query}', limit: '{limit}' },
    list: 'hits',
    target: 'thread.id',
    label: ['{snippet}', '{thread.title}'],
    // Its own thread is the line a message does not repeat (council round 2): the project and the age place it instead.
    source: ['{thread.project|name}', 'This machine'],
    detail: ['{thread.updatedAt|ago}'],
    archived: '{thread.archivedAt}',
  },
  open: { command: 'page.thread.open', input: { threadId: '{target}' } },
} satisfies UiContribution

/**
 * A query nothing matched, used with a thread (council 2026-12-14, Raycast's `Use "…" with…`): the text becomes a new
 * thread's draft, in its message box, so Enter drafts and never sends. Rank 10: the first row the palette offers, the
 * one Enter runs.
 */
export const draftThreadFallback = {
  _tag: 'PaletteFallback',
  plugin: 'threads',
  id: 'threads.draft',
  rank: 10,
  when: 'noMatches',
  label: ['Draft new thread'],
  icon: 'plus',
  tone: 'thread',
  keywords: 'new thread draft compose write message ask agent',
  command: 'page.thread.new',
  input: { draft: '{query}' },
} satisfies UiContribution

/** A query nothing matched, searched in the messages a thread keeps (the Messages scope, `m:`). */
export const searchMessagesFallback = {
  _tag: 'PaletteFallback',
  plugin: 'threads',
  id: 'threads.search-messages',
  rank: 30,
  when: 'noMatches',
  label: ['Search messages'],
  icon: 'mail',
  tone: 'message',
  keywords: 'search messages chat find text thread',
  command: 'page.palette.open',
  input: { query: 'm:{query}' },
} satisfies UiContribution

/**
 * The composer's `@t:`: the threads by title, with their project and age, a new thread's composer included. In a message,
 * `t:67cd6304` and a bare short id read as the thread's chip once its read finds it.
 */
export const threadsMentionSource = {
  _tag: 'MentionSource',
  plugin: 'threads',
  id: 'threads.threads',
  kind: 'thread',
  alias: 't',
  bareRefs: true,
  title: 'Threads and files',
  icon: 'chat',
  rank: 20,
  operation: 'threads.list',
  input: { limit: 100 },
  list: 'threads',
  target: 'id',
  label: ['{title}'],
  detail: ['{project|tail}', '{updatedAt|ago}'],
  chip: {
    // One read for every thread a draw names, matched back by the id or prefix each was written as.
    read: { operation: 'threads.titles', input: { threads: '{targets}' }, list: 'threads', match: 'ref' },
    label: ['{title}'],
    card: ['{project|tail}', 'Updated {updatedAt|ago}'],
    // The id the read resolved: a short id (`67cd6304`) opens the thread it names.
    open: { command: 'page.thread.open', input: { threadId: '{id}', newTab: true } },
  },
} satisfies UiContribution

/**
 * The composer's `@p:`: the known projects by name, with their folder (`projects.list`). The agent loop reads a
 * `@project:<folder>` token as that project's name, folder and open threads.
 */
export const projectsMentionSource = {
  _tag: 'MentionSource',
  plugin: 'threads',
  id: 'threads.projects',
  kind: 'project',
  alias: 'p',
  title: 'Projects',
  icon: 'folder',
  rank: 35,
  bare: 3,
  operation: 'projects.list',
  input: {},
  list: 'projects',
  target: 'path',
  label: ['{name}'],
  detail: ['{path|tail}'],
  search: ['{name} {path}'],
  chip: {
    read: { operation: 'projects.list', input: {}, list: 'projects', match: 'path' },
    label: ['{name}'],
    card: ['{path}'],
  },
} satisfies UiContribution
