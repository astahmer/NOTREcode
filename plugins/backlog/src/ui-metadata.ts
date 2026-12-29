import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'
import type { Column } from './contracts.ts'

/**
 * The board's walkthrough: four steps over the toolbar controls, started from the board's ⋯ menu (Show me around) or
 * the palette.
 */
export const boardWalkthrough = {
  _tag: 'Walkthrough',
  plugin: 'backlog',
  id: 'backlog.board',
  title: 'Show me around the board',
  panel: 'backlog.board',
  steps: [
    { target: '[data-backlog-layout-switch]', title: 'Pick a layout', text: 'The feed shows items by day; your search and filters stay when you switch.' },
    { target: '#backlog-search', title: 'Filter the board', text: "Looks in titles and descriptions; an item's short id works too." },
    { target: '#backlog-display-toggle', title: 'Open display options', text: 'Group by assignee, priority or label, and pick what cards show.' },
    {
      target: '#backlog-new',
      title: 'Add an item',
      text: 'Press C to add one from anywhere on the board.',
      phoneText: 'Write a title first; a description can follow.',
    },
  ],
} satisfies UiContribution

/**
 * The Ready work panel: what an agent can start now, and why every other item waits. An island, so the page loads the
 * panel's code from the plugin's own `./ui/ready` export and the entry chunk carries none of it; the panel kind is the
 * one the v1 frame declared before it (`ui/ready.html`, plans/17 DC5).
 *
 * `multiple: false`: a second Ready work panel would answer the same question with the same read, so opening it again
 * focuses the one that is open.
 */
export const readyPanel = {
  _tag: 'PanelKind',
  plugin: 'backlog',
  id: 'backlog.ready',
  title: 'Ready work',
  category: 'work',
  description: 'Open backlog items, and what each one still waits on.',
  icon: 'listChecks',
  multiple: false,
  // The view's own actions on its title row or sidebar bar (Linear's view header): a new item in the board's composer,
  // and the board. The board draws its own toolbar (with its own New), so it declares none.
  actions: [
    { id: 'new', title: 'New item', icon: 'plus', command: 'page.backlog.compose', input: {}, primary: true },
    { id: 'board', title: 'Open the board', icon: 'kanban', command: 'page.panel.open', input: { kind: 'backlog.board' }, primary: true },
  ],
  source: { _tag: 'Island', module: '@notrecode/backlog/ui/ready' },
} satisfies UiContribution

/**
 * The kanban board (`ui/board.ts`): a panel kind like any other view, so it docks, splits and closes with its tab (the
 * way Linear opens a board as a view of the workspace, not a sheet over it), and the page carries none of its code until
 * it opens. `multiple: false`: one board per installation, so opening it again focuses the open one.
 */
export const boardPanel = {
  _tag: 'PanelKind',
  plugin: 'backlog',
  id: 'backlog.board',
  title: 'Board',
  category: 'work',
  description: 'The kanban board: every backlog item by column, its sheet, and the agent that works on it.',
  icon: 'kanban',
  multiple: false,
  // A board's columns share the pane's width; a centered page would squeeze the last column.
  pageColumn: false,
  /**
   * `item`: the card whose sheet opens with the board (the palette's Backlog row); `capture`: the column whose composer
   * opens over it (Add to backlog), cleared once that composer is done; `project`: the project the board filters by, the
   * page's own when it scopes one (views-and-projects VP21), unless the board opens on an item. Omitted, the board opens
   * alone, on every project.
   */
  params: ['item', 'capture', 'project'],
  instanceKey: 'item',
  project: 'opens',
  paletteLabel: 'Open the board',
  // The board’s capture toolbar is the top.
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/backlog/ui/board' },
} satisfies UiContribution

/**
 * The thread header's backlog chip (owner 2026-12-12, beside the breadcrumb and the work chip): the item the thread is an
 * attempt at, by its tracker key when it mirrors an issue. Draws nothing for a thread no item links to.
 */
export const threadItemChip = {
  _tag: 'SlotItem',
  plugin: 'backlog',
  slot: 'thread.header.lead',
  id: 'backlog.thread-item',
  rank: 62,
  title: 'Backlog item',
  requires: ['backlog.list'],
  source: { _tag: 'Island', module: '@notrecode/backlog/ui/thread-item-chip' },
} satisfies UiContribution

/**
 * The left rail foot's Board (owner round 6, item 2): a command item, so the page draws it as one of its own 30 px rail
 * buttons (a row of the phone's menu) on the first frame, and a press opens the board panel through `page.panel.open`. Only an enabled plugin
 * contributes, so turning the backlog off takes the button with it. Rank 100: above the page's Install (200).
 */
export const boardLauncher = {
  _tag: 'SlotItem',
  plugin: 'backlog',
  slot: 'shell.rail-foot',
  id: 'open-board',
  title: 'Board',
  icon: 'kanban',
  rank: 100,
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'backlog.board' } },
} satisfies UiContribution

/**
 * The composer's `@b:`: board items by title, their ref and column beside them. A bare `b:k3f9` in a message (Start's
 * brief, an agent's answer) reads as the same chip once the item is found.
 */
export const backlogMentionSource = {
  _tag: 'MentionSource',
  plugin: 'backlog',
  id: 'backlog.items',
  kind: 'backlog',
  alias: 'b',
  bareRefs: true,
  title: 'Backlog',
  icon: 'kanban',
  rank: 50,
  bare: 3,
  operation: 'backlog.list',
  input: { search: '{query}', limit: '{limit}' },
  list: 'items',
  target: 'id',
  label: ['{title}'],
  handle: ['b:{id}'],
  detail: ['{status|words}'],
  search: ['{id} {title}'],
  chip: {
    read: { operation: 'backlog.get', input: { id: '{target}' } },
    label: ['{item.title}'],
    card: ['b:{item.id} · {item.status|words}'],
    open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: '{target}' } } },
  },
} satisfies UiContribution

