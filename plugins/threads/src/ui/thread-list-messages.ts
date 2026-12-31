import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { LeftAt } from '@notrecode/web-plugin/hover-intent'
import { HoveredRow } from '@notrecode/web-plugin/hovered-row'
import { ShellSnapshot } from '@notrecode/web-plugin/shell-channel'
import { ThreadGuessEvent } from '@notrecode/web-plugin/thread-guesses'
import { Thread, ThreadSearchHit, ThreadsEvent } from '../contracts.ts'
import { FolderPlacement, ThreadFolder } from '../folder-rules.ts'
import { SnoozePresetSettings } from '../snooze.ts'
import { ThreadSort } from '../thread-sort.ts'
import { DisplayOption, InstallationDisplay } from './list-display.ts'
import { SavedView, SortChoice, ThreadFilter, ThreadGroup } from './list-url.ts'
import { CreatorFace } from './row-creator.ts'
import { RunningShows } from './running-group.ts'
import { RowUsage } from './thread-row-card.ts'
import { TitleGenerationOutcome } from './title-generation.ts'

/**
 * A row's facts (`@notrecode/threads/facts`), mirrored here so the model can hold them while the contract itself loads with
 * the first read.
 */
export const Facts = Schema.Struct({
  thread: Schema.String,
  unread: Schema.Boolean,
  state: Schema.Literals(['idle', 'working', 'waiting', 'failed']),
  activity: Schema.String,
  notified: Schema.Number,
  jobs: Schema.Number,
  backgroundJobs: Schema.Number,
  waitReason: Schema.String,
  subagents: Schema.Number,
  pinned: Schema.Boolean,
  done: Schema.Boolean,
  snoozedUntil: Schema.NullOr(Schema.Number),
  settled: Schema.Boolean,
  parent: Schema.NullOr(Schema.String),
  parentElsewhere: Schema.optionalKey(Schema.Literal(true)),
  empty: Schema.Boolean,
  host: Schema.String,
  waitingOn: Schema.String,
  heldUntrusted: Schema.optionalKey(Schema.Literal(true)),
  inLine: Schema.Boolean,
  resumesAt: Schema.NullOr(Schema.Number),
  wake: Schema.NullOr(Schema.Struct({ on: Schema.String, at: Schema.NullOr(Schema.Number), dead: Schema.optionalKey(Schema.String) })),
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  model: Schema.String,
  account: Schema.String,
})
export type Facts = typeof Facts.Type

/** The list's counts (`@notrecode/threads/facts`, `threads.counts`), mirrored like the facts. */
export const Counts = Schema.Struct({
  all: Schema.Number,
  archived: Schema.Number,
  pinned: Schema.Number,
  done: Schema.Number,
  unread: Schema.Number,
  needsYou: Schema.Number,
  working: Schema.Number,
  inLine: Schema.Number,
  elsewhere: Schema.Array(Schema.Struct({ name: Schema.String, working: Schema.Number })),
  settleAfter: Schema.Number,
  waitingAfter: Schema.Number,
  sections: Schema.Struct({
    'needs-you': Schema.Number,
    pinned: Schema.Number,
    active: Schema.Number,
    waiting: Schema.Number,
    failed: Schema.Number,
    idle: Schema.Number,
    done: Schema.Number,
  }),
  activeSubagents: Schema.Array(Schema.Struct({ thread: Schema.String, ancestors: Schema.Array(Schema.String) })),
  runningThreads: Schema.Array(Schema.Struct({ thread: Schema.String, ancestors: Schema.Array(Schema.String) })),
  subagents: Schema.Array(Schema.Struct({ thread: Schema.String, working: Schema.Number, inLine: Schema.Number, waiting: Schema.Number })),
})
export type Counts = typeof Counts.Type

/** How this server's link to a paired server stands (`web.servers`), for the rows that live there. */
export const HostLink = Schema.Struct({ status: Schema.String, lastSeenAt: Schema.NullOr(Schema.Number) })

/** The rows a `threads.facts` read asks for (sorted ids, comma-joined) and the facts version it serves. */
export const FactsRead = Schema.Struct({ wanted: Schema.String, version: Schema.Number })

/** What a row can be doing right now: a turn works on it, or a turn parked on an approval waits for the person. */
export const ThreadRunState = Schema.Literals(['running', 'waiting'])
export type ThreadRunState = typeof ThreadRunState.Type

