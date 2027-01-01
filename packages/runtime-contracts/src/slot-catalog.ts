/**
 * The slots the page draws, described for people and plugin authors. Apart from `ui.ts`, which the page loads first: only
 * Page regions and the tests read these words.
 */

/** One place a plugin can put UI: its name, the params each item gets as `IslandParams`, and where it draws. */
export interface SlotCatalogEntry {
  readonly name: string
  readonly params: ReadonlyArray<string>
  readonly what: string
  /** The page's own items there, for a slot a person arranges by name (Page regions); a plugin's come from its declaration. */
  readonly items?: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly rank: number
    readonly hiddenByDefault?: true
    readonly hideable?: { readonly peer: { readonly slot: string; readonly id: string } }
  }>
}

/**
 * Every slot the page draws, as one list a plugin author reads instead of the shell's source. A `:<…>` name is a family
 * (`timeline.card:checks.run`). `apps/web/test/slot-catalog.test.ts` fails when the page draws, or a first-party plugin
 * fills, a slot missing here.
 */
export const slotCatalog: ReadonlyArray<SlotCatalogEntry> = [
  { name: 'shell.drawer', params: [], what: "The phone's menu drawer." },
  { name: 'shell.scrim', params: [], what: 'The dimmed layer behind the open drawer.' },
  { name: 'shell.notices', params: [], what: 'Banners across the top of the page (connection, WebMCP, undo).' },
  { name: 'shell.empty-main', params: [], what: 'What the main area shows with no panel open.' },
  { name: 'shell.rail-foot', params: ['compact'], what: "The left rail's foot: one 30 px square each; the phone's More sheet rows. Takes Command items." },
  {
    name: 'shell.sidebar-nav',
    params: [],
    what: "Over the left sidebar's list, under its head: one worded row per place (New thread, the plugins' Command items). Every item is offered hidden; nothing is drawn until `web.regions` shows one.",
  },
  {
    name: 'shell.rail-projects',
    params: ['compact'],
    what: "Under the left rail's + after a hairline: one place per project or space (a layout plugin's project tiles); the phone's More sheet rows.",
  },
  {
    name: 'shell.rail-threads',
    params: [],
    what: "Over a folded sidebar's rail, above its views: the threads that run or need the person, one tile each (the layout bounds it to five rows and the last tile counts the rest). A press opens the thread.",
  },
  {
    name: 'shell.rail-project-apps',
    params: ['compact'],
    what: 'Beside the left rail (a second 60 px column): the apps of the scoped project. Desktop only: a phone draws no second column. Nothing is drawn while no item fills it.',
  },
  { name: 'shell.phone-lead', params: [], what: "A strip over the phone's shown panel (the scoped project's chip); nothing is drawn while no item fills it." },
  {
    name: 'shell.sidebar-top',
    params: [],
    what: "The left area's top bar after the sidebar toggle: the app's name (offered hidden), Back, Forward and the places walked, New thread and the command palette.",
    items: [
      { id: 'core:name', title: "The app's name", rank: 50 },
      { id: 'core:history', title: 'Back, Forward and Recent places', rank: 100 },
      { id: 'core:new-thread', title: 'New thread', rank: 200 },
      { id: 'core:palette', title: 'Command palette', rank: 300 },
    ],
  },
  { name: 'shell.phone-nav', params: [], what: "The row of the phone's bottom bar, with the page's toast over it." },
  {
    name: 'shell.phone-bar',
    params: [],
    what: "The places of the phone's bottom bar: Threads, Inbox, Search and the plugins' Command items, each drawn as a glyph over its title (keep it to one short word). More always ends the bar.",
    items: [
      { id: 'core:threads', title: 'Threads', rank: 100 },
      { id: 'core:inbox', title: 'Inbox', rank: 200 },
      { id: 'core:search', title: 'Search', rank: 900 },
      { id: 'core:settings', title: 'Settings', rank: 950, hiddenByDefault: true },
    ],
  },
  { name: 'shell.threads', params: ['threadId'], what: "The sidebar: the thread list, then the plugins' sections." },
  { name: 'shell.phone-landing', params: [], what: "The phone's landing page." },
  { name: 'shell.overlays', params: [], what: 'Settings, the palette, the shortcuts sheet, menus and the page dialog.' },
  {
    name: 'shell.first-run',
    params: ['compact', 'remote', 'dismissed'],
    what: "The first-run checklist, or the host's missing step on a remote page; empty once complete.",
  },
  { name: 'shell.first-visit', params: [], what: 'First visit: hands the browser over to the setup page.' },
  { name: 'shell.statusbar', params: [], what: "The status row's container." },
  { name: 'sidebar.sections', params: [], what: 'Sections under the thread list.' },
  {
    name: 'threads.list-head',
    params: ['project'],
    what: "Over the thread list's search: a head for the list's project (`''` for every project); one drawn for a project replaces the picker.",
  },
  {
    name: 'threads.list-toolbar',
    params: ['project'],
    what: "Inline at the end of the thread list's toolbar row: a small status (the quota ring), for the list's project (`''` for every project); on a phone's compact landing the only thing in the toolbar. An item that `replace`s one of the list's own controls stands in for it: the list leaves that control out.",
    items: [
      { id: 'threads:new', title: 'New thread', rank: 100 },
      { id: 'threads:add-project', title: 'Add project', rank: 200 },
      { id: 'threads:display', title: 'Display', rank: 400 },
      { id: 'threads:select', title: 'Select threads', rank: 500 },
      { id: 'threads:filters', title: 'Filters', rank: 600 },
    ],
  },
  { name: 'threads.list-foot', params: ['project'], what: "Under the thread list's rows, for the list's project (`''` for every project)." },
  { name: 'statusbar.items', params: ['threadId'], what: "The status row's chips (accounts, keep-awake, portals); the row wraps." },
  { name: 'palette.actions', params: [], what: "The palette's plugin actions." },
  {
    name: 'setup.accounts',
    params: ['scope'],
    what: "The first-run card's account form: `scope` prefixes its element ids; a write answers `IslandEvents.Answered` with `null`.",
  },
  {
    name: 'setup.project',
    params: ['id', 'project'],
    what: "The first-run folder picker: `id` is its trigger's id, `project` the folder picked; it answers `{ project }`, or `{ clone: { parent, source } }` for Clone a repository….",
  },
  { name: 'host.sections', params: [], what: 'Sections under the readings of the Machine panel, such as what runs on other machines.' },
  { name: 'settings.sections', params: [], what: 'One Settings page each (contribute a SettingsSection, not a SlotItem).' },
  {
    name: 'customize.tab',
    params: ['tab'],
    what: "The Customize panel's tabs: each item is a tab (its `title` is the label) and the panel draws the selected item's body; `tab` is the selected item's id.",
  },
  { name: 'thread.header', params: ['threadId'], what: "A thread panel's top bar." },
  {
    name: 'thread.header.lead',
    params: ['threadId', 'context'],
    what: "The top bar's start group (ports); `context` (for `when` only): where the context column stands.",
  },
  {
    name: 'thread.header.actions',
    params: ['threadId', 'context'],
    what: "The top bar's end group; menu-placed items, those past five and a phone's unpinned ones fold into the ⋯. `context` (for `when` only, never an item's params): column, folded or strip.",
  },
  {
    name: 'thread.body',
    params: ['threadId', 'reader'],
    what: "A thread panel's body, around the timeline; `reader` (for `when`) is `comment` or `view` for a person who may not send, as on `thread.composer`.",
  },
  {
    name: 'thread.composer',
    params: ['threadId', 'reader', 'firstRun', 'project', 'phone', 'host'],
    what: 'The composer card; `reader` is `comment` or `view` for a person who may not send, whose line (`core:reader`) an item may replace. `firstRun` (for `when` only, a new thread): `done` once the first-run card handed over, else `open`. A new thread also hands `project` (the picked folder, empty for the server’s own) and, for `when` only, `phone` (`true` on a phone) and `host` (the paired server it will run on, empty for this one).',
  },
  { name: 'thread.composer.attachments', params: ['threadId'], what: "The composer card's attachment row, above the draft." },
  {
    name: 'thread.composer.binder',
    params: ['threadId'],
    what: "Inside the composer's form, after its field: an item that binds the field (the draft kept for a person's devices, a shared draft) and reports through the field's events.",
  },
  {
    name: 'thread.composer.lead',
    params: ['threadId', 'project', 'host', 'panel'],
    what: 'The composer card, above its field: what an item asks or says about the words being typed. `project` and `host` are set on a new thread only: the folder picked for it and the paired server it will run on; `panel` is the tab the composer belongs to.',
  },
  {
    name: 'thread.composer.start',
    items: [
      { id: 'core:folder', title: 'Folder', rank: 300, hideable: { peer: { slot: 'thread.composer.meter', id: 'core:folder' } } },
      { id: 'core:quota', title: 'Auto-retry', rank: 250, hideable: { peer: { slot: 'thread.composer.meter', id: 'core:quota' } } },
    ],
    params: ['threadId', 'project', 'controls'],
    what: "The composer card's control row, before the model chip; a new thread hands `project` too (the folder picked for it, empty for the server's own), so an item can name what the thread will run with. `controls` (for `when` only) is `meter` where an open thread's settings stand on the meter line instead (a wide page).",
  },
  {
    name: 'thread.composer.end',
    params: ['threadId', 'anchor'],
    what: "The composer card's control row, the model chip, the context ring and Send; `anchor` is the card's id.",
  },
  {
    name: 'thread.composer.dock',
    params: ['threadId', 'panel', 'context'],
    what: "The rows above the composer card: live work, the goal, reminders, plan steps. One with `folds` shows when the person opens Status, and says its state in the thread's one line with a `ThreadBand`; one without stays on the composer. `panel` is the tab a row keeps its fold for, `context` is for `when` only.",
  },
  { name: 'thread.composer.working', params: ['threadId', 'runId', 'panel'], what: "The running turn's Working line." },
  {
    name: 'thread.composer.meter',
    items: [
      { id: 'core:folder', title: 'Folder', rank: 100, hideable: { peer: { slot: 'thread.composer.start', id: 'core:folder' } } },
      { id: 'core:quota', title: 'Auto-retry', rank: 300, hideable: { peer: { slot: 'thread.composer.start', id: 'core:quota' } } },
    ],
    params: ['threadId', 'panel', 'anchor', 'controls'],
    what: 'The meter line under the composer card: what the thread ran and cost, after its folder, approval mode and auto-retry on a wide page; `anchor` is the card a popover opens above, and `panel` the tab whose turns the line lists. `controls` (for `when` only) is `meter` where those settings stand here.',
  },
  {
    name: 'thread.composer.popover',
    params: ['threadId', 'popover', 'anchor'],
    what: 'The popover above the focused composer card; draws only the item `page.composer.popover` names. `anchor` is the card it hangs from.',
  },
  { name: 'thread.start', params: ['threadId'], what: "A new thread's start bar under the composer: folder, workspace, machine." },
  { name: 'thread.rail', params: ['threadId'], what: "The turn rail on the thread panel's right edge." },
  { name: 'thread.replay', params: ['threadId'], what: "Replay mode's dock in the composer's place: the scrubber over the thread's markers." },
  {
    name: 'thread.context',
    params: ['threadId', 'project'],
    what: "The context column beside a thread's messages: the cards plugins declare (ContextCard). On the New page `threadId` is `''` and `project` the folder picked for the new thread (`''` for the server's own).",
  },
  { name: 'thread.row.badges', params: ['threadId', 'inPanel', 'selected'], what: "Beside a thread row's title in the thread list (inline)." },
  {
    name: 'project.tabs',
    params: ['project'],
    what: "A project page's tabs: each item is a tab (its `title` is the label) and the project page draws the selected item's body; `project` is the project's absolute path.",
  },
  {
    name: 'workstream.item',
    params: ['id', 'project', 'kind'],
    what: "A work file's item or ask opened in Workstreams, under its threads: `id` is its `^id`, `project` the project's root and `kind` `item` or `ask`. An item draws its own rows and buttons, and may ask the page to open a panel or run a command.",
  },
  {
    name: 'workstream.pages',
    params: ['project'],
    what: "A page one step inside Workstreams: each item adds an entry in its header (its `title` is the label) and draws in the list's place, under a back arrow, while it is open; `project` is the project the list shows (`''` for every one).",
  },
  {
    name: 'pull-request.sections',
    params: ['root', 'number'],
    what: 'Under a pull request in its detail panel: `root` is the repository root and `number` the pull request number.',
  },
  {
    name: 'thread.row.children',
    params: ['threadId', 'working'],
    what: 'Under a thread row in the thread list: what its running turn started (its subagents).',
  },
  {
    name: 'review.card.actions',
    params: ['threadId', 'runId', 'reviewId', 'project', 'status'],
    what: "A review card's header actions, before Reject and Accept: `project` is the review's project (`''` when null) and `status` its status.",
  },
  {
    name: 'viewer.review',
    params: ['threadId', 'source'],
    what: "A review waiting for a decision, in the viewer's review sheet: `threadId` is the thread whose review is decided and `source` the viewer's source text.",
  },
  { name: 'timeline.card:<tool>', params: ['threadId', 'callId', 'input', 'output', 'isError'], what: 'Under every timeline row of that tool.' },
  {
    name: 'timeline.tool.body:<tool>',
    params: ['threadId', 'callId', 'tool', 'input', 'output', 'isError'],
    what: "An opened tool row's body, instead of its JSON.",
  },
  { name: 'timeline.tool.meta', params: ['threadId', 'callId', 'tool', 'at', 'status'], what: "A tool row's end, beside its status." },
  {
    name: 'timeline.tool.meta:<tool>',
    params: ['threadId', 'callId', 'tool', 'at', 'status', 'place'],
    what: "That tool's rows' meta, beside its title, in place of `timeline.tool.meta`; `place` is `line` inside a group's line.",
  },
  {
    name: 'timeline.part:<kind>',
    params: ['threadId', 'messageId', 'at', 'data', 'text'],
    what: "A message's Extension part of that kind, in place of its text; `text` is that text, and `data` is `null` for a message the item claims by its text (`fromText`).",
  },
  {
    name: 'context.card:<card>',
    params: ['threadId', 'card'],
    what: "The body of one context card (`<plugin>.<id>`), drawn in place of its facts and rows; `card` is the card's id.",
  },
  {
    name: 'timeline.message.meta',
    params: ['threadId', 'messageId', 'at', 'excerpt'],
    what: "Beside a message's Copy; an item marked `data-meta-pinned` keeps the row's actions visible without hover.",
  },
  { name: 'timeline.turn.footer', params: ['threadId', 'runId', 'panel'], what: 'Under a finished turn; `panel` is the tab a list keeps its fold for.' },
  {
    name: 'timeline.turn.live',
    params: ['threadId', 'runId', 'turn', 'since', 'panel'],
    what: "Under a running turn's Working line, or a thread mirroring a CLI subagent: what the thread waits on.",
  },
  { name: 'timeline.rail.meta', params: ['threadId', 'at'], what: "A turn rail mark's card, beside the turn's kind." },
  {
    name: 'markdown.inline:<scheme>',
    params: ['threadId', 'value', 'scheme'],
    what: 'A `<scheme>:<value>` token inside a message line (inline); `markdown.inline:code` is any other inline code span, its text the value.',
  },
  {
    name: 'markdown.code:<language>',
    params: ['threadId', 'language', 'text'],
    what: 'A closed fenced code block of that language, in place of its code; the bar keeps its actions and Copy.',
  },
  {
    name: 'markdown.comment:<name>',
    params: ['threadId', 'name'],
    what: "A block-level `<!--name …-->` HTML comment in a reply, drawn where it stands. Its body comes as the component's props, `text` and `open` (`'true'` while its `-->` is still streaming), which change as it streams. A comment no item claims stays hidden.",
  },
  {
    name: 'setting.control:<kind>',
    params: ['setting', 'label', 'value', 'kind', 'id', 'invalid', 'requires', 'optional'],
    what: "A settings field of that kind: its `x-kind` word, else its JSON Schema `format` (`secret-ref`), else its shape (`string`, `list`). The first item in its declared order draws; a kind nobody draws falls back to the control for the field's shape.",
  },
]