/**
 * A board card (`#backlog-card-<id>`): Mod+. lists the backlog's exposed operations that take the item's `id`, Get on
 * Enter and Claim on Mod+Enter. `operations` keeps the generic `id` to this plugin's own.
 */
export const backlogItemRowKind = {
  _tag: 'RowKind',
  plugin: 'backlog',
  id: 'backlog.item',
  kind: 'backlog-item',
  title: 'Backlog item',
  attribute: 'id',
  prefix: 'backlog-card-',
  fields: ['id'],
  rowActions: ['backlog.get', 'backlog.claim', 'backlog.start', 'backlog.done', 'backlog.move', 'backlog.comment', 'backlog.update', 'backlog.release'],
} satisfies UiContribution

/**
 * The quick add's columns as the non-empty list the contract takes: a board always has one (`defaultColumns`, and the
 * settings check refuses a board without its category columns).
 */
const statusesOf = (
  columns: ReadonlyArray<Column>,
): readonly [{ readonly value: string; readonly label: string }, ...ReadonlyArray<{ readonly value: string; readonly label: string }>] => {
  const [head = { id: 'inbox', name: 'Inbox' }, ...tail] = columns
  return [{ value: head.id, label: head.name }, ...tail.map(column => ({ value: column.id, label: column.name }))]
}

/**
 * The palette's Backlog tab (`b:`): board items by title, their column beside them; a pick opens the board on that item.
 * `capture` is the feed's quick add from the palette (`ui/board.ts` `composer`): the typed text goes to `backlog.capture`, whose
 * own grammar reads `bug:`, `!1` and `#tag`, and `New backlog item` opens its columns inside the palette, one row each.
 */
export const backlogPaletteScope = (columns: ReadonlyArray<Column>) =>
  ({
    _tag: 'PaletteScope',
    plugin: 'backlog',
    id: 'backlog.items',
    title: 'Backlog',
    prefix: 'b',
    rank: 40,
    icon: 'kanban',
    // Council r3: a backlog row wears its own noun and plate, and its capture row ("Add … to backlog") the same.
    kind: 'Backlog',
    tone: 'backlog',
    rowKind: 'backlog-item',
    search: {
      operation: 'backlog.list',
      input: { search: '{query}', limit: '{limit}' },
      list: 'items',
      target: 'id',
      label: ['{title}'],
      detail: ['b:{id}', '{status|words}', '{updatedAt|ago}'],
    },
    open: { command: 'page.panel.open', input: { kind: 'backlog.board', params: { item: '{target}' } } },
    capture: {
      operation: 'backlog.capture',
      input: {},
      label: ['Add “{query}” to backlog'],
      title: 'New backlog item',
      statuses: statusesOf(columns),
      hint: 'Type a title, then pick a column.',
      made: { label: ['Added “{title}”'], detail: ['b:{id}', '{status|words}'] },
    },
  }) satisfies UiContribution

/**
 * Add to backlog: one item from a title and a body, a person's call (an agent creates items through `backlog.create`,
 * which asks its own approval): the run behind the message menu's entry.
 */
export const addCommand = {
  _tag: 'PageCommand',
  plugin: 'backlog',
  id: 'page.backlog.add',
  title: 'Add to backlog',
  description: 'Add a backlog item with this title and body to the first column.',
  input: PageCommands.input(Schema.Struct({ title: Schema.NonEmptyString, body: Schema.optionalKey(Schema.String) })),
  authority: 'human',
  run: { _tag: 'Operation', operation: 'backlog.create', input: { title: '{input.title}', body: '{input.body}' } },
} satisfies UiContribution

/**
 * Add to backlog from the palette (owner 2026-12-15: "a single rich composer input like the feed view", not the create
 * form): the board opens with its composer over it, landing in the first column, as Linear's ⌘K Create issue opens its
 * composer over the view. The same composer as the feed's, so the title is its first line, the body the rest, and `@`,
 * `bug:`, `!1` and `#tag` read as they do there.
 */
export const composeCommand = (columns: ReadonlyArray<Column>) =>
  ({
    _tag: 'PageCommand',
    plugin: 'backlog',
    id: 'page.backlog.compose',
    title: 'New backlog item',
    description: "Open the board with its composer, to write a backlog item that lands in the board's first column.",
    input: PageCommands.input(Schema.Struct({})),
    authority: 'any',
    run: { _tag: 'OpenPanel', kind: 'backlog.board', params: { capture: statusesOf(columns)[0].value } },
    // At rest in Commands (council 2026-12-14): the plate wears the backlog's own tone.
    palette: [{ label: 'Add to backlog', icon: 'kanban', tone: 'backlog', keywords: 'add create new backlog item task todo inbox board', input: {} }],
  }) satisfies UiContribution

/**
 * Add to backlog on a message's ⋯ (additions A1, Linear's "Create issue from message"): the message's first line is the
 * title and its first 500 characters the body.
 */
export const addMessageMenuItem = {
  _tag: 'MenuItem',
  plugin: 'backlog',
  id: 'add-message',
  menu: 'message',
  title: 'Add to backlog',
  icon: 'kanban',
  command: 'page.backlog.add',
  input: { title: '{title}', body: '{text}' },
} satisfies UiContribution