export const ThreadListMessage = UiSchema.TaggedEnum({
  /** The shell's facts, from its channel: which row is current, which threads another panel already shows. */
  ReceivedShell: { snapshot: ShellSnapshot },
  /** The project `project.tabs` pinned this list to, from its `project` island param (`''` when it names none). */
  PinnedProject: { project: Schema.String },
  /**
   * `focus`: opened by a key (Enter on the row), so the composer takes the caret, a phone included. `preview`: a single
   * pointer click, opening in the focused group's preview tab (VS Code's italic tab). `message`: a search hit's, which the
   * thread opens at.
   */
  Selected: {
    threadId: Schema.String,
    title: Schema.String,
    newTab: Schema.Boolean,
    background: Schema.optionalKey(Schema.Boolean),
    beside: Schema.optionalKey(Schema.Boolean),
    focus: Schema.optionalKey(Schema.Boolean),
    preview: Schema.optionalKey(Schema.Boolean),
    message: Schema.optionalKey(Schema.String),
    /** The row that was picked, when two rows of the list draw the same thread: the cursor stays on that copy. */
    rowKey: Schema.optionalKey(Schema.String),
  },
  /** J/K, the arrows, Home or End on a row (or ArrowDown in the search): the list's one Tab stop moves to that row. */
  MovedCursor: { threadId: Schema.String },
  /** A row pressed with a mouse or pen: the layout drags it once it moves past the tab threshold, a click stays a click. */
  PressedRow: { threadId: Schema.String, title: Schema.String, x: Schema.Number, y: Schema.Number },
  StartedNew: {},
  /** A project's `+`: a new thread that runs in that folder. */
  StartedIn: { project: Schema.String },
  /** `projects.list`: the known paths, each one's picture (`image`, set or found in its folder; `null` for none), when it was last used, and which are pinned or archived. */
  ReceivedKnownProjects: {
    paths: Schema.Array(Schema.String),
    icons: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    usedAt: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
    pinned: Schema.optionalKey(Schema.Array(Schema.String)),
    archived: Schema.optionalKey(Schema.Array(Schema.String)),
  },
  /** Open a draft with Runs on ready to pick a machine. */
  AskedProject: {},
  /** A project's Remove from the list: its threads stay (`projects.remove`). */
  RemovedProject: { project: Schema.String },
  ProjectRemoved: { project: Schema.String, error: Schema.String },
  /** A project's Pin or Unpin from its header (`projects.pin`). */
  AskPinProject: { project: Schema.String, pinned: Schema.Boolean },
  ProjectPinned: { project: Schema.String, pinned: Schema.Boolean, error: Schema.String },
  /** A project's Archive or Restore from its header (`projects.archive`). */
  AskArchiveProject: { project: Schema.String, archived: Schema.Boolean },
  ProjectArchived: { project: Schema.String, archived: Schema.Boolean, error: Schema.String },
  ReceivedPage: {
    threads: Schema.Array(Thread),
    /** The ids of the first page as it was last read: what a background refresh replaces, so its rows are never kept. */
    firstPage: Schema.optionalKey(Schema.Array(Schema.String)),
    next: Schema.NullOr(Schema.String),
    append: Schema.Boolean,
    empty: Schema.Array(Schema.String),
    /** Answers a background re-read of the first page (`refreshRequest`). */
    refresh: Schema.optionalKey(Schema.Boolean),
    /** The `threads.watch` cursor the page was read at: a change the feed applied after it wins over the page's row. */
    since: Schema.optionalKey(Schema.String),
    /** The feed's `removals` when the page was asked for: a thread removed after that stays out (`ThreadFeed`). */
    asked: Schema.optionalKey(Schema.Number),
  },
  /** A next page still loading after `slowLoadMillis`: only then does the list say so. */
  SlowMore: { cursor: Schema.String },
  TypedQuery: { value: Schema.String },
  ClearedQuery: {},
  /** The quiet view menu's actions: search, Add project, Select threads or Archived. */
  ChoseListAction: { value: Schema.Literals(['search', 'add-project', 'select', 'archived']) },
  /** The quiet search field was left: an empty one folds away again. */
  SearchLeft: {},
  UrlState: { q: Schema.String, sort: SortChoice, filter: Schema.String, group: ThreadGroup, project: Schema.String, by: Schema.String },
  ChoseGroup: { group: ThreadGroup },
  /** The View menu opened or closed; Clear filters (`ResetList`) shows every thread of every project again. */
  ToggledFilters: { open: Schema.Boolean },
  /** A row's \"N subagents ⌄\" opened or closed the threads it delegated to, drawn under it. */
  ToggledChildren: { threadId: Schema.String },
  /** The pointer or keyboard focus came onto a row's chevron: its first subagent page is read ahead while it rests there. */
  AheadChildren: { threadId: Schema.String },
  /** The pointer or keyboard focus left a row's chevron: a read ahead it started is cancelled. */
  UnaheadChildren: { threadId: Schema.String },
  /** Try again under an opened row whose subagent read failed. */
  RetriedChildren: { threadId: Schema.String },
  /** An opened row's Show more: the next `web.subagentsMore` of its subagents, read from the server when not loaded. */
  ShowMoreChildren: { threadId: Schema.String },
  ToggledFinishedChildren: { threadId: Schema.String },
  ToggledWaitingChildren: { threadId: Schema.String },
  /** A subagent page and its rows' facts, read with it so a failed subagent is drawn as one at once. */
  ReceivedChildren: {
    parent: Schema.String,
    threads: Schema.Array(Thread),
    next: Schema.NullOr(Schema.String),
    facts: Schema.optionalKey(Schema.Array(Facts)),
    /**
     * The row's failed subagents, however old: a first page reads them beside its newest page, and they are drawn as
     * active threads (`activeThreads`), not as page rows, so Show more never counts them.
     */
    failed: Schema.optionalKey(Schema.Array(Thread)),
    /** As `ReceivedPage`'s. */
    asked: Schema.optionalKey(Schema.Number),
  },
  /** The read that failed, with the cursor and limit it was asked with (none for a first page). */
  ChildrenFailed: {
    parent: Schema.String,
    message: Schema.String,
    cursor: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Number),
  },
  /** The active subagents and their ancestors read for the Active section: this read holds the key until it answers. */
  ReadingActiveSubagents: { ids: Schema.String },
  /**
   * The active subagents and their ancestors no page held, and the ids the server answered not found for: those are
   * asked once, never again while the list is open.
   */
  LoadedActiveSubagents: {
    threads: Schema.Array(Thread),
    gone: Schema.Array(Schema.String),
    /** As `ReceivedPage`'s. */
    asked: Schema.optionalKey(Schema.Number),
  },
  SubagentWindow: { shown: Schema.Number, more: Schema.Number },
  /** A group's Archive all (orphaned subagents, empty drafts): the batch archive, with its Undo. */
  ArchiveGroup: { threadIds: Schema.Array(Schema.String) },
  ResetList: {},
  /** The counts watch opened: until it sends, the state sections wait for the counts as they wait for the facts. */
  ReadingCounts: {},
  /** `threads.countsWatch` sent: every thread's count per preset and section, not only the loaded page's. */
  LoadedCounts: { counts: Schema.NullOr(Counts) },
  /** `participants.resolve` named the creators of the rows on the page: their names, colours and pictures' hashes. */
  ResolvedCreators: { faces: Schema.Record(Schema.String, CreatorFace) },
  /** A creator's picture was read, by its hash (`''`: it could not be, the initial stays). */
  LoadedCreatorPicture: { hash: Schema.String, url: Schema.String },
  /** `web.servers` answered: each paired server's link, by name. */
  LoadedHosts: { hosts: Schema.Record(Schema.String, HostLink) },
  /** The list learned whether this device has a hovering fine pointer (`(hover: hover) and (pointer: fine)`). */
  HoverCapable: { yes: Schema.Boolean },
  /** The pointer or keyboard focus rested on a row. */
  PointedRow: { thread: Schema.String },
  /** The pointer or keyboard focus left a row. */
  LeftRow: { thread: Schema.String, at: LeftAt },
  /** The row rested long enough for its hover card to open. */
  RestedOnRow: { thread: Schema.String },
  /** The row's hover card closes after a short linger once the pointer left. */
  ClosedRowCard: {},
  /** `usage.thread` answered for the row's card (`null` unknown). */
  LoadedRowUsage: { thread: Schema.String, usage: Schema.NullOr(RowUsage) },
  /** DSH's project picker: open or close it, type in its search, pick a project (`''` for every project). */
  /** The View menu's Project, Sort or Group submenu, or a saved view's `⋯` (`view-<index>`), opened (`''` closes it). */
  OpenedViewSubmenu: { submenu: Schema.String },
  /** The Display menu (Sort, Group and the switches, beside the View button) opened or closed. */
  ToggledDisplayMenu: { open: Schema.Boolean },
  ToggledDisplay: { option: DisplayOption },
  ChoseRunningShows: { shows: RunningShows },
  ChoseProject: { project: Schema.String },
  /**
   * The page's project scope changed (views-and-projects VP7): a project path, `''` for All, `null` once scope is off and
   * the list's own picker chooses again.
   */
  ScopedProject: { project: Schema.NullOr(Schema.String) },
  /** The layout's bubbles changed (VP12, VP18): the paths the list reads on All, `null` once the layout names none. */
  LayoutProjects: { projects: Schema.NullOr(Schema.Array(Schema.String)) },
  /** The row menu's marks (DSH's Pin, Done, Snooze, Mark unread): the reader's own, through `threads.mark`. */
  MarkThread: { threadId: Schema.String, mark: Schema.Literals(['pin', 'unpin', 'done', 'undone', 'snooze-hour', 'snooze-tomorrow', 'wake', 'unread']) },
  /** A Snooze preset picked in the row menu: `preset` is its index in `threads.snoozePresets`. */
  SnoozeThread: { threadId: Schema.String, preset: Schema.Number },
  Marked: { threadId: Schema.String, mark: Schema.optionalKey(Schema.String) },
  DoneSelected: {},
  FinishedSelection: { threads: Schema.Array(Schema.String) },
  /** `threads.mark` failed: the optimistic facts roll back to what the row showed before. */
  MarkFailed: { threadId: Schema.String, mark: Schema.String, message: Schema.String },
  /** Mark all read in the filters popover: every unread row reads at the press, `threads.markAllRead` writes it. */
  ReadAll: {},
  MarkedAllRead: {},
  /** `threads.markAllRead` failed: the rows it read put their unread back. */
  MarkAllReadFailed: { message: Schema.String },
  /** A rename, an archive or a mark pressed anywhere on the page: drawn at once, kept or taken back as its write ends. */
  Guessed: { event: ThreadGuessEvent },
  /**
   * A composer command marked a thread (`/settle`, `threads.mark`): the row took no pick of this list's own, so its
   * facts are read again and the row moves to the section the mark puts it in.
   */
  RemoteMarked: {},
  CopyLink: { threadId: Schema.String },
  CopiedLink: { copied: Schema.Boolean },
  /** A `threads.facts` read started for these rows at this facts version: a later change waits for its answer. */
  ReadingFacts: FactsRead.fields,
  /** `threads.facts` answered for the rows on the page: their state, activity, notices, jobs, subagents and marks. */
  LoadedFacts: { facts: Schema.Array(Facts) },
  /** The server's thread feed: a row created, changed or gone anywhere is applied in place, never a re-read per message. */
  Watched: { event: ThreadsEvent },
  ChoseSort: { sort: ThreadSort },
  /** `threads.listSort` arrived (`list-sort`): the order a list starts on when the address names none. */
  LoadedListSort: { sort: ThreadSort },
  /** `threads.listDisplay` arrived (`list-display`): the Display menu's defaults, field by field. */
  LoadedListDisplay: { display: InstallationDisplay },
  /** `threads.snoozePresets` arrived (`snooze-presets`): the Snooze submenu's presets. */
  LoadedSnoozePresets: { presets: SnoozePresetSettings },
  /** The whole Show (`ListScope`): `''` for every unarchived thread, as All threads and the foot's Archived set it. */
  ChoseFilter: { filter: Schema.String },
  /** One Show state ticked or unticked; the menu stays open, so several combine. */
  ToggledShow: { state: ThreadFilter },
  /** One project picked or unpicked; the submenu stays open, so several combine. */
  PickedProject: { project: Schema.String },
  /** One creator picked or unpicked in Started by (`ListScope.me` or a creator key); several combine (multiplayer M77). */
  PickedCreator: { key: Schema.String },
  /** Started by's Anyone: every creator's threads again. */
  ChoseAnyCreator: {},
  /** A saved view picked from the top of the View menu: its Show, projects, order and grouping at once. */
  PickedView: { index: Schema.Number },
  /** The scope drawn now saved as a view, named for what it shows. */
  SavedCurrentView: {},
  /** The view picked last saved over with the scope drawn now: its name and place kept. */
  UpdatedView: {},
  /** A saved view removed from its row's `⋯`. */
  RemovedView: { index: Schema.Number },
  /** A saved view's row turned into its name field from the row's `⋯`. */
  BeganViewRename: { index: Schema.Number },
  TypedViewName: { value: Schema.String },
  CommittedViewName: {},
  CancelledViewName: {},
  LeftViewName: {},
  FoundHits: {
    hits: Schema.Array(ThreadSearchHit),
    notSearched: Schema.optionalKey(Schema.Array(Schema.String)),
    note: Schema.optionalKey(Schema.String),
    /** As `ReceivedPage`'s. */
    asked: Schema.optionalKey(Schema.Number),
  },
  SearchFailed: { message: Schema.String },
  ReachedEnd: {},
  Ticked: { now: Schema.Number },
  ListHeld: { held: Schema.Boolean },
  /** On a phone with Newest at the bottom (`web.newestAtBottom`): the rows read from the thumb up. */
  ListOrder: { bottom: Schema.Boolean },
  /** One step of a turn, from `agent.events`: it moves that row's chip and place, and the page when it ended. */
  TurnProgress: { step: Schema.Struct({ threadId: Schema.String, state: Schema.NullOr(ThreadRunState) }) },
  /** A review opened or was decided (`threads.factsChanges`): the drawn rows read their facts again. */
  ReviewsMoved: {},
  /** The page registry changed: a plugin's row badge arrived or left. */
  RegistryChanged: { version: Schema.Number },
  ArchiveThread: { threadId: Schema.String },
  /** `also`: what else archiving it changed, in the words of the plugins that changed it. */
  Archived: { threadId: Schema.String, also: Schema.Array(Schema.String) },
  /** Restore, from an archived row's menu: the same `threads.unarchive` the toast's Undo runs. */
  RestoreThread: { threadId: Schema.String },
  Unarchived: { threadId: Schema.String },
  /** Purge, from the same menu: the page dialog asks first (`AskPurge`), then what `threads.delete` said. */
  BeganPurge: { threadId: Schema.String, title: Schema.String, rowKey: Schema.optionalKey(Schema.String) },
  CancelledPurge: { threadId: Schema.String, rowKey: Schema.optionalKey(Schema.String) },
  ConfirmedPurge: { threadId: Schema.String, forks: Schema.Array(Schema.String) },
  Purged: { threadId: Schema.String, purged: Schema.Array(Schema.String), reason: Schema.String, forksLeft: Schema.Int },
  /** Selection mode and the rows it holds: component-local presentation, never in the URL or on disk. */
  ToggledSelecting: {},
  ToggledSelection: { threadId: Schema.String },
  ArchiveSelected: {},
  CheckedSelection: { action: Schema.Literals(['archive', 'done']), threadIds: Schema.Array(Schema.String), facts: Schema.Array(Facts) },
  ArchivedSelected: { archived: Schema.Array(Schema.String), refusedThreadId: Schema.NullOr(Schema.String), refusedReason: Schema.String },
  /**
   * The band a mouse drag draws (`drag-select.ts`): where it began, then the drawn rows it covers at each pointer position
   * and whether Shift or Cmd adds them.
   */
  BeganBand: { row: Schema.String },
  PassedRow: { rows: Schema.Array(Schema.String), add: Schema.Boolean },
  EndedBand: {},
  CancelledBand: {},
  /** The rows a finished archive folded into one stack have left: the notice goes up here, once. */
  RowsFolded: {},
  Refresh: {},
  Failed: { message: Schema.String },
  /** `at`: a right click's pointer, which the menu opens at; absent (or 0, 0 from the context-menu key) under the row's `⋯`. */
  ToggledRowMenu: { threadId: Schema.String, at: Schema.optionalKey(Schema.Struct({ x: Schema.Number, y: Schema.Number })) },
  /** `focusBack`: closed by Escape, so the focus goes back to the row's ⋯. */
  ClosedRowMenu: { focusBack: Schema.Boolean },
  /** The row menu's Snooze ›, Move to folder › or More › submenu opened, or closed. */
  OpenedSubmenu: { submenu: Schema.Literals(['snooze', 'folder', 'more']) },
  ClosedSubmenu: {},
  /** A plugin's row-menu entry picked (`MenuItem` on `thread.row`): the page runs its command (no `page.`), filled for the row. */
  PickedMenuEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  BeganRename: { threadId: Schema.String, title: Schema.String },
  TypedRename: { value: Schema.String },
  CommittedRename: { threadId: Schema.String },
  CancelledRename: {},
  Renamed: { threadId: Schema.String, title: Schema.String },
  /** Generate title chose on a row (menu, key or palette action): asks the title model and keeps the row busy. */
  GenerateTitle: { threadId: Schema.String },
  /** `threads.generateTitle` answered or failed: the row's title updates and the outcome becomes a toast. */
  TitleGenerationDone: { outcome: TitleGenerationOutcome },
  /** Every surface's generating titles changed (`generatingTitles` channel): another tab's call shows on the row too. */
  TitleGeneratingChanged: { threads: Schema.Array(Schema.String) },
  ForkThread: { threadId: Schema.String },
  Forked: { threadId: Schema.String, title: Schema.String },
  /** The page's toast Undo, for a view it removed: `page.thread.viewundo` tells the list with the view it kept. */
  UndoneView: { view: SavedView, index: Schema.Int },
  ToggledProject: { project: Schema.String },
  /** `threads.folders.list` answered: the person's folders in tree order, and the folder each thread is in. */
  ReceivedFolders: { folders: Schema.Array(ThreadFolder), placements: Schema.Array(FolderPlacement) },
  /** `threads.folders.list` failed: the list says why and keeps the folders it had. */
  FoldersUnread: { error: Schema.String },
  /** The folders changed in some window or process (`threads.folders.changes`): they are read again. */
  FoldersMoved: {},
  /** A folder write answered, or failed with `error`: the folders are read again either way. */
  FoldersWritten: { error: Schema.String },
  /** New folder, at the top level or inside another; `threadId` goes into it at once (`''` for none). */
  AskedFolder: { parent: Schema.NullOr(Schema.String), threadId: Schema.String },
  /** The folder is made: the list shows it with its name ready to be typed over. */
  FolderMade: { folder: ThreadFolder, threadId: Schema.String },
  /** A thread, or a folder with all it holds, moved into a folder or to the top level (`null`): by its menu or a drop. */
  MovedThreadTo: { threadId: Schema.String, folder: Schema.NullOr(Schema.String) },
  MovedFolderTo: { folder: Schema.String, parent: Schema.NullOr(Schema.String) },
  /** A row picked up to carry it into a folder, and the drag that ended, a row's or a folder's. */
  Dragged: { threadId: Schema.String },
  Dropped: {},
  /** A folder's header picked up; `Dropped` ends that drag too. */
  DraggedFolder: { folder: Schema.String },
  /** A folder's `+`: a new thread that goes into it. */
  StartedInFolder: { folder: Schema.String },
  ToggledFolderMenu: { folder: Schema.String },
  ClosedFolderMenu: {},
  /** The folder menu's Move to › submenu opened, or closed. */
  ToggledFolderSubmenu: { open: Schema.Boolean },
  BeganFolderRename: { folder: Schema.String },
  TypedFolderName: { value: Schema.String },
  CommittedFolderName: {},
  CancelledFolderName: {},
  RemovedFolder: { folder: Schema.String },
  /** A phone's summary card pressed: its section unfolds and scrolls to the top of the list. */
  JumpedToSection: { section: Schema.Literals(['needs-you', 'running', 'waiting', 'earlier']) },
  /**
   * An item another plugin put in the list (`sidebar.sections`, `threads.list-head`, `threads.list-foot`) asked the page
   * to run a command or open a panel (a DSH session's row opens it, a layout plugin's head + starts a thread): passed on.
   */
  SectionAsked: { event: IslandEvents },
  /** The item under an opened row (`thread.row.children`) said which subagent threads it draws now. */
  ChildrenDrawn: { parent: Schema.String, ids: Schema.Array(Schema.String), working: Schema.Record(Schema.String, Schema.String) },
  /** The pointer or keyboard focus came onto a row that item draws, its words moved, or it left: the list's one card. */
  HoveredChild: { phase: Schema.Literals(['on', 'changed', 'off']), row: HoveredRow, at: LeftAt },
})
export type ThreadListMessage = typeof ThreadListMessage.Type
