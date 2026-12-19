import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { KeyboardList } from '@notrecode/web-plugin/keyboard-list'
import { Link } from '@notrecode/web-plugin/link'
import { ListKeys } from '@notrecode/web-plugin/list-keys'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button, Combobox, MenuTrigger, PreviewCard } from '@effect/ui-kit'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import {
  Thread,
  ThreadSearchHit,
  ThreadsEvent,
  threadsArchive,
  threadsFork,
  threadsGet,
  threadsList,
  threadsPurge,
  threadsRename,
  threadsSearch,
  threadsUnarchive,
  threadsWatch,
} from '../contracts.ts'
import { Array, Clock, Duration, Effect, Layer, Option, Queue, Record, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, popupHeight, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { ThreadGlyph } from './thread-glyph.ts'
import { shellChannel, ShellSnapshot, threadOrderChannel, threadPinMarks, threadPinsChannel } from '@notrecode/web-plugin/shell-channel'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { pageSlots, pageTurns } from '@notrecode/web-plugin/page-sources'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { providerIcon, routeIcons } from '@notrecode/web-plugin/provider-icon'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { HoverIntent, hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { toasts } from '@notrecode/web-plugin/toast'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { ListUrl, type ListUrlState, ThreadSort, ThreadFilter, ThreadGroup } from './list-url.ts'
import { readListFolds, RememberListFolds } from './list-folds.ts'
import { UrlSearch } from './search-writer.ts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { ThreadRow, type ThreadProjectGroup } from './thread-list-helpers.ts'
import { RowUsage, rowCardLines } from './thread-row-card.ts'
import { projectNames } from './project-names.ts'
import { type ThreadSection, ThreadSections } from '../thread-sections.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { prefetchThreadPanel } from './thread-prefetch.ts'

/** t3code's Add project: the folder picker over the server's folders (lazy: a list nobody adds to never loads it). */
const ProjectPicker = Component.lazy('ProjectPicker', () => import('./project-picker.ts').then(module => module.ProjectPicker))

/**
 * The sidebar's thread list as an Effect UI component (`plans/30-effect-ui.md`, phase 3): one `threads.list` page, more
 * on the bottom sentinel, a debounced search, project groups with row actions and the archive toast. A row a run is
 * working on sorts first inside its project, in an order its messages never change, and wears its state (`running`,
 * `waiting`) beside the title. The shell reads the
 * thread it shows and the threads other panels hold open from its channel (`@notrecode/web-plugin/shell-channel`), because a
 * root's props are fixed at mount; everything else the list reads through kernel operations itself.
 */

/** One page of the sidebar: small enough to page, large enough that most lists never ask for a second. */
const pageSize = 30

/** An opened row's subagent window (`web.subagentsShown`, `web.subagentsMore`): never every subagent at once. */
const isSubagentWindowSize = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })))
const defaultSubagentsShown = 8
const defaultSubagentsMore = 20

/**
 * A row's facts (`@notrecode/threads/facts`), mirrored here so the model can hold them while the contract itself loads with
 * the first read.
 */
const Facts = Schema.Struct({
  thread: Schema.String,
  unread: Schema.Boolean,
  state: Schema.Literals(['idle', 'working', 'waiting', 'failed']),
  activity: Schema.String,
  notified: Schema.Number,
  jobs: Schema.Number,
  subagents: Schema.Number,
  pinned: Schema.Boolean,
  done: Schema.Boolean,
  snoozedUntil: Schema.NullOr(Schema.Number),
  settled: Schema.Boolean,
  parent: Schema.NullOr(Schema.String),
  empty: Schema.Boolean,
  host: Schema.String,
  waitingOn: Schema.String,
  startedAt: Schema.NullOr(Schema.Number),
  endedAt: Schema.NullOr(Schema.Number),
  model: Schema.String,
  account: Schema.String,
})
type Facts = typeof Facts.Type

/** A row's optimistic mark while `threads.mark` is in flight: the patch to show and the facts to restore on failure. */
const PendingMark = Schema.Struct({
  mark: Schema.String,
  before: Facts,
  pinned: Schema.optionalKey(Schema.Boolean),
  done: Schema.optionalKey(Schema.Boolean),
  snoozedUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  unread: Schema.optionalKey(Schema.Boolean),
})
type PendingMark = typeof PendingMark.Type

/** An opened row's subagent threads read by `threads.list` with `parent`, newest first: how many it draws, the next page. */
const ChildPage = Schema.Struct({
  threads: Schema.Array(Thread),
  next: Schema.NullOr(Schema.String),
  shown: Schema.Number,
  loading: Schema.Boolean,
})

/** The list's counts (`@notrecode/threads/facts`, `threads.counts`), mirrored like the facts. */
const Counts = Schema.Struct({
  all: Schema.Number,
  archived: Schema.Number,
  pinned: Schema.Number,
  done: Schema.Number,
  unread: Schema.Number,
  working: Schema.Number,
  settleAfter: Schema.Number,
  sections: Schema.Struct({
    'needs-you': Schema.Number,
    pinned: Schema.Number,
    active: Schema.Number,
    failed: Schema.Number,
    idle: Schema.Number,
    done: Schema.Number,
  }),
  activeSubagents: Schema.Array(Schema.Struct({ thread: Schema.String, ancestors: Schema.Array(Schema.String) })),
})
type Counts = typeof Counts.Type

/** How this server's link to a paired server stands (`web.servers`), for the rows that live there. */
const HostLink = Schema.Struct({ status: Schema.String, lastSeenAt: Schema.NullOr(Schema.Number) })
const ServersAnswer = Schema.Struct({
  servers: Schema.Array(
    Schema.Struct({ name: Schema.String, status: Schema.optionalKey(Schema.String), lastSeenAt: Schema.optionalKey(Schema.NullOr(Schema.Number)) }),
  ),
})

/**
 * The paired servers' links, read again with the facts while a row of one is on the page (`[hosts, version]`):
 * `web.servers` is web-app's, so a server without it draws its rows without a status, never with a guessed one.
 */
const readHosts = (input: readonly [string, number]) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      if (input[0] === '') return ThreadListMessage.LoadedHosts({ hosts: {} })
      const answer = yield* KernelClient.use(client => client.invokeById('web.servers', {}, { readOnly: true }))
      const decoded = yield* Schema.decodeUnknownEffect(ServersAnswer)(answer)

      return ThreadListMessage.LoadedHosts({
        hosts: Object.fromEntries(decoded.servers.map(server => [server.name, { status: server.status ?? 'unknown', lastSeenAt: server.lastSeenAt ?? null }])),
      })
    }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedHosts({ hosts: {} })))),
  )

/**
 * One row card's usage (`usage.thread`), read lazily when that row's card opens (`[thread, version]`, the facts version
 * and the row's run state): the card's figures move when a turn on that row ends, so it reads them again. A refused or
 * failed read says unknown.
 */
const readRowUsage = (input: readonly [string, string]) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      const thread = input[0]
      const answer = yield* KernelClient.use(client => client.invokeById('usage.thread', { threadId: thread }, { readOnly: true }))
      const usage = yield* Schema.decodeUnknownEffect(RowUsage)(answer)

      return ThreadListMessage.LoadedRowUsage({ thread, usage })
    }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedRowUsage({ thread: input[0], usage: null })))),
  )

/** Whether this device has a pointer that hovers (`(hover: hover) and (pointer: fine)`), emitted at once and on change. */
const hoverCapable = Stream.callback<ThreadListMessage>(queue =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const media = globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')
        if (media === undefined) {
          Queue.offerUnsafe(queue, ThreadListMessage.HoverCapable({ yes: false }))
          return () => {}
        }
        const emit = () => Queue.offerUnsafe(queue, ThreadListMessage.HoverCapable({ yes: media.matches }))
        emit()
        media.addEventListener('change', emit)
        return () => media.removeEventListener('change', emit)
      }),
      unsubscribe => Effect.sync(unsubscribe),
    )
    return yield* Effect.never
  }),
)

/** The threads the shell has open, the active one first: an empty one is a row, not a draft (`threads.counts`' `open`). */
const openThreads = (shell: { readonly activeThreadId: string; readonly openThreadIds: ReadonlyArray<string> }) =>
  [...new Set([shell.activeThreadId, ...shell.openThreadIds])].filter(thread => thread !== '')

/** How long a restarted counts or facts read waits before it asks the server, so a burst of key changes costs one read. */
const burstDebounce = '250 millis'

/**
 * Every thread's counts, read again when the project, the open threads, a thread joining, leaving or archived, or a turn
 * changes (`[project, open, version]`), after the same short wait as the facts.
 */
const readCounts = (input: readonly [string, string, string]) =>
  Stream.concat(
    Stream.succeed(ThreadListMessage.ReadingCounts({ version: input[2] })),
    Stream.fromEffect(
      Effect.gen(function* () {
        yield* Effect.sleep(burstDebounce)
        const contracts = yield* Effect.promise(() => import('../facts-contracts.ts'))
        const open = input[1] === '' ? [] : input[1].split(',')
        const counts = yield* KernelClient.use(client =>
          client.invoke(contracts.threadsCounts, input[0] === '' ? { open } : { project: serverProject(input[0]), open }),
        )

        return ThreadListMessage.LoadedCounts({ counts })
        // A server that cannot count draws the presets without counts, never a count of zero it did not read.
      }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedCounts({ counts: null })))),
    ),
  )

/**
 * The folders threads run in (`projects.list`), read again after a project is added or removed (`version`). A
 * subscription, like the counts: a read nobody asked a person for, so a scene that never adds a project never answers it.
 */
const readKnownProjects = (_version: number) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      const contracts = yield* Effect.promise(() => import('../projects-contracts.ts'))
      const result = yield* KernelClient.use(client => client.invoke(contracts.projectsList, {}))

      return ThreadListMessage.ReceivedKnownProjects({ paths: result.projects.map(project => project.path) })
    }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.ReceivedKnownProjects({ paths: [] })))),
  )

/** The rows a `threads.facts` read asks for (sorted ids, comma-joined) and the facts version it serves. */
const FactsRead = Schema.Struct({ wanted: Schema.String, version: Schema.Number })
/** A row whose turn moved since its facts were asked for: the answer of a read already running does not cover it. */
const factsStale = -1

/** The most rows one `threads.facts` call takes (its input's max length). */
const factsBatch = 100

/**
 * The facts of every loaded row, read again when the pages or a turn change (`version`), in calls of `factsBatch`: a row
 * past the first hundred without facts drew under Idle and outside its parent. A subscription rather than a Command: a
 * read the page did not ask a person for, so a scene that resolves pages never has to answer it. The short wait first
 * coalesces the restarts a burst of changes causes: a restart closes the previous wait before it sends anything.
 */
const readFacts = (input: readonly [string, number]) =>
  Stream.concat(
    Stream.succeed(ThreadListMessage.ReadingFacts({ wanted: input[0], version: input[1] })),
    Stream.fromEffect(
      Effect.gen(function* () {
        yield* Effect.sleep(burstDebounce)
        if (input[0] === '') return ThreadListMessage.LoadedFacts({ facts: [] })
        const contracts = yield* Effect.promise(() => import('../facts-contracts.ts'))
        const found = yield* Effect.forEach(Array.chunksOf(input[0].split(','), factsBatch), threads =>
          KernelClient.use(client => client.invoke(contracts.threadsFacts, { threads })),
        )

        return ThreadListMessage.LoadedFacts({ facts: found.flatMap(batch => batch.facts) })
      }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedFacts({ facts: [] })))),
    ),
  )

/** What a row can be doing right now: a turn works on it, or a turn parked on an approval waits for the person. */
const ThreadRunState = Schema.Literals(['running', 'waiting'])
type ThreadRunState = typeof ThreadRunState.Type

/** One thread a run is working on, as the rows read it: the chip beside the title and the place in the list. */
const ThreadActivity = Schema.Struct({ threadId: Schema.String, state: ThreadRunState })
type ThreadActivity = typeof ThreadActivity.Type

const searchWriter = UrlSearch.debouncedSearch()

export const ThreadListMessage = UiSchema.TaggedEnum({
  /** The shell's facts, from its channel: which row is current, which threads another panel already shows. */
  ReceivedShell: { snapshot: ShellSnapshot },
  /**
   * `focus`: opened by a key (Enter on the row), so the composer takes the caret, a phone included. `preview`: a single
   * pointer click, opening in the focused group's preview tab (VS Code's italic tab).
   */
  Selected: {
    threadId: Schema.String,
    title: Schema.String,
    newTab: Schema.Boolean,
    background: Schema.optionalKey(Schema.Boolean),
    beside: Schema.optionalKey(Schema.Boolean),
    focus: Schema.optionalKey(Schema.Boolean),
    preview: Schema.optionalKey(Schema.Boolean),
  },
  /** J/K, the arrows, Home or End on a row (or ArrowDown in the search): the list's one Tab stop moves to that row. */
  MovedCursor: { threadId: Schema.String },
  /** A row pressed with a mouse or pen: the layout drags it once it moves past the tab threshold, a click stays a click. */
  PressedRow: { threadId: Schema.String, title: Schema.String, x: Schema.Number, y: Schema.Number },
  StartedNew: {},
  /** A project's `+`: a new thread that runs in that folder. */
  StartedIn: { project: Schema.String },
  /** `projects.list` answered: the folders threads run in, newest use first. */
  ReceivedKnownProjects: { paths: Schema.Array(Schema.String) },
  /** The Add project picker added a folder (`projects.add`). */
  AddedProject: { path: Schema.String },
  /** A project's Remove from the list: its threads stay (`projects.remove`). */
  RemovedProject: { project: Schema.String },
  ProjectRemoved: { project: Schema.String, error: Schema.String },
  ReceivedPage: {
    threads: Schema.Array(Thread),
    /** The ids of the first page as it was last read: what a background refresh replaces, so its rows are never kept. */
    firstPage: Schema.optionalKey(Schema.Array(Schema.String)),
    next: Schema.NullOr(Schema.String),
    append: Schema.Boolean,
    empty: Schema.Array(Schema.String),
    /** Answers a background re-read of the first page (`refreshRequest`). */
    refresh: Schema.optionalKey(Schema.Boolean),
  },
  /** A next page still loading after `slowLoadMillis`: only then does the list say so. */
  SlowMore: { cursor: Schema.String },
  TypedQuery: { value: Schema.String },
  ClearedQuery: {},
  UrlState: { q: Schema.String, sort: ThreadSort, filter: ThreadFilter, group: ThreadGroup, project: Schema.String },
  ChoseGroup: { group: ThreadGroup },
  /** The filters popover opened or closed; Reset puts the presets, the order and the grouping back to the defaults. */
  ToggledFilters: { open: Schema.Boolean },
  /** A row's \"N subagents ⌄\" opened or closed the threads it delegated to, drawn under it. */
  ToggledChildren: { threadId: Schema.String },
  /** An opened row's Show more: the next `web.subagentsMore` of its subagents, read from the server when not loaded. */
  ShowMoreChildren: { threadId: Schema.String },
  ToggledFinishedChildren: { threadId: Schema.String },
  ReceivedChildren: { parent: Schema.String, threads: Schema.Array(Thread), next: Schema.NullOr(Schema.String) },
  ChildrenFailed: { parent: Schema.String, message: Schema.String },
  /** The active subagents and their ancestors no page held, read for the Active section. */
  LoadedActiveSubagents: { threads: Schema.Array(Thread) },
  SubagentWindow: { shown: Schema.Number, more: Schema.Number },
  /** A group's Archive all (orphaned subagents, empty drafts): the batch archive, with its Undo. */
  ArchiveGroup: { threadIds: Schema.Array(Schema.String) },
  ResetList: {},
  /** A `threads.counts` read started for this `factsVersion:listVersion`: a later change waits for its answer. */
  ReadingCounts: { version: Schema.String },
  /** `threads.counts` answered: every thread's count per preset and section, not only the loaded page's. */
  LoadedCounts: { counts: Schema.NullOr(Counts) },
  /** `web.servers` answered: each paired server's link, by name. */
  LoadedHosts: { hosts: Schema.Record(Schema.String, HostLink) },
  /** The list learned whether this device has a hovering fine pointer (`(hover: hover) and (pointer: fine)`). */
  HoverCapable: { yes: Schema.Boolean },
  /** The pointer or keyboard focus rested on a row. */
  PointedRow: { thread: Schema.String },
  /** The pointer or keyboard focus left a row. */
  LeftRow: { thread: Schema.String },
  /** The row rested long enough for its hover card to open. */
  RestedOnRow: { thread: Schema.String },
  /** The row's hover card closes after a short linger once the pointer left. */
  ClosedRowCard: {},
  /** `usage.thread` answered for the row's card (`null` unknown). */
  LoadedRowUsage: { thread: Schema.String, usage: Schema.NullOr(RowUsage) },
  /** DSH's project picker: open or close it, type in its search, pick a project (`''` for every project). */
  ToggledProjectMenu: { open: Schema.Boolean },
  TypedProjectQuery: { value: Schema.String },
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
  Marked: { threadId: Schema.String, mark: Schema.optionalKey(Schema.String) },
  /** `threads.mark` failed: the optimistic facts roll back to what the row showed before. */
  MarkFailed: { threadId: Schema.String, mark: Schema.String, message: Schema.String },
  /** Mark all read in the filters popover: every unread row reads at the press, `threads.markAllRead` writes it. */
  ReadAll: {},
  MarkedAllRead: {},
  /** `threads.markAllRead` failed: the rows it read put their unread back. */
  MarkAllReadFailed: { message: Schema.String },
  /** A thread tab's own pin toggled (`page.tab.pin`): the list applies the pin at once, then reads the facts again. */
  RemotePinned: { threadId: Schema.String, pinned: Schema.Boolean },
  CopyLink: { threadId: Schema.String },
  CopiedLink: { copied: Schema.Boolean },
  /** A `threads.facts` read started for these rows at this facts version: a later change waits for its answer. */
  ReadingFacts: FactsRead.fields,
  /** `threads.facts` answered for the rows on the page: their state, activity, notices, jobs, subagents and marks. */
  LoadedFacts: { facts: Schema.Array(Facts) },
  /** The server's thread feed: a row created, changed or gone anywhere is applied in place, never a re-read per message. */
  Watched: { event: ThreadsEvent },
  ChoseSort: { sort: ThreadSort },
  ChoseFilter: { filter: ThreadFilter },
  FoundHits: { hits: Schema.Array(ThreadSearchHit) },
  SearchFailed: { message: Schema.String },
  ReachedEnd: {},
  Ticked: { now: Schema.Number },
  /** One step of a turn, from `agent.events`: it moves that row's chip and place, and the page when it ended. */
  TurnProgress: { step: Schema.Struct({ threadId: Schema.String, state: Schema.NullOr(ThreadRunState) }) },
  /** The page registry changed: a plugin's row badge arrived or left. */
  RegistryChanged: { version: Schema.Number },
  ArchiveThread: { threadId: Schema.String },
  Archived: { threadId: Schema.String },
  UndoArchive: { threadId: Schema.String },
  /** Restore, from an archived row's menu: the same `threads.unarchive` the toast's Undo runs. */
  RestoreThread: { threadId: Schema.String },
  Unarchived: { threadId: Schema.String },
  /** Purge, from the same menu: the page dialog asks first (`AskPurge`), then what `threads.purge` said. */
  BeganPurge: { threadId: Schema.String, title: Schema.String },
  CancelledPurge: { threadId: Schema.String },
  ConfirmedPurge: { threadId: Schema.String },
  Purged: { threadId: Schema.String, purged: Schema.Boolean, reason: Schema.String },
  /** Selection mode and the rows it holds: component-local presentation, never in the URL or on disk. */
  ToggledSelecting: {},
  ToggledSelection: { threadId: Schema.String },
  ArchiveSelected: {},
  ArchivedSelected: { archived: Schema.Array(Schema.String), refusedThreadId: Schema.NullOr(Schema.String), refusedReason: Schema.String },
  UndoSelected: {},
  UndoneSelected: { restored: Schema.Array(Schema.String), refusedThreadId: Schema.NullOr(Schema.String), refusedReason: Schema.String },
  DismissedBatch: {},
  Refresh: {},
  Failed: { message: Schema.String },
  /** `at`: a right click's pointer, which the menu opens at; absent (or 0, 0 from the context-menu key) under the row's `⋯`. */
  ToggledRowMenu: { threadId: Schema.String, at: Schema.optionalKey(Schema.Struct({ x: Schema.Number, y: Schema.Number })) },
  /** `focusBack`: closed by Escape, so the focus goes back to the row's ⋯. */
  ClosedRowMenu: { focusBack: Schema.Boolean },
  /** The row menu's Snooze › or More › submenu opened, or closed. */
  OpenedSubmenu: { submenu: Schema.Literals(['snooze', 'more']) },
  ClosedSubmenu: {},
  /** A plugin's row-menu entry picked (`MenuItem` on `thread.row`): the page runs its command (no `page.`), filled for the row. */
  PickedMenuEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  BeganRename: { threadId: Schema.String, title: Schema.String },
  TypedRename: { value: Schema.String },
  CommittedRename: { threadId: Schema.String },
  CancelledRename: {},
  Renamed: { threadId: Schema.String, title: Schema.String },
  ForkThread: { threadId: Schema.String },
  Forked: { threadId: Schema.String, title: Schema.String },
  Toasted: { message: Schema.String },
  ToastExpired: { id: Schema.Int },
  DismissedToast: {},
  ToggledProject: { project: Schema.String },
  /** A phone's summary card pressed: its section unfolds and scrolls to the top of the list. */
  JumpedToSection: { section: Schema.Literals(['needs-you', 'active', 'done']) },
  /**
   * An item another plugin put in the list (`sidebar.sections`, `threads.list-head`, `threads.list-foot`) asked the page
   * to run a command or open a panel (a DSH session's row opens it, a layout plugin's head + starts a thread): passed on.
   */
  SectionAsked: { event: IslandEvents },
})
export type ThreadListMessage = typeof ThreadListMessage.Type

/**
 * A row picked: `page.thread.open` shows it in the focused thread tab, or in a new tab beside it with `newTab` (middle
 * click, Ctrl/⌘+Enter), as the palette's thread rows do; `background` keeps the current tab active and `beside` splits
 * the group instead of adding a tab to it.
 */
const opened = (input: {
  readonly threadId: string
  readonly title: string
  readonly newTab: boolean
  readonly background?: boolean | undefined
  readonly beside?: boolean | undefined
  readonly focus?: boolean | undefined
  readonly preview?: boolean | undefined
}) =>
  input.beside === true
    ? IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: input.threadId }, beside: true })
    : IslandEvents.RunCommand({
        command: 'thread.open',
        input: input.newTab
          ? {
              threadId: input.threadId,
              title: input.title,
              newTab: true,
              ...(input.background === true ? { background: true } : {}),
            }
          : {
              threadId: input.threadId,
              title: input.title,
              ...(input.focus === true ? { focus: true } : {}),
              ...(input.preview === true ? { preview: true } : {}),
            },
      })

/** The activity list with one thread's state set, or dropped when the turn ended. */
const withRunState = (activity: ReadonlyArray<ThreadActivity>, threadId: string, state: ThreadRunState | null): ReadonlyArray<ThreadActivity> => {
  const rest = activity.filter(entry => entry.threadId !== threadId)
  return state === null ? rest : [...rest, { threadId, state }]
}

/** What a run is doing on one row right now, `''` when no turn works on it. */
const runStateOf = (activity: ReadonlyArray<ThreadActivity>, threadId: string): ThreadRunState | '' =>
  activity.find(entry => entry.threadId === threadId)?.state ?? ''

/**
 * Where a row goes in its group: the rows a run works on first, in their stable order (`ThreadRow.orderActive`), then the
 * rest in the order the sort asked for. Running and waiting share one place, so a turn pausing on a tool never moves
 * its row (owner, 2026-12-13: active threads do not change order).
 */
const activeFirst = (threads: ReadonlyArray<Thread>, activity: ReadonlyArray<ThreadActivity>, sort: ThreadSort): ReadonlyArray<Thread> => {
  const live = new Set(activity.map(entry => entry.threadId))
  return [
    ...ThreadRow.orderActive(
      threads.filter(thread => live.has(thread.id)),
      sort,
    ),
    ...threads.filter(thread => !live.has(thread.id)),
  ]
}

/** One `threads.list` input as this list builds it: a page size, and only the fields that apply. */
interface ListInput {
  readonly limit: number
  cursor?: string
  includeArchived?: boolean
  project?: string
  projects?: ReadonlyArray<string>
  parent?: string
  roots?: boolean
}

/**
 * One `threads.list` input: the page size, the cursor when there is one, and `includeArchived` only for the Archived
 * view, every other view reading roots only. Built field by field so an absent field stays absent instead of arriving as an explicit `undefined`.
 */
const listInput = (options: {
  readonly cursor?: string | undefined
  readonly includeArchived?: boolean | undefined
  readonly project?: string | undefined
  readonly projects?: ReadonlyArray<string> | undefined
}): ListInput => {
  const input: ListInput = { limit: pageSize }
  if (options.cursor !== undefined) input.cursor = options.cursor
  if (options.includeArchived === true) input.includeArchived = true
  // Subagents come with the row that opens them (`readChildPage`): a busy lead's children must not fill the first page.
  else input.roots = true
  // `''` is the threads with no project (the picker's No project), so only an absent project is left out.
  if (options.project !== undefined) input.project = options.project
  if (options.projects !== undefined) input.projects = options.projects
  return input
}

export class LoadThreadsPage extends Command.Service<LoadThreadsPage>()('thread-list-island/LoadThreadsPage', {
  args: {
    cursor: Schema.optionalKey(Schema.String),
    append: Schema.Boolean,
    /** The Archived view is the only one that asks for them: `threads.list` hides archived threads by default. */
    includeArchived: Schema.optionalKey(Schema.Boolean),
    /** The project picker's choice: `threads.list` reads that project's threads only. */
    project: Schema.optionalKey(Schema.String),
    /** The layout's bubble projects while the list shows All: `threads.list` reads only theirs (views-and-projects VP12, VP18). */
    projects: Schema.optionalKey(Schema.Array(Schema.String)),
    /** A background re-read of the first page: the rows and pages already shown stay where they are. */
    refresh: Schema.optionalKey(Schema.Boolean),
  },
  success: ThreadListMessage,
  // The latest read answers: a page asked for before an archive must not land after it and draw the archived row again.
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        cursor,
        append,
        includeArchived,
        project,
        projects,
        refresh,
      }: {
        readonly cursor?: string
        readonly append: boolean
        readonly includeArchived?: boolean
        readonly project?: string
        readonly projects?: ReadonlyArray<string>
        readonly refresh?: boolean
      }) =>
        client.invoke(threadsList, listInput({ cursor, includeArchived, project, projects })).pipe(
          Effect.map(page => ThreadListMessage.ReceivedPage({ threads: page.threads, next: page.next, append, empty: page.empty, refresh: refresh === true })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** One page of a row's subagent threads: only what the opened row draws, never the parent's whole list. */
const readChildPage = (input: { readonly parent: string; readonly limit: number; readonly cursor?: string | undefined }) => {
  const request: ListInput = { parent: input.parent, limit: Math.min(input.limit, 200) }
  if (input.cursor !== undefined) request.cursor = input.cursor
  return KernelClient.use(client => client.invoke(threadsList, request)).pipe(
    Effect.map(page => ThreadListMessage.ReceivedChildren({ parent: input.parent, threads: page.threads, next: page.next })),
    Effect.catch(error => Effect.succeed(ThreadListMessage.ChildrenFailed({ parent: input.parent, message: describeError(error) }))),
  )
}

/**
 * The threads `threads.counts` names as active subagents, or as their ancestors, that no page loaded: read one by one,
 * a thread gone since is left out.
 */
const readActiveSubagents = (ids: string) =>
  Stream.fromEffect(
    KernelClient.use(client => Effect.forEach(ids.split(','), thread => client.invoke(threadsGet, { thread }).pipe(Effect.option), { concurrency: 4 })).pipe(
      Effect.map(read => ThreadListMessage.LoadedActiveSubagents({ threads: read.flatMap(thread => Option.toArray(thread)) })),
      Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
    ),
  )

export class LoadChildren extends Command.Service<LoadChildren>()('thread-list-island/LoadChildren', {
  args: { parent: Schema.String, limit: Schema.Number, cursor: Schema.optionalKey(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly parent: string; readonly limit: number; readonly cursor?: string }) =>
        readChildPage(input).pipe(Effect.provideService(KernelClient, client))
    }),
  )
}

/** The web settings that size an opened row's subagent window, now and after each change. */
const subagentWindow = Stream.suspend(() => pageSettings.of().follow(['web.subagentsShown', 'web.subagentsMore'])).pipe(
  Stream.map(([shown, more]) =>
    ThreadListMessage.SubagentWindow({
      shown: isSubagentWindowSize(shown) ? shown : defaultSubagentsShown,
      more: isSubagentWindowSize(more) ? more : defaultSubagentsMore,
    }),
  ),
)

/**
 * The page read a filter draws: the Archived view asks `threads.list` for archived threads, every other view asks for
 * the plain page. Returning the same args an unfiltered reload always sent keeps the rest of the list unchanged.
 */
/** The picker's \"No project\" (`?project=none`, never a path): `threads.list` reads `''` as the threads with none. */
const noProject = 'none'
/** The picker's "All projects" item: a combobox value is never `''`, which it reads as no value at all. */
const allProjects = 'all'
const serverProject = (project: string) => (project === noProject ? '' : project)

/** `LoadThreadsPage`'s args, built field by field so an absent field stays absent. */
interface PageRequest {
  readonly append: boolean
  cursor?: string
  includeArchived?: boolean
  project?: string
  projects?: ReadonlyArray<string>
}

/** The project part of a request: the chosen project, else on All the bubbles' projects (`view`, `null`: every project). */
const withProject = (request: PageRequest, project: string, view: ReadonlyArray<string> | null) => {
  if (project !== '') request.project = serverProject(project)
  else if (view !== null) request.projects = view
  return request
}

const pageRequest = (filter: ThreadFilter, project = '', view: ReadonlyArray<string> | null = null) => {
  const request: PageRequest = { append: false }
  if (filter === 'archived') request.includeArchived = true
  return withProject(request, project, view)
}

/** The next page's request: the cursor, and the archived threads only in the view that draws them. */
const moreRequest = (filter: ThreadFilter, cursor: string, project = '', view: ReadonlyArray<string> | null = null) => {
  const request: PageRequest = { cursor, append: true }
  if (filter === 'archived') request.includeArchived = true
  return withProject(request, project, view)
}

/** A background re-read of the first page (a turn ended, the list's own refresh): it keeps what is drawn. */
const refreshRequest = (filter: ThreadFilter, project = '', view: ReadonlyArray<string> | null = null) => ({
  ...pageRequest(filter, project, view),
  refresh: true,
})

/** Whether a thread belongs to what the list reads: its chosen project, else on All the bubbles' projects. */
const inListProject = (thread: Thread, project: string, view: ReadonlyArray<string> | null) =>
  project !== '' ? (thread.project ?? '') === serverProject(project) : view === null || (thread.project !== null && view.includes(thread.project))

/** How long a next page may load before the list says "Loading…": a fast page shows nothing at all. */
const slowLoadMillis = 400

/**
 * The rows a background re-read of the first page leaves: the page's own rows, then the rows of the pages loaded after
 * it, which the re-read did not cover. Replacing them all dropped those pages, so the end marker came back into view and
 * loaded them again, flashing "Loading…" at every refresh (owner 2026-12-12).
 */
const refreshedRows = (current: ReadonlyArray<Thread>, page: ReadonlyArray<Thread>, firstPage: ReadonlyArray<string>): ReadonlyArray<Thread> => {
  const fresh = new Set(page.map(thread => thread.id))
  // The rows of the *old* first page are the ones the re-read answers: a thread archived since it was read left that page,
  // so a row of it is not a later page's, even when the list shifts up (an archived row at the top used to be kept, and
  // the sidebar showed the archived thread until the next reload).
  const replaced = new Set(firstPage)
  return [...page, ...current.filter(thread => !fresh.has(thread.id) && !replaced.has(thread.id))]
}

/** Whether two filters draw from different pages: only the Archived view asks `threads.list` for archived threads. */
const crossesArchive = (from: ThreadFilter, to: ThreadFilter): boolean => (from === 'archived') !== (to === 'archived')

/** Typing restarts the run, so the delay debounces: only the query that rests for 150 ms reaches the kernel. */
export class SearchThreads extends Command.Service<SearchThreads>()('thread-list-island/SearchThreads', {
  args: { query: Schema.String },
  success: ThreadListMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ query }: { readonly query: string }) =>
        Effect.sleep(Duration.millis(150)).pipe(
          Effect.andThen(client.invoke(threadsSearch, { query, limit: 20 })),
          Effect.map(result => ThreadListMessage.FoundHits({ hits: result.hits })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.SearchFailed({ message: describeError(error) }))),
        )
    }),
  )
}

const RowMark = Schema.Literals(['pin', 'unpin', 'done', 'undone', 'snooze-hour', 'snooze-tomorrow', 'wake', 'unread'])
type RowMark = typeof RowMark.Type

/** What a row-menu mark sends to `threads.mark`; a snooze's time is read here, so the view stays pure. */
const markInput = (mark: string, now: number) => {
  if (mark === 'pin' || mark === 'unpin') return { pinned: mark === 'pin' }
  if (mark === 'done' || mark === 'undone') return { done: mark === 'done' }
  if (mark === 'snooze-hour') return { snoozedUntil: now + 3_600_000 }
  if (mark === 'snooze-tomorrow') {
    const tomorrow = new Date(now)
    tomorrow.setDate(tomorrow.getDate() + 1)
    tomorrow.setHours(9, 0, 0, 0)
    return { snoozedUntil: tomorrow.getTime() }
  }
  if (mark === 'wake') return { snoozedUntil: null }
  return { unread: true as const }
}

const pendingMark = (mark: RowMark, before: Facts, now: number): PendingMark => ({ mark, before, ...markInput(mark, now) })

/** A read while a mark is in flight shows the mark's patch, so the row does not jump back until the server answers. */
const withPendingMark = (fact: Facts, pending: PendingMark | undefined): Facts =>
  pending === undefined
    ? fact
    : {
        ...fact,
        ...(pending.pinned === undefined ? {} : { pinned: pending.pinned }),
        ...(pending.done === undefined ? {} : { done: pending.done }),
        ...(pending.snoozedUntil === undefined ? {} : { snoozedUntil: pending.snoozedUntil }),
        ...(pending.unread === undefined ? {} : { unread: pending.unread }),
      }

type SettleInput = {
  readonly threads: ReadonlyArray<Thread>
  readonly childPages: Readonly<Record<string, { readonly threads: ReadonlyArray<Thread> }>>
  readonly facts: Readonly<Record<string, Facts>>
  readonly counts: Counts | null
  readonly now: number
}

/** The loaded rows past the settle delay at the list's clock whose facts were read unsettled (`ThreadSections.settledNow`). */
const agedRows = (model: SettleInput): ReadonlyArray<Facts> => {
  const settleAfter = model.counts?.settleAfter ?? null
  if (settleAfter === null) return []
  return [...model.threads, ...Object.values(model.childPages).flatMap(page => page.threads)].flatMap(thread => {
    const facts = model.facts[thread.id]
    if (facts === undefined || facts.settled) return []
    return ThreadSections.settledNow({ facts, updatedAt: thread.updatedAt, now: model.now, settleAfter }) ? [facts] : []
  })
}

/**
 * Where a row whose facts are not read yet goes: past the settle delay it is settled already (owner 2026-12-19: a reload
 * drew 95 rows under Idle until the slow facts read answered), else it waits for its facts.
 */
const unreadPlacement = (model: Pick<SettleInput, 'counts' | 'now'>, thread: Thread) => {
  const settleAfter = model.counts?.settleAfter ?? null
  if (settleAfter === null || thread.updatedAt > model.now - settleAfter) return undefined
  return { pinned: false, done: false, settled: true, snoozedUntil: null, waitingOn: '' }
}

/** The rows' facts as of the list's clock: a row that aged past the settle delay since its read is settled. */
const settledFacts = (model: SettleInput): Readonly<Record<string, Facts>> => {
  const aged = agedRows(model)
  return aged.length === 0 ? model.facts : { ...model.facts, ...Object.fromEntries(aged.map(facts => [facts.thread, { ...facts, settled: true }])) }
}

const stateOfModel = (
  model: { readonly activity: ReadonlyArray<ThreadActivity>; readonly facts: Readonly<Record<string, Facts>> },
  threadId: string,
): Facts['state'] => {
  const live = model.activity.find(entry => entry.threadId === threadId)?.state
  if (live === 'running') return 'working'
  if (live === 'waiting') return 'waiting'
  return model.facts[threadId]?.state ?? 'idle'
}

const sectionOfModel = (
  model: { readonly activity: ReadonlyArray<ThreadActivity>; readonly facts: Readonly<Record<string, Facts>> },
  threadId: string,
): ThreadSection => ThreadSections.sectionOf({ archived: false, state: stateOfModel(model, threadId), facts: model.facts[threadId] })

const adjustCounts = (counts: Counts | null, from: ThreadSection, to: ThreadSection): Counts | null => {
  if (counts === null || from === to) return counts
  const move = (sections: Counts['sections'], section: ThreadSection, delta: number): Counts['sections'] =>
    section === 'archived' ? sections : { ...sections, [section]: Math.max(0, sections[section] + delta) }
  return {
    ...counts,
    sections: move(move(counts.sections, from, -1), to, 1),
    pinned: Math.max(0, counts.pinned + (to === 'pinned' ? 1 : 0) - (from === 'pinned' ? 1 : 0)),
    done: Math.max(0, counts.done + (to === 'done' ? 1 : 0) - (from === 'done' ? 1 : 0)),
  }
}

export class MarkThread extends Command.Service<MarkThread>()('thread-list-island/MarkThread', {
  args: { threadId: Schema.String, mark: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, mark }) =>
        Effect.gen(function* () {
          const contracts = yield* Effect.promise(() => import('../facts-contracts.ts'))
          const now = yield* Clock.currentTimeMillis
          yield* client.invoke(contracts.threadsMark, { thread: threadId, ...markInput(mark, now) })

          return ThreadListMessage.Marked({ threadId, mark })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(ThreadListMessage.MarkFailed({ threadId, mark, message: `Could not mark the thread: ${describeError(error)}` })),
          ),
        )
    }),
  )
}

/** Mark all read: the caller's every unread thread of the project the list shows (`''`: every project). */
export class MarkAllRead extends Command.Service<MarkAllRead>()('thread-list-island/MarkAllRead', {
  args: { project: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project }) =>
        Effect.gen(function* () {
          const contracts = yield* Effect.promise(() => import('../facts-contracts.ts'))
          yield* client.invoke(contracts.threadsMarkAllRead, project === '' ? {} : { project: serverProject(project) })

          return ThreadListMessage.MarkedAllRead()
        }).pipe(
          Effect.catch(error => Effect.succeed(ThreadListMessage.MarkAllReadFailed({ message: `Could not mark the threads read: ${describeError(error)}` }))),
        )
    }),
  )
}

/** Copy link: the thread's address on this page, onto the clipboard (DSH's Copy thread link). */
export class CopyLink extends Command.Service<CopyLink>()('thread-list-island/CopyLink', { args: { threadId: Schema.String }, success: ThreadListMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // The public URL a running tunnel opened, read now: a link copied here must open on a friend's machine.
      return ({ threadId }: { readonly threadId: string }) =>
        PageAddress.refresh(client).pipe(
          Effect.andThen(copyText(PageAddress.of(`/?view=thread&thread=${threadId}`))),
          Effect.map(copied => ThreadListMessage.CopiedLink({ copied })),
        )
    }),
  )
}

class ArchiveThread extends Command.Service<ArchiveThread>()('thread-list-island/ArchiveThread', {
  args: { threadId: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(threadsArchive, { thread: threadId }).pipe(
          Effect.map(thread => ThreadListMessage.Archived({ threadId: thread.id })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

export class UnarchiveThread extends Command.Service<UnarchiveThread>()('thread-list-island/UnarchiveThread', {
  args: { threadId: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(threadsUnarchive, { thread: threadId }).pipe(
          Effect.map(thread => ThreadListMessage.Unarchived({ threadId: thread.id })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * Asks the page dialog whether to purge the row: it names the row, says what goes with it and that there is no Undo,
 * and only a person answers it. A dialog already open answers as the list's error, naming the one to settle first.
 */
class AskPurge extends Command.Service<AskPurge>()('thread-list-island/AskPurge', {
  args: { threadId: Schema.String, title: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ threadId, title }: { readonly threadId: string; readonly title: string }) =>
        askPerson<typeof ThreadListMessage.Type>(dialogs, {
          plugin: 'threads',
          title: `Purge “${title}” for good?`,
          body: 'Its messages, search entries and lineage links are deleted with it. There is no Undo: this cannot be undone.',
          confirmLabel: 'Purge for good',
          tone: 'danger',
          yes: ThreadListMessage.ConfirmedPurge({ threadId }),
          no: ThreadListMessage.CancelledPurge({ threadId }),
          busy: message => ThreadListMessage.Failed({ message }),
        })
    }),
  )
}

/**
 * Deletes one archived thread for good, with what it holds: the existing `threads.purge` for that one id, with the
 * `confirm: true` its contract demands. The answer is read as it is: a row the server skipped is never reported as
 * purged.
 */
class PurgeThread extends Command.Service<PurgeThread>()('thread-list-island/PurgeThread', {
  args: { threadId: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(threadsPurge, { threads: [threadId], confirm: true }).pipe(
          Effect.map(result =>
            ThreadListMessage.Purged({
              threadId,
              purged: result.purged.includes(threadId),
              reason: result.skipped.find(skip => skip.thread === threadId)?.reason ?? '',
            }),
          ),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * The most rows one batch takes: past this a selection is not a review any more, and an undo nobody reads is not an
 * undo. The cap is presentation only, so it lives here rather than in `threads`.
 */
const maxSelected = 50

/** The opened rows this device keeps: ids outlive their threads, so only the most recent ones are remembered. */
const maxOpenedParents = 200

/**
 * Archives the rows a person picked: the existing `threads.archive`, one call per id and in the order the list drew
 * them, and it stops at the first refusal. A batch that raced ahead would hide rows nobody watched succeed, which is
 * the one thing an Undo for "the successful ones" cannot repair.
 */
export class ArchiveSelected extends Command.Service<ArchiveSelected>()('thread-list-island/ArchiveSelected', {
  args: { threadIds: Schema.Array(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadIds }: { readonly threadIds: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const archived: Array<string> = []
          let refused: { readonly threadId: string; readonly reason: string } | null = null
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one archive at a time and it stops at the first refusal: the later ids must not run after that
          for (const threadId of threadIds) {
            const answered = yield* client.invoke(threadsArchive, { thread: threadId }).pipe(Effect.result)
            if (answered._tag === 'Success') archived.push(answered.success.id)
            else {
              refused = { threadId, reason: describeError(answered.failure) }
              break
            }
          }

          return ThreadListMessage.ArchivedSelected({
            archived,
            refusedThreadId: refused === null ? null : refused.threadId,
            refusedReason: refused === null ? '' : refused.reason,
          })
        })
    }),
  )
}

/** Restores exactly the rows the batch archived: no other id, and no other privilege, reaches this list. */
export class UndoSelected extends Command.Service<UndoSelected>()('thread-list-island/UndoSelected', {
  args: { threadIds: Schema.Array(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadIds }: { readonly threadIds: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const restored: Array<string> = []
          let refused: { readonly threadId: string; readonly reason: string } | null = null
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one restore at a time and it stops at the first refusal, so the notice names one row and keeps the rest
          for (const threadId of threadIds) {
            const answered = yield* client.invoke(threadsUnarchive, { thread: threadId }).pipe(Effect.result)
            if (answered._tag === 'Success') restored.push(answered.success.id)
            else {
              refused = { threadId, reason: describeError(answered.failure) }
              break
            }
          }

          return ThreadListMessage.UndoneSelected({
            restored,
            refusedThreadId: refused === null ? null : refused.threadId,
            refusedReason: refused === null ? '' : refused.reason,
          })
        })
    }),
  )
}

export class RemoveProject extends Command.Service<RemoveProject>()('thread-list-island/RemoveProject', {
  args: { project: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ project }) =>
        Effect.promise(() => import('../projects-contracts.ts')).pipe(
          Effect.flatMap(contracts => client.invoke(contracts.projectsRemove, { path: project })),
          Effect.map(() => ThreadListMessage.ProjectRemoved({ project, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.ProjectRemoved({ project, error: describeError(error) }))),
        )
    }),
  )
}

export class RenameThread extends Command.Service<RenameThread>()('thread-list-island/RenameThread', {
  args: { threadId: Schema.String, title: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, title }: { readonly threadId: string; readonly title: string }) =>
        client.invoke(threadsRename, { thread: threadId, title }).pipe(
          Effect.map(thread => ThreadListMessage.Renamed({ threadId: thread.id, title: thread.title })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

class ForkThread extends Command.Service<ForkThread>()('thread-list-island/ForkThread', { args: { threadId: Schema.String }, success: ThreadListMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(threadsFork, { threadId }).pipe(
          Effect.map(thread => ThreadListMessage.Forked({ threadId: thread.id, title: thread.title })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** The one toast leaves after five seconds; its id keeps an older timer from dismissing a newer toast. */
export class ExpireToast extends Command.Service<ExpireToast>()('thread-list-island/ExpireToast', { args: { id: Schema.Int }, success: ThreadListMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id }: { readonly id: number }) => Effect.sleep(Duration.millis(5000)).pipe(Effect.as(ThreadListMessage.ToastExpired({ id })))),
  )
}

/** Reports a next page still loading after `slowLoadMillis`, named by its cursor so a page that answered is never marked slow. */
export class WaitSlowMore extends Command.Service<WaitSlowMore>()('thread-list-island/WaitSlowMore', {
  args: { cursor: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ cursor }: { readonly cursor: string }) =>
      Effect.sleep(Duration.millis(slowLoadMillis)).pipe(Effect.as(ThreadListMessage.SlowMore({ cursor }))),
    ),
  )
}

/** The row ages are drawn against a ticking clock, so the view stays pure. */
export class ReadClock extends Command.Service<ReadClock>()('thread-list-island/ReadClock', { args: {}, success: ThreadListMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.map(Clock.currentTimeMillis, now => ThreadListMessage.Ticked({ now }))))
}

/** The sentinel after the last row: nearing it (`ReachEdge`'s shared read-ahead) loads the page after the cursor `threads.list` returned. */
const reachEnd = ReachEdge({ edge: 'end' }).pipe(Mount.map(() => ThreadListMessage.ReachedEnd()))

/** A rename field opens with the whole title selected, so typing replaces it (Finder, VS Code, Linear). */
export const SelectRenameTitle = Mount.make('ThreadRenameSelectAll', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    if (element instanceof HTMLInputElement) {
      element.focus()
      element.select()
    }
  }),
)
/** Starts the thread panel's chunks after the pointer or focus rests on a row, so the first open comes from cache. */
export const RowPrefetch = Mount.make('ThreadRowPrefetch', { args: {} }, (node: Element) =>
  Effect.sync(() => {
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    let waiting = ''
    const cancel = () => {
      if (timer !== undefined) globalThis.clearTimeout(timer)
      timer = undefined
      waiting = ''
    }
    const schedule = (event: Event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-thread]') : null
      const threadId = target?.getAttribute('data-thread') ?? ''
      if (threadId === '' || threadId === waiting) return
      cancel()
      waiting = threadId
      timer = globalThis.setTimeout(() => {
        timer = undefined
        waiting = ''
        if (node.isConnected) prefetchThreadPanel(threadId)
      }, 80)
    }
    const leave = (event: Event) => {
      const related = event instanceof PointerEvent ? event.relatedTarget : event instanceof FocusEvent ? event.relatedTarget : null
      if (related instanceof Node && node.contains(related)) return
      cancel()
    }
    node.addEventListener('pointerover', schedule)
    node.addEventListener('focusin', schedule)
    node.addEventListener('pointerout', leave)
    node.addEventListener('focusout', leave)
    return Component.noop
  }),
)
const selectAllMount = SelectRenameTitle({}).pipe(Mount.map(() => Component.noop))

const withTitle = (threads: ReadonlyArray<Thread>, threadId: string, title: string): ReadonlyArray<Thread> =>
  threads.map(thread => (thread.id === threadId ? { ...thread, title } : thread))

const mergePage = (current: ReadonlyArray<Thread>, page: ReadonlyArray<Thread>): ReadonlyArray<Thread> => {
  const known = new Set(current.map(thread => thread.id))
  return [...current, ...page.filter(thread => !known.has(thread.id))]
}

/** What a batch picks from: the threads the filter draws, minus the project groups folded away. */
interface RenderedList {
  readonly threads: ReadonlyArray<Thread>
  readonly filter: ThreadFilter
  readonly facts: Readonly<Record<string, Facts>>
  readonly collapsed: ReadonlyArray<string>
}

/** The threads the caller has not read to the end (`threads.facts`): what the Unread preset draws and counts. */
const unreadOf = (facts: Readonly<Record<string, Facts>>) => Object.values(facts).flatMap(fact => (fact.unread ? [{ thread: fact.thread }] : []))

/** The rows the list draws right now, in the order it draws them. A row it does not draw cannot be picked. */
const renderedThreads = (model: RenderedList): ReadonlyArray<Thread> =>
  ThreadRow.projectGroups(ThreadRow.drawnThreads(model.threads, model.filter, unreadOf(model.facts)), model.collapsed)
    .filter(group => !group.collapsed)
    .flatMap(group => group.threads)

/** What the Active section reads its subagents from: the counts that name them and the threads the list holds. */
type ActiveInput = {
  readonly counts: Counts | null
  readonly filter: ThreadFilter
  readonly group: ThreadGroup
  readonly expandedParents: ReadonlyArray<string>
  readonly threads: ReadonlyArray<Thread>
  readonly childPages: Readonly<Record<string, { readonly threads: ReadonlyArray<Thread> }>>
  readonly activeThreads: ReadonlyArray<Thread>
}

/** Every thread the list holds: its pages, the opened rows' subagent pages and the active subagents read for Active. */
const knownThreads = (model: Pick<ActiveInput, 'threads' | 'childPages' | 'activeThreads'>): ReadonlyArray<Thread> => [
  ...model.threads,
  ...Object.values(model.childPages).flatMap(page => page.threads),
  ...model.activeThreads,
]

/**
 * The subagents a turn works on at any depth that the Active section draws, each with its ancestors root first (owner
 * 2026-12-20: running grandchildren drew nowhere). One already nested under an opened chain of loaded rows stays there
 * alone; the sections are the state grouping's, under All and Working.
 */
const activeSubagentRows = (model: ActiveInput): ReadonlyArray<{ readonly thread: Thread; readonly ancestors: ReadonlyArray<string> }> => {
  if (model.counts === null || model.group !== 'state' || (model.filter !== 'all' && model.filter !== 'working')) return []
  const known = new Map(knownThreads(model).map(thread => [thread.id, thread]))
  const roots = new Set(model.threads.map(thread => thread.id))
  return model.counts.activeSubagents.flatMap(entry => {
    const thread = known.get(entry.thread)
    if (thread === undefined || thread.archivedAt !== null) return []
    const nested = roots.has(entry.ancestors[0] ?? '') && entry.ancestors.every(ancestor => model.expandedParents.includes(ancestor))
    return nested ? [] : [{ thread, ancestors: entry.ancestors }]
  })
}

/** The active subagents and their ancestors the list holds no thread of yet, sorted: what the Active section reads. */
const missingActive = (model: Pick<ActiveInput, 'counts' | 'threads' | 'childPages' | 'activeThreads'>): string => {
  const known = new Set(knownThreads(model).map(thread => thread.id))
  const wanted = (model.counts?.activeSubagents ?? []).flatMap(entry => [entry.thread, ...entry.ancestors])
  return [...new Set(wanted)]
    .filter(id => !known.has(id))
    .sort()
    .join(',')
}

/** What decides which loaded rows the list draws: its presets, grouping, folds, opened rows and search. */
type DrawnInput = SettleInput &
  ActiveInput & {
    readonly filter: ThreadFilter
    readonly group: ThreadGroup
    readonly collapsed: ReadonlyArray<string>
    readonly activity: ReadonlyArray<ThreadActivity>
    readonly empty: ReadonlyArray<string>
    readonly activeThreadId: string
    readonly openThreadIds: ReadonlyArray<string>
    readonly expandedParents: ReadonlyArray<string>
    readonly factsRead: boolean
    readonly query: string
    readonly hits: ReadonlyArray<ThreadSearchHit>
  }

/** Whether a state section is folded: Done and Archived start folded, a press flips either way. */
const sectionFolded = (model: Pick<DrawnInput, 'filter' | 'collapsed'>, section: Section) => {
  // The Archived view holds archived rows only: its section starts open there.
  const folded = foldedSections.includes(section) && !(section === 'archived' && model.filter === 'archived')
  return folded !== model.collapsed.includes(`section:${section}`)
}

/**
 * The loaded rows the list draws now: the rows of its open sections or groups, the opened extra groups' rows, and the
 * subagents under each opened row that is drawn. What the list asks the server about, so a folded Done costs nothing.
 */
const drawnRows = (model: DrawnInput): ReadonlySet<string> => {
  if (model.query.trim() !== '') return new Set(model.hits.map(hit => hit.thread.id))
  if (model.group === 'state' && !model.factsRead) return new Set()
  const facts = settledFacts(model)
  const read = { activity: model.activity, facts }
  const busy = (threadId: string) => ['working', 'waiting'].includes(stateOfModel(read, threadId))
  const presets = ThreadRow.drawnThreads(model.threads, model.filter, unreadOf(facts))
  const threads =
    model.filter === 'working'
      ? presets.filter(thread => busy(thread.id))
      : model.filter === 'done'
        ? presets.filter(thread => facts[thread.id]?.done === true || facts[thread.id]?.settled === true)
        : presets
  const loaded = new Set(model.threads.map(thread => thread.id))
  const open = openThreads(model)
  const placeOf = (thread: Thread) =>
    ThreadSections.placeOf({
      facts: facts[thread.id],
      listed: parent => loaded.has(parent),
      emptyMarked: model.empty.includes(thread.id),
      open: open.includes(thread.id),
      archived: thread.archivedAt !== null,
    })
  const rows = threads.filter(thread => placeOf(thread) === 'row')
  const roots =
    model.group === 'state'
      ? rows.filter(
          thread =>
            !sectionFolded(
              model,
              ThreadSections.sectionOf({
                archived: thread.archivedAt !== null,
                state: stateOfModel(read, thread.id),
                facts: facts[thread.id] ?? unreadPlacement(model, thread),
              }),
            ),
        )
      : model.group === 'none'
        ? rows
        : (model.group === 'host' ? ThreadRow.hostGroups(rows, model.collapsed) : ThreadRow.projectGroups(rows, model.collapsed))
            .filter(group => !group.collapsed)
            .flatMap(group => group.threads)
  const extras = threads.filter(thread => {
    const place = placeOf(thread)
    if (place === 'draft') return model.collapsed.includes('extra:drafts')
    return place === 'orphan' && model.collapsed.includes(`extra:parent:${facts[thread.id]?.parent ?? ''}`)
  })
  const childrenOf = (parent: string) => [...model.threads.filter(thread => facts[thread.id]?.parent === parent), ...(model.childPages[parent]?.threads ?? [])]
  const withOpened = (level: ReadonlyArray<string>, drawn: ReadonlySet<string>): ReadonlySet<string> => {
    const children = level
      .filter(id => model.expandedParents.includes(id))
      .flatMap(id => childrenOf(id).map(child => child.id))
      .filter(id => !drawn.has(id))
    return children.length === 0 ? drawn : withOpened(children, new Set([...drawn, ...children]))
  }
  const active = sectionFolded(model, 'active') ? [] : activeSubagentRows(model).map(entry => entry.thread)
  const top = [...roots, ...extras, ...active].map(thread => thread.id)
  return withOpened(top, new Set(top))
}

/**
 * The rows whose facts the list asks for, sorted: each row never read (its age only guesses its section: an old pinned
 * row or one waiting on an approval is not Done) and each drawn row, once per facts version. A row read under a folded
 * section is read again only once it is drawn.
 */
const wantedFacts = (model: DrawnInput & { readonly factsVersion: number; readonly factsAt: Readonly<Record<string, number>> }) => {
  const drawn = drawnRows(model)
  const loaded = knownThreads(model).map(thread => thread.id)
  return [...new Set(loaded)]
    .filter(id => (model.facts[id] === undefined || drawn.has(id)) && model.factsAt[id] !== model.factsVersion)
    .sort()
    .join(',')
}

/** An archived row is read-only, so a batch never takes one: the Archived view offers no selection at all. */
const selectableThreads = (model: RenderedList): ReadonlyArray<Thread> => renderedThreads(model).filter(thread => thread.archivedAt === null)

/** The title the notice names a row by; the row is still drawn unless it was archived, so the id is the last resort. */
const titleOf = (threads: ReadonlyArray<Thread>, threadId: string): string => threads.find(thread => thread.id === threadId)?.title ?? threadId

/**
 * What the batch notice says: how many rows changed, and the one that did not with the plain reason its operation
 * gave. A failed Undo keeps the ids it could not restore, so the button stays and can be pressed again.
 */
const batchNoticeText = (input: {
  readonly done: number
  readonly total: number
  readonly verb: 'archived' | 'restored'
  readonly refusal: { readonly title: string; readonly reason: string } | null
}): string => {
  const counted = `${input.verb === 'archived' ? 'Archived' : 'Restored'} ${input.done === 1 ? '1 thread' : `${input.done} threads`}`
  if (input.refusal === null) return `${counted}.`
  if (input.done === 0)
    return input.verb === 'archived'
      ? `Could not archive “${input.refusal.title}”: ${input.refusal.reason}`
      : `Could not restore “${input.refusal.title}”: ${input.refusal.reason}`
  return `${counted} of ${input.total}. “${input.refusal.title}” could not be ${input.verb}: ${input.refusal.reason}`
}

/** The receipt a purge leaves: the row that went, and that it is not coming back. */
const purgeToastText = (title: string): string => `Purged “${title}” for good.`

/** Why a skipped purge deleted nothing: the row was restored since, or it is not there any more. */
const purgeSkipText = (title: string, reason: string): string =>
  reason === 'not-archived' ? `“${title}” was restored since, so nothing was deleted.` : `“${title}” is no longer there, so nothing was deleted.`

const selectBase = {
  display: 'flex',
  flex: 1,
  alignItems: 'center',
  gap: 1,
  minWidth: 0,
  minHeight: '32px',
  paddingInline: 1.25,
  border: 0,
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 'md',
  textAlign: 'left',
  cursor: 'pointer',
  // Keyboard focus stays visible on the row's one Tab stop (owner 2026-12-16): a 2 px ring inside the row.
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  phone: { minHeight: '44px' },
} as const

/** The open row's wash puts `fg-subtle` under 4.5:1 (4.21 light, 4.22 dark): its quiet text steps up to `fg-muted`. */
const onActiveRow = { '[data-active="true"] &': { color: 'fg-muted' } } as const

const ageBase = {
  color: 'fg-subtle',
  fontSize: 'xs',
  ...onActiveRow,
  fontVariantNumeric: 'tabular-nums',
  wide: { _groupHover: { visibility: 'hidden' }, _groupFocusWithin: { visibility: 'hidden' } },
} as const

const listBase = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  overflowY: 'auto',
  paddingTop: 0,
  paddingInline: 1,
  paddingBottom: 1,
  // A phone: iOS's 16 px margins, room under the last row for the round New button, and one mark for a waiting row
  // (its dot), not the dot and the inbox's count (visual council round 5).
  phone: {
    paddingInline: 2,
    '&::after': { content: '""', flex: 'none', height: '72px' },
    '& #section-rows-needs-you [data-part="unread"]': { display: 'none' },
  },
} as const

const styles = {
  /** The panel's body: the list fills it, the other plugins' sections sit under it. */
  host: css.class({ display: 'flex', flex: 1, flexDirection: 'column', height: '100%', minHeight: 0, minWidth: 0 }),
  /**
   * Other plugins' sections under the rows (a DSH group): right after the last row when the list is short, never pushed
   * out of view by a long one (at most 45% of the panel, scrolling on its own), as Slack keeps its sections in reach.
   */
  sidebarSlot: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '0 1 auto',
    gap: 0.5,
    minHeight: 0,
    maxHeight: '45%',
    overflowY: 'auto',
    paddingInline: 1,
    paddingBlock: 1,
  }),
  /** With sections under it, the list takes only its rows' height, so a short list leaves no gap above them. */
  listShrinks: css.class(listBase, { flex: '0 1 auto' }),
  list: css.class(listBase, { flex: 1 }),
  searchBox: css.class({ position: 'sticky', top: 0, zIndex: 2, flex: 'none', marginBottom: 1, color: 'fg-subtle' }),
  searchIcon: css.class({ position: 'absolute', top: 0, bottom: 0, left: '10px', display: 'flex', alignItems: 'center', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '30px',
    paddingBlock: 0,
    paddingRight: 1.25,
    paddingLeft: 4,
    borderWidth: '1px',
    borderStyle: 'solid',
    // DSH's search: a bordered field on the sidebar, not a filled one.
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    appearance: 'none',
    _placeholder: { color: 'fg-subtle' },
    _focus: { borderColor: 'accent', backgroundColor: 'bg-raised' },
    '&::-webkit-search-cancel-button': { appearance: 'none' },
    phone: { height: '44px' },
  }),
  empty: css.class({ marginBlock: 1, marginInline: 1.25, color: 'fg-subtle', fontSize: 'sm' }),
  groups: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0, listStyle: 'none' }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0 }),
  groupHeader: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '24px',
    paddingInline: 1.25,
    paddingBlock: 0.25,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    // A phone's section heads read as headings over 16 px titles (visual council round 2).
    phone: { minHeight: '44px', color: 'fg', fontSize: 'lg', fontWeight: 'semibold' },
  }),
  groupChevron: css.class({ flex: 'none', transitionProperty: 'transform', transitionDuration: 'fast', transitionTimingFunction: 'out' }),
  groupChevronOpen: css.class({ transform: 'rotate(90deg)' }),
  groupLabel: css.class({ flex: 1, minWidth: 0 }),
  // A section's count in a pill, as DSH draws it.
  /** A phone's summary cards: none on a wide page, whose sections sit in a sidebar already in view. */
  summary: css.class({
    display: 'none',
    phone: {
      display: 'grid',
      gridAutoFlow: 'column',
      gridAutoColumns: 'minmax(0, 1fr)',
      gap: 1,
      marginBottom: 1,
      // A card already counts its section: the section's heading does not count it again (visual council round 9).
      '& ~ * :is(#section-needs-you, #section-active, #section-done) > [data-part="section-count"]': { display: 'none' },
    },
  }),
  summaryCard: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.25,
    minHeight: '64px',
    paddingInline: 1.5,
    paddingBlock: 1,
    border: 0,
    borderRadius: 'lg',
    backgroundColor: 'bg-muted',
    color: 'fg',
    textAlign: 'left',
    cursor: 'pointer',
    touchAction: 'manipulation',
    _active: { backgroundColor: 'bg-hover' },
    // What waits on the person reads first: its count in the accent while there is one.
    '&[data-summary="needs-you"]': { color: 'accent-ink' },
  }),
  summaryCount: css.class({ fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'none', fontVariantNumeric: 'tabular-nums' }),
  summaryLabel: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  groupCount: css.class({
    flex: 'none',
    minWidth: '18px',
    paddingInline: 0.75,
    borderRadius: 'full',
    backgroundColor: 'bg-hover',
    color: 'fg-muted',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
    // A phone's Needs you count is filled in the accent, the colour of every "look here" mark on the row.
    phone: { '#section-needs-you > &': { backgroundColor: 'accent', color: 'bg', fontWeight: 'semibold' } },
  }),
  threads: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    borderRadius: 'md',
    _hover: { '&:not([data-active="true"]):not([data-open="true"])': { backgroundColor: 'bg-hover' } },
    '&:not([data-active="true"]):not([data-open="true"]):focus-within': { backgroundColor: 'bg-hover' },
    // The open thread is filled, not outlined (Linear, Zed): an outlined row read as one more card in the sidebar.
    '&[data-active="true"]': { backgroundColor: 'bg-active' },
    // A phone's swipe toward the start (`rowSwipe`, the shell's `row-press.ts`): the list keeps the vertical scroll, the
    // row follows the finger, and the uncovered end names the action, filled once a lift would run it.
    phone: {
      '&[data-swipe-row]': { touchAction: 'pan-y' },
      '&[data-swiping]': { overflow: 'hidden' },
      '&[data-swiping] > *': { transform: 'translateX(var(--swipe-x))' },
      '&[data-swiping]::after': {
        content: 'attr(data-swipe-label)',
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: 0,
        width: 'var(--swipe-w)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        paddingRight: 1,
        overflow: 'hidden',
        whiteSpace: 'nowrap',
        backgroundColor: 'success-subtle',
        color: 'fg-muted',
        fontWeight: 'semibold',
      },
      '&[data-swiping][data-swipe-armed]::after': { backgroundColor: 'accent', color: 'accent-fg' },
    },
  }),
  rowMain: css.class({ display: 'flex', alignItems: 'center', minWidth: 0 }),
  /** The row hover card: hidden on a touch or phone surface, and it fades in as the context column's peek does. */
  rowCard: css.class({
    width: 'max-content',
    minWidth: '200px',
    maxWidth: '300px',
    animation: 'enter 120ms ease-out both',
    touch: { display: 'none' },
    phone: { display: 'none' },
  }),
  // DSH's compact density: two lines in 40 px.
  select: css.class(selectBase, { paddingBlock: 0.25, paddingRight: 0.5 }),
  hitSelect: css.class(selectBase, {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 'px',
    overflow: 'hidden',
    $raw: { paddingBlock: '7px', paddingRight: '44px' },
  }),
  title: css.class({ flex: 1, minWidth: 0 }),
  // A done thread's title steps back, as DSH's does; its check says why.
  titleDone: css.class({ color: 'fg-muted' }),
  // A working thread's title steps forward, as DSH's does: the eye finds what moves without reading the glyphs.
  titleWorking: css.class({ fontWeight: 'semibold' }),
  snippet: css.class({ display: 'block', width: '100%', color: 'fg-subtle', fontSize: 'xs', ...onActiveRow }),
  age: css.class(ageBase),
  creator: css.class({ flex: 'none', maxWidth: '7rem', color: 'fg-subtle', fontSize: 'xs', ...onActiveRow }),
  /** Beside the title of a thread another installation shared: a word, not a colour, so the row reads without colour. */
  remote: css.class({
    flex: 'none',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-subtle',
    fontSize: 'xs',
    lineHeight: 'tight',
  }),
  glyph: ThreadGlyph.style,
  /** The row's two lines: what the thread is, then where and what it does. */
  // A phone reads the rows at arm's length: 14 px titles over 13 px meta, a 56 px row (visual council round 1).
  lines: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, lineHeight: 'snug', phone: { gap: 0.25, fontSize: 'field' } }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  meta: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    phone: { fontSize: 'sm' },
    ...onActiveRow,
  }),
  metaText: css.class({ flex: 1, minWidth: 0 }),
  metaIndent: css.class({ flex: 'none', width: '14px', phone: { width: '18px' } }),
  metaCount: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums' }),
  avatar: css.class({
    flex: 'none',
    display: 'grid',
    placeItems: 'center',
    width: '18px',
    height: '16px',
    borderRadius: 'sm',
    fontSize: '2xs',
    fontWeight: 'semibold',
  }),
  avatarAccent: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  // A project's colour dot (views-and-projects VP12), the tone its bubble wears in the rail.
  projectDot: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'full' }),
  avatarSuccess: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  avatarWarning: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  /** A thread whose last turn failed: tinted, with Dismiss among its actions. */
  rowFailed: css.class({ backgroundColor: 'danger-subtle' }),
  // A row whose machine did not answer: its last-known state, quieter, and the chip says offline in words.
  rowOffline: css.class({ color: 'fg-muted', '& [data-part="row-title"]': { color: 'fg-muted' } }),
  hostOffline: css.class({ flex: 'none', color: 'fg-muted' }),
  // The machine header's count: DSH's 4 px badge, not the sections' full pill (owner: 4–6 px radii).
  hostCount: css.class({
    flex: 'none',
    minWidth: '18px',
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-hover',
    color: 'fg-muted',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
  }),
  hostDot: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'full' }),
  hostDotUp: css.class({ backgroundColor: 'success' }),
  hostDotDown: css.class({ backgroundColor: 'fg-subtle' }),
  // A subagent's row under its parent: one step in, with a rule the eye follows back up.
  nested: css.class({ marginLeft: 2.5, borderLeftWidth: '1px', borderLeftStyle: 'solid', borderLeftColor: 'border', borderRadius: 0 }),
  // A subagent's own subagent: a step further in, so its rule stands apart from its parent's.
  nestedDeeper: css.class({ marginLeft: 5 }),
  metaHost: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '45%' }),
  metaModel: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '50%' }),
  // The word must survive a narrow dock: the machine's name gives way first.
  metaHostOffline: css.class({ maxWidth: '80%' }),
  chevronUp: css.class({ transform: 'rotate(180deg)' }),
  // `row-subagents`' pager, under the last subagent an opened row draws.
  childrenMore: css.class({
    marginLeft: 1,
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  // A group the sections do not hold (orphaned subagents, empty drafts): its title, its count and Archive all.
  extraGroup: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingInline: 1.25, marginTop: 1, color: 'fg-subtle', fontSize: 'xs' }),
  extraTitle: css.class({ flex: 1, minWidth: 0 }),
  pickerBox: css.class({ position: 'relative', flex: 1 }),
  picker: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    height: '32px',
    paddingInline: 1.25,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { height: '44px' },
  }),
  // DSH's project list is as wide as its button, and scrolls under its search past the room below it.
  projectPopup: css.class({ width: 'var(--anchor-width)', minWidth: '200px', maxHeight: 'min(420px, var(--available-height))' }),
  pickerSearchBox: css.class({ position: 'relative', flex: 'none', marginBottom: 0.5, color: 'fg-subtle' }),
  projectList: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  toolbar: css.class({ display: 'flex', gap: 1, marginBottom: 1, '& > *': { minWidth: 0 } }),
  filtersBox: css.class({ flex: 'none', maxWidth: '50%' }),
  filtersPopup: css.class({
    minWidth: '260px',
    // A phone has no room beside the list: its filters are a bottom sheet the whole width, as the folder picker's are, so
    // the menu never opens past the screen's edge (owner, 2026-12-16: it opened 20 px off the left at 390).
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      minWidth: 0,
      maxHeight: '80dvh',
      overflowY: 'auto',
      overscrollBehavior: 'contain',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      paddingBottom: 1.5,
    },
  }),
  menuHead: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: 1.25,
    paddingBlock: 0.5,
    fontWeight: 'semibold',
    fontSize: 'sm',
  }),
  menuHeading: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  menuCount: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  menuCheck: css.class({ display: 'grid', placeItems: 'center', flex: 'none', width: '16px' }),
  // The row menu floats in the top layer: the positioner is a bare popover, the popup is the card. Until the kit has
  // placed it (`--anchor-width` written) it sits at the viewport's corner, over the picker's own button: a click's
  // release would land on an item there and pick it, so it stays see-through and lets presses pass until then.
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 20,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menuPopup: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '220px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  menuEntry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  menuLabel: css.class({ flex: 1, minWidth: 0 }),
  /** The folder that tells two projects of the same name apart, muted after the name (VS Code's `index.ts · src/a`). */
  menuSuffix: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  menuKey: css.class({
    flex: 'none',
    minWidth: '20px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
    fontSize: 'xs',
    textAlign: 'center',
  }),
  menuSeparator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  rowIcon: css.class({
    display: 'grid',
    placeItems: 'center',
    minWidth: '28px',
    minHeight: '28px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
  }),
  quickDone: css.class({
    minWidth: '28px',
    minHeight: '28px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    // A phone row keeps one action, its ⋯ (Done is the menu's first row): a second icon cost the title its width, and
    // a thumb aiming at the ⋯ hit Done (round 2, research/mobile-nav-2026-12-15.md).
    phone: { display: 'none' },
  }),
  // A failed row's way out of Failed, always shown: the hover Done in words, since a red row asks for it.
  dismiss: css.class({
    flex: 'none',
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'danger-ink',
    font: 'inherit',
    fontSize: 'xs',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  sectionHeader: css.class({ marginTop: 1 }),
  hitTitleRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, width: '100%', minWidth: 0 }),
  // A project header: the toggle takes the row, its actions sit at the end (the toggle never holds a button).
  projectHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, '& > button:first-child': { flex: 1, minWidth: 0 } }),
  projectActions: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    opacity: 0,
    _groupHover: { opacity: 1 },
    _groupFocusWithin: { opacity: 1 },
    touch: { opacity: 1 },
    phone: { opacity: 1 },
  }),
  rowActions: css.class({
    flex: 'none',
    opacity: 0,
    _groupHover: { opacity: 1 },
    _groupFocusWithin: { opacity: 1 },
    touch: { opacity: 1 },
    // A phone opens a row's actions with a long press (the shell's `row-press.ts` sheet; visual council rounds 4–7: a ⋯
    // on every row is noise). The button stays, unseen, at the row's bottom right: a screen reader and a keyboard keep it.
    phone: {
      position: 'absolute',
      right: '16px',
      bottom: 0,
      width: '1px',
      minWidth: 0,
      height: '1px',
      minHeight: 0,
      padding: 0,
      overflow: 'hidden',
      opacity: 0,
      pointerEvents: 'none',
      // The touch rule (opacity) and the phone's 44 px target floor match too: the mark itself is what goes.
      '& > span': { visibility: 'hidden' },
      _focusVisible: {
        position: 'static',
        width: 'auto',
        minWidth: '28px',
        height: 'auto',
        minHeight: '28px',
        overflow: 'visible',
        opacity: 1,
        '& > span': { visibility: 'visible' },
      },
    },
  }),
  /** The row while it is renamed: the same box, glyph and padding as the row, so nothing moves (Finder, VS Code). */
  renaming: css.class(selectBase, { boxSizing: 'border-box', paddingBlock: 0.25, paddingRight: 0.5, cursor: 'text' }),
  renameSlot: css.class({ position: 'relative', flex: 1, minWidth: 0 }),
  renameGhost: css.class({ display: 'block', visibility: 'hidden', overflow: 'hidden', whiteSpace: 'nowrap' }),
  /** Only the title becomes a field: its text stays where the title was, inside a thin accent outline. */
  rename: css.class({
    position: 'absolute',
    top: '-4px',
    bottom: '-4px',
    left: '-4px',
    right: 0,
    boxSizing: 'border-box',
    width: 'calc(100% + 4px)',
    // 3 px: the 4 px the field reaches left of the title, less its outline, keeps the text where the title was.
    $raw: { paddingInline: '3px' },
    border: 0,
    borderRadius: 'sm',
    outlineWidth: '1px',
    outlineStyle: 'solid',
    outlineColor: 'accent',
    outlineOffset: 0,
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
  }),
  sentinel: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '24px', color: 'fg-subtle', fontSize: 'xs' }),
  /**
   * In the list's flow, under the rows: the list is positioned, so the toast stays inside it and above the sidebar's
   * footer, where plugins keep their status items. Fixed to the window corner, it covered that footer's controls at
   * 1280, and the list's `paddingInline` left it half over the sidebar's edge at 390.
   */
  toast: css.class({
    position: 'absolute',
    right: '4px',
    bottom: '4px',
    zIndex: 40,
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    maxWidth: 'calc(100% - 8px)',
    paddingBlock: 1.5,
    paddingInline: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    fontSize: 'sm',
    animation: 'rise 160ms var(--notre-ease-out) both',
    phone: { left: '4px', right: '4px', bottom: '4px', maxWidth: 'none' },
  }),
  toastMessage: css.class({ flex: 1, minWidth: 0 }),
  /** The batch bar sits above the rows, in the flow: a mode, not an overlay, so the rows keep their place. */
  selectionBar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    marginBottom: 1,
    paddingInline: 1.25,
    minHeight: '32px',
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    color: 'fg-subtle',
    fontSize: 'sm',
    phone: { minHeight: '44px' },
  }),
  selectionCount: css.class({ flex: 1, minWidth: 0 }),
  /** The label a thumb hits to pick a row: the checkbox inside stays a checkbox, the target around it is 44 px. */
  pickTarget: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    minHeight: '32px',
    cursor: 'pointer',
    phone: { width: '44px', minHeight: '44px' },
  }),
  pick: css.class({
    flex: 'none',
    width: '18px',
    height: '18px',
    margin: 0,
    cursor: 'pointer',
    phone: { width: '22px', height: '22px' },
  }),
  batchNotice: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    marginBottom: 1,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
  }),
  batchMessage: css.class({ flex: 1, minWidth: 0 }),
}

/**
 * The row's `⋯` control. A menu that closes hands focus back to it (`returnFocus`), so a keyboard user who closed the
 * menu with Escape keeps their place in the list instead of starting again at the top of the page.
 */
const rowActionsRef = (threadId: string) => Html.ref(`thread-row-actions-${threadId}`, 'button')

/** Puts the caret back on the row's own control; a row that left the list answers `found: false` and nothing moves. */
const returnFocus = (threadId: string) => HtmlCommand.Focus.make({ ref: rowActionsRef(threadId) }).pipe(Command.asNoop)

/** The row's own button: the list's one Tab stop, which J/K and the arrows move from row to row. */
const sectionHeaderRef = (section: string) => Html.ref(`thread-section-${section}`, 'button')
const rowSelectRef = (threadId: string) => Html.ref(`thread-row-select-${threadId}`, 'button')

/**
 * Linear's list keys over the rows in the order the list draws them: J and ArrowDown the next row, K and ArrowUp the
 * previous one, Home and End the ends. Past either end the cursor stays put.
 */
const cursorTarget = (order: ReadonlyArray<string>, threadId: string, key: string): string | undefined => {
  const at = order.indexOf(threadId)
  const lower = key.toLowerCase()
  if (key === 'ArrowDown' || lower === 'j') return order[at + 1]
  if (key === 'ArrowUp' || lower === 'k') return at <= 0 ? undefined : order[at - 1]
  if (key === 'Home') return order[0]
  if (key === 'End') return order.at(-1)
  return undefined
}

/** `group` is the marker the row's hover and focus conditions (`_groupHover`, `_groupFocusWithin`) look for. */
const rowClass = classes('group')

/** A thread another installation hosts carries its owner key in its id, as an owner-keyed `notre://…` resource. */
const isRemoteThread = (threadId: string): boolean => threadId.startsWith('notre://')

/** One row-menu entry: what it does, its words, its icon and the key that does it on a focused row. */
interface RowMenuEntry {
  readonly value: string
  readonly label: string
  readonly icon: keyof typeof iconMasks
  readonly key?: string
}

type RowMenuParts = MenuParts
type ProjectPickerParts = Component.Headless.Parts<typeof Combobox>

/**
 * DSH's row menu for one thread: Pin, Done and Snooze › with their keys (P, E, H), Rename, Show in thread panel, Copy
 * thread link, then More › (Mark unread U, Fork, Archive or Restore, Purge on an archived row). An archived row has no
 * marks: its way back is Restore.
 */
const rowMenuPlan = (thread: Thread, facts: Facts | undefined) => {
  const archived = thread.archivedAt !== null
  const marks: ReadonlyArray<RowMenuEntry> = archived
    ? []
    : [
        facts?.pinned === true
          ? { value: 'unpin', label: 'Unpin thread', icon: 'pin', key: 'P' }
          : { value: 'pin', label: 'Pin thread', icon: 'pin', key: 'P' },
        facts?.done === true
          ? { value: 'undone', label: 'Not done', icon: 'circleCheck', key: 'E' }
          : { value: 'done', label: 'Done', icon: 'circleCheck', key: 'E' },
      ]
  const snoozed = (facts?.snoozedUntil ?? null) !== null
  return {
    main: [
      // An archived row's way back comes first: it has no marks to offer.
      // Purge is permanent, so it is offered only on an archived row, and it asks first: one row, never a batch.
      ...(archived
        ? [
            { value: 'restore', label: 'Restore', icon: 'archive' } satisfies RowMenuEntry,
            { value: 'purge', label: 'Purge…', icon: 'close' } satisfies RowMenuEntry,
          ]
        : []),
      ...marks,
      { value: 'rename', label: 'Rename', icon: 'pencil' },
      { value: 'side', label: 'Show in thread panel', icon: 'sidebar' },
      { value: 'copy-link', label: 'Copy thread link', icon: 'link' },
    ] satisfies ReadonlyArray<RowMenuEntry>,
    snooze: archived ? null : ({ value: 'snooze', label: 'Snooze', icon: 'clock', key: 'H' } satisfies RowMenuEntry),
    snoozeEntries: [
      ...(snoozed ? [{ value: 'wake', label: 'Wake now', icon: 'bell' } satisfies RowMenuEntry] : []),
      { value: 'snooze-hour', label: 'For an hour', icon: 'clock' },
      { value: 'snooze-tomorrow', label: 'Until tomorrow 9:00', icon: 'clock' },
    ] satisfies ReadonlyArray<RowMenuEntry>,
    more: { value: 'more', label: 'More', icon: 'dots' } satisfies RowMenuEntry,
    moreEntries: [
      ...(archived ? [] : [{ value: 'unread', label: 'Mark unread', icon: 'mail', key: 'U' } satisfies RowMenuEntry]),
      { value: 'fork', label: 'Fork', icon: 'branch' },
      ...(archived ? [] : [{ value: 'archive', label: 'Archive', icon: 'archive' } satisfies RowMenuEntry]),
    ] satisfies ReadonlyArray<RowMenuEntry>,
  }
}

const rowMarks: ReadonlyArray<string> = ['pin', 'unpin', 'done', 'undone', 'snooze-hour', 'snooze-tomorrow', 'wake', 'unread']
const isRowMark = (value: string): value is RowMark => rowMarks.includes(value)

/** What a row-menu entry (or its key) sends: the same message each of these always sent. */
const rowAction = (thread: Thread, value: string): ThreadListMessage | undefined => {
  if (isRowMark(value)) return ThreadListMessage.MarkThread({ threadId: thread.id, mark: value })
  switch (value) {
    case 'rename':
      return ThreadListMessage.BeganRename({ threadId: thread.id, title: thread.title })
    case 'side':
      return ThreadListMessage.Selected({ threadId: thread.id, title: thread.title, newTab: true })
    case 'copy-link':
      return ThreadListMessage.CopyLink({ threadId: thread.id })
    case 'fork':
      return ThreadListMessage.ForkThread({ threadId: thread.id })
    case 'archive':
      return ThreadListMessage.ArchiveThread({ threadId: thread.id })
    case 'restore':
      return ThreadListMessage.RestoreThread({ threadId: thread.id })
    case 'purge':
      return ThreadListMessage.BeganPurge({ threadId: thread.id, title: thread.title })
    default:
      return undefined
  }
}

/** The keys a focused row answers (DSH's): P pins, E marks done, H snoozes an hour, U marks unread. */
const rowKey = (thread: Thread, facts: Facts | undefined, key: string): ThreadListMessage | undefined => {
  if (thread.archivedAt !== null) return undefined
  const value = { p: facts?.pinned === true ? 'unpin' : 'pin', e: facts?.done === true ? 'undone' : 'done', h: 'snooze-hour', u: 'unread' }[key.toLowerCase()]
  return value === undefined ? undefined : rowAction(thread, value)
}

/** The list's sections (`thread-sections.ts`); Done and Archived start folded. */
type Section = ThreadSection
const foldedSections: ReadonlyArray<Section> = ['done', 'archived']
const sectionTitles = {
  'needs-you': 'Needs you',
  pinned: 'Pinned',
  active: 'Active',
  failed: 'Failed',
  idle: 'Idle',
  done: 'Done',
  archived: 'Archived',
} satisfies Record<Section, string>

/** Each row state's mark and the words a screen reader says for it. */
const glyphs = ThreadGlyph.marks

/** A project's avatar colour, the same for a project on every row: a hash of its label over three quiet tones. */
const avatarTone = (label: string) => [styles.avatarAccent, styles.avatarSuccess, styles.avatarWarning][ThreadRow.toneOf(label)] ?? styles.avatarAccent

const ThreadListDef = Html.component({
  name: 'ThreadList',
  props: Schema.Struct({}),
  model: Schema.Struct({
    compact: Schema.Boolean,
    /** False for an invitation's guest, read once: no New thread, project `+` or Add project it would be refused. */
    startsThreads: Schema.Boolean,
    threads: Schema.Array(Thread),
    /** The ids of the first page as it was last read: what a background refresh replaces, so its rows are never kept. */
    firstPage: Schema.optionalKey(Schema.Array(Schema.String)),
    next: Schema.NullOr(Schema.String),
    /** The ids the last page read added: the end loads the next page by itself only while one of them is drawn. */
    lastPage: Schema.Array(Schema.String),
    /** Bumped when the feed adds or removes a row: the counts are read again, never because a next page landed. */
    listVersion: Schema.Number,
    /**
     * The rows on the page nothing was ever sent in (`threads.list`): DSH's Empty drafts group. The page carries it so
     * the row is drawn in its final group on its first draw instead of moving once `threads.facts` says it is empty.
     */
    empty: Schema.Array(Schema.String),
    query: Schema.String,
    sort: ThreadSort,
    filter: ThreadFilter,
    group: ThreadGroup,
    project: Schema.String,
    /**
     * The page's project scope (`ScopedProject`): `null` while it is off and the picker chooses `project`; else the scoped
     * project, `''` for All, which `project` follows and the picker hides for.
     */
    scoped: Schema.NullOr(Schema.String),
    /**
     * The layout's bubble projects (the page's `data-layout-projects`, VP12, VP18): `null` when it names none. On All the
     * list reads only their threads, groups only them, and its own picker offers only them.
     */
    layoutProjects: Schema.NullOr(Schema.Array(Schema.String)),
    projectMenu: Schema.Boolean,
    projectQuery: Schema.String,
    /** Every project a page of every project showed: what the picker offers once one project narrows the list. */
    projects: Schema.Array(Schema.String),
    /** The folders threads run in (`projects.list`): grouped by project, one with no thread yet still has its header. */
    known: Schema.Array(Schema.String),
    /** Bumped when a project is added or removed: `projects.list` is read again. */
    knownVersion: Schema.Number,
    /** Every thread's counts per preset and section; `null` until `threads.counts` answered. */
    counts: Schema.NullOr(Counts),
    /** The version the `threads.counts` read in flight serves; `null` when none runs. */
    countsReading: Schema.NullOr(Schema.String),
    /** Each paired server's link by name, while a row of one is on the page; `{}` otherwise. */
    hosts: Schema.Record(Schema.String, HostLink),
    /** Whether this device has a hovering fine pointer: a phone or touch-only screen gets no row card. */
    canHover: Schema.Boolean,
    /** The row the pointer or keyboard focus rests on, and the row whose hover card is open. */
    hover: HoverIntent,
    /** Each row's usage, read once its card opened; absent while reading, `null` unknown. */
    rowUsage: Schema.Record(Schema.String, Schema.NullOr(RowUsage)),
    filtersOpen: Schema.Boolean,
    /** The rows whose subagents are drawn under them. */
    expandedParents: Schema.Array(Schema.String),
    /** Each opened row's subagent page; dropped when the row folds, so it holds the opened rows only. */
    childPages: Schema.Record(Schema.String, ChildPage),
    /** The active subagents and their ancestors read for the Active section (`threads.counts`' `activeSubagents`). */
    activeThreads: Schema.Array(Thread),
    /** The opened rows that draw their finished subagents too; folding the row hides them again. */
    finishedShown: Schema.Array(Schema.String),
    subagentsShown: Schema.Number,
    subagentsMore: Schema.Number,
    /** The rows' facts by thread id; a row without any is drawn from its thread alone. */
    facts: Schema.Record(Schema.String, Facts),
    /** Marks waiting for `threads.mark`: their optimistic patch stays over a facts read until the server answers. */
    pendingMarks: Schema.Record(Schema.String, PendingMark),
    /** Bumped when a turn moves: the facts are read again. */
    factsVersion: Schema.Number,
    /** The facts version each row's facts were last read at: a row is asked about once per version. */
    factsAt: Schema.Record(Schema.String, Schema.Number),
    /** The rows and version the `threads.facts` read in flight serves; `null` when none runs. */
    factsReading: Schema.NullOr(FactsRead),
    /**
     * `threads.facts` answered once (or failed): until then a row's state is unknown, and the state sections wait rather
     * than draw a run waiting on the person under Idle.
     */
    factsRead: Schema.Boolean,
    hits: Schema.Array(ThreadSearchHit),
    searching: Schema.Boolean,
    loadingMore: Schema.Boolean,
    /** The next page has loaded for longer than `slowLoadMillis`: the end marker says "Loading…". */
    slowMore: Schema.Boolean,
    now: Schema.Number,
    error: Schema.String,
    /** The page registry's version: a plugin's row badge registers after the first frame, and the rows redraw with it. */
    registry: Schema.Number,
    /**
     * The rows a run is working on right now, from `agent.events`: a live fact, so a thread whose turn began before this
     * page loaded wears no chip until its next event reaches the list.
     */
    activity: Schema.Array(ThreadActivity),
    opened: Schema.String,
    menu: Schema.String,
    /** Where a right click opened the row menu (client px), for the thread it names; `null`, or another thread, under the row's `⋯`. */
    menuPoint: Schema.NullOr(Schema.Struct({ threadId: Schema.String, x: Schema.Number, y: Schema.Number })),
    /** The row menu's open submenu, `''` when none. */
    submenu: Schema.Literals(['', 'snooze', 'more']),
    renaming: Schema.NullOr(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
    toast: Schema.NullOr(Schema.Struct({ id: Schema.Int, message: Schema.String, unarchive: Schema.optionalKey(Schema.String) })),
    toastSeq: Schema.Int,
    collapsed: Schema.Array(Schema.String),
    activeThreadId: Schema.String,
    openThreadIds: Schema.Array(Schema.String),
    /** The row the keyboard last moved to or picked (`''` none): it holds the list's one Tab stop while it is drawn. */
    cursor: Schema.String,
    /** Selection mode: the toggle is on, and the rows a batch would touch, in the order they were picked. */
    selecting: Schema.Boolean,
    selected: Schema.Array(Schema.String),
    /**
     * The notice a finished batch leaves: what changed, and the rows an Undo would restore with their titles, so a
     * failed restore still names the row it could not bring back. It stays until the person dismisses it or undoes it.
     */
    batch: Schema.NullOr(
      Schema.Struct({
        message: Schema.String,
        undo: Schema.Array(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
      }),
    ),
  }),
  message: ThreadListMessage,
  events: IslandEvents,
})

/**
 * The project and grouping the list draws under the page's project scope (`scope`: `null` off, `''` All, else a path):
 * off, the list's own URL state; on a project, that project; on All, every project grouped by project (VP12).
 */
const scoped = (url: Pick<ListUrlState, 'project' | 'group'>, scope: string | null) => ({
  scoped: scope,
  project: scope ?? url.project,
  group: scope === '' ? ('project' as const) : url.group,
})

/** A layout's bubble projects as one comparable value (`null`: it names none). */
const layoutKey = (projects: ReadonlyArray<string> | null) => (projects === null ? '\u0000' : projects.join('\n'))

/** The toast a command raises, with the next id so an old timer never dismisses a newer toast. */
const startToast = (toastSeq: number, toast: { readonly message: string; readonly unarchive?: string }) => {
  const id = toastSeq + 1
  return { toast: { id, ...toast }, toastSeq: id }
}

/**
 * `compact` is the phone's landing (the shell's `shell.phone-landing` region): the threads to resume above the composer,
 * with the search and the rows but without the dock's sort and filter.
 */
const makeThreadList = (compact: boolean) =>
  ThreadListDef.make({
    init: $ => {
      const opening = { ...scoped(ListUrl.read(), scopedProject.current() ?? null), view: pageScope.layoutProjects() ?? null }
      return $.set({
        compact,
        startsThreads: !viewer.guest(),
        threads: [],
        firstPage: [],
        next: null,
        lastPage: [],
        listVersion: 0,
        empty: [],
        query: ListUrl.read().q,
        sort: ListUrl.read().sort,
        filter: ListUrl.read().filter,
        group: opening.group,
        project: opening.project,
        scoped: opening.scoped,
        layoutProjects: opening.view,
        projectMenu: false,
        projectQuery: '',
        projects: opening.project === '' ? [] : [opening.project],
        known: [],
        knownVersion: 0,
        counts: null,
        countsReading: null,
        hosts: {},
        canHover: false,
        hover: hoverIntent.idle,
        rowUsage: {},
        filtersOpen: false,
        expandedParents: readListFolds().expandedParents,
        childPages: {},
        activeThreads: [],
        finishedShown: [],
        subagentsShown: defaultSubagentsShown,
        subagentsMore: defaultSubagentsMore,
        facts: {},
        pendingMarks: {},
        factsVersion: 0,
        factsAt: {},
        factsReading: null,
        factsRead: false,
        hits: [],
        searching: ListUrl.read().q !== '',
        loadingMore: false,
        slowMore: false,
        now: 0,
        error: '',
        registry: pageSlots.version(),
        activity: [],
        opened: '',
        menu: '',
        menuPoint: null,
        submenu: '',
        renaming: null,
        toast: null,
        toastSeq: 0,
        collapsed: readListFolds().collapsed,
        activeThreadId: shellChannel.current().activeThreadId,
        openThreadIds: shellChannel.current().openThreadIds,
        cursor: '',
        selecting: false,
        selected: [],
        batch: null,
      }).run(
        LoadThreadsPage.make(pageRequest(ListUrl.read().filter, opening.project, opening.view)),
        ReadClock.make(),
        ...(ListUrl.read().q.trim() === '' ? [] : [SearchThreads.make({ query: ListUrl.read().q })]),
      )
    },
    subscriptions: $ => [
      Subscription.make('url', ListUrl.changes.pipe(Stream.map(() => ThreadListMessage.UrlState(ListUrl.read())))),
      // The page's project scope (VP7): while it is on, the bubbles choose the project instead of the picker.
      Subscription.make('scoped-project', scopedProject.changes.pipe(Stream.map(project => ThreadListMessage.ScopedProject({ project: project ?? null })))),
      // The layout's bubble projects (VP12, VP18): All reads only theirs, whether the bubbles or the picker chose All.
      Subscription.make(
        'layout-projects',
        pageScope.layoutProjectsChanges.pipe(Stream.map(projects => ThreadListMessage.LayoutProjects({ projects: projects ?? null }))),
      ),
      Subscription.make('known-projects', $.model.knownVersion, readKnownProjects),
      Subscription.make('subagent-window', subagentWindow),
      // An opened row reads its first subagent page once it is drawn: also a row the last visit left opened, unless it
      // sits under a folded section or group.
      ...$.model.expandedParents
        .filter(parent => $.model.childPages[parent] === undefined && drawnRows($.model).has(parent))
        .map(parent => Subscription.make(`children:${parent}`, parent, () => Stream.fromEffect(readChildPage({ parent, limit: $.model.subagentsShown })))),
      ...(missingActive($.model) === '' ? [] : [Subscription.make('active-subagents', missingActive($.model), readActiveSubagents)]),
      // A change while a read runs waits for its answer, then reads once: the server can take seconds to count, and a
      // restart on every turn step cancelled each read before it answered (owner 2026-12-19: 56 of 56 cancelled on :7340).
      Subscription.make(
        'counts',
        [$.model.project, openThreads($.model).join(','), $.model.countsReading ?? `${$.model.factsVersion}:${$.model.listVersion}`] as const,
        readCounts,
      ),
      // Sorted ids: a message moves a thread to the top of the list, and the facts of the same rows are the same facts.
      // A change while a read runs waits for its answer, then reads what is still wanted: a restart on every turn step
      // cancelled 12 of 14 reads on :7340 (owner 2026-12-19), each asking for more rows than the last.
      Subscription.make(
        'facts',
        $.model.factsReading === null
          ? ([wantedFacts($.model), $.model.factsVersion] as const)
          : ([$.model.factsReading.wanted, $.model.factsReading.version] as const),
        readFacts,
      ),
      Subscription.make(
        'thread-pin-marks',
        threadPinMarks.changes.pipe(Stream.map(mark => ThreadListMessage.RemotePinned({ threadId: mark.threadId, pinned: mark.pinned }))),
      ),
      Subscription.make(
        'hosts',
        [[...new Set($.model.threads.map(thread => ThreadRow.hostOf(thread.id)).filter(host => host !== ''))].join(','), $.model.factsVersion] as const,
        readHosts,
      ),
      $.model.compact ? false : Subscription.make('hover-capable', hoverCapable),
      ...hoverIntent.subscriptions({
        key: 'row',
        state: $.model.hover,
        rested: thread => ThreadListMessage.RestedOnRow({ thread }),
        closed: () => ThreadListMessage.ClosedRowCard(),
      }),
      $.model.hover.open !== '' && ThreadRow.hostOf($.model.hover.open) === ''
        ? Subscription.make(
            'row-usage',
            [$.model.hover.open, `${$.model.factsVersion}:${runStateOf($.model.activity, $.model.hover.open)}`] as const,
            readRowUsage,
          )
        : false,
      // The server's own feed: a thread created anywhere (another client, a phone) is `Upserted` as it is made. The first
      // snapshot is the list this page already read; a later one is the feed restarting after a reconnect (a takeover's
      // new server), and what changed while the page was away is only in it. Upserts and removals apply to the rows in
      // place: a message in any thread updates its row without re-reading the page (`threads.list` stays quiet).
      Subscription.make(
        'threads',
        Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, { limit: 0 })))).pipe(
          Stream.drop(1),
          Stream.map(event => ThreadListMessage.Watched({ event })),
          Stream.catch(error => Stream.make(ThreadListMessage.Failed({ message: describeError(error) }))),
        ),
      ),
      // Every step of a turn moves its row's chip and place; the row's age arrives on `threads.watch`, never by a page read.
      Subscription.make(
        'turns',
        pageTurns.steps.pipe(
          Stream.map(step => ThreadListMessage.TurnProgress({ step })),
          Stream.catch(error => Stream.make(ThreadListMessage.Failed({ message: describeError(error) }))),
        ),
      ),
      // Plugin UI loads after the first frame: a row badge that registers late redraws the rows with it.
      Subscription.make('registry', registryVersions.pipe(Stream.map(version => ThreadListMessage.RegistryChanged({ version })))),
      Subscription.make(
        'clock',
        Stream.tick('30 seconds').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => ThreadListMessage.Ticked({ now })))),
      ),
      // The shell's facts: a redraw publishes them, so the row of the thread the shell shows is marked current and an open
      // thread never wears an unread badge, without a remount (`@notrecode/web-plugin/shell-channel`).
      Subscription.make('shell', shellChannel.changes.pipe(Stream.map(snapshot => ThreadListMessage.ReceivedShell({ snapshot })))),
      // `api.toast` for plugin UI (`@notrecode/web-plugin/toast`): the list owns the one visible toast and its timer.
      Subscription.make(
        'toasts',
        Stream.callback<ThreadListMessage>(queue =>
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => toasts.subscribe(input => Queue.offerUnsafe(queue, ThreadListMessage.Toasted({ message: input.message })))),
              unsubscribe => Effect.sync(unsubscribe),
            )
            return yield* Effect.never
          }),
        ),
      ),
    ],
    update: {
      ReceivedShell: ($, { snapshot }) => $.evolve({ activeThreadId: snapshot.activeThreadId, openThreadIds: snapshot.openThreadIds }),
      Selected: ($, { threadId, title, newTab, background, beside, focus, preview }) => {
        searchWriter.cancel()
        ListUrl.write({ q: '' })
        return $.evolve({ query: '', hits: [], searching: false, opened: threadId, menu: '', renaming: null, cursor: threadId }).emit(
          opened({ threadId, title, newTab, background, beside, focus, preview }),
        )
      },
      MovedCursor: ($, { threadId }) => $.evolve({ cursor: threadId }).run(...KeyboardList.focusRow(rowSelectRef(threadId))),
      RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
      PressedRow: ($, { threadId, title, x, y }) => $.emit(IslandEvents.PressedSource({ kind: 'thread', params: { threadId }, title, x, y })),
      StartedNew: $ => {
        searchWriter.cancel()
        ListUrl.write({ q: '' })
        return $.evolve({ query: '', hits: [], opened: '', menu: '', renaming: null }).emit(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
      },
      StartedIn: ($, { project }) =>
        $.evolve({ opened: '', menu: '', renaming: null }).emit(IslandEvents.RunCommand({ command: 'thread.new', input: { project } })),
      ReceivedKnownProjects: ($, { paths }) => $.evolve({ known: paths, projects: [...new Set([...$.model.projects, ...paths])].sort() }),
      // A folder just added shows under its own header: the list groups by project, as t3code's sidebar does.
      AddedProject: $ => {
        ListUrl.write({ group: 'project' }, 'push')
        return $.evolve({ group: 'project', knownVersion: $.model.knownVersion + 1 })
      },
      RemovedProject: ($, { project }) => $.run(RemoveProject.make({ project })),
      ProjectRemoved: ($, { project, error }) =>
        error === ''
          ? $.evolve({
              known: $.model.known.filter(path => path !== project),
              projects: $.model.projects.filter(path => path !== project),
              knownVersion: $.model.knownVersion + 1,
            })
          : $.evolve({ error }),
      ArchiveThread: ($, { threadId }) => $.evolve({ menu: '' }).run(ArchiveThread.make({ threadId })),
      Archived: ($, { threadId }) => {
        const title = $.model.threads.find(thread => thread.id === threadId)?.title ?? threadId
        const toasted = startToast($.model.toastSeq, { message: ThreadRow.archiveToast(title), unarchive: threadId })
        return $.evolve({
          ...toasted,
          threads: $.model.threads.filter(thread => thread.id !== threadId),
          hits: $.model.hits.filter(hit => hit.thread.id !== threadId),
          // The row left the list, and with it the chip and the place its run gave it.
          activity: withRunState($.model.activity, threadId, null),
        }).run(ExpireToast.make({ id: toasted.toast.id }))
      },
      UndoArchive: ($, { threadId }) => $.evolve({ toast: null }).run(UnarchiveThread.make({ threadId })),
      RestoreThread: ($, { threadId }) => $.evolve({ menu: '' }).run(UnarchiveThread.make({ threadId })),
      // The restored thread comes back through `threads.watch`; reading the page again keeps the age and order honest.
      // Only this thread's own Undo goes with it, since it no longer has anything to undo: a toast about another
      // thread, or a plugin's `api.toast`, is not this restore's to dismiss and keeps its five seconds.
      Unarchived: ($, { threadId }) =>
        $.evolve({ toast: $.model.toast?.unarchive === threadId ? null : $.model.toast }).run(
          LoadThreadsPage.make(pageRequest($.model.filter, $.model.project, $.model.layoutProjects)),
        ),
      // The archived row's own Purge: it opens a question about that row, and closes the menu that asked it.
      BeganPurge: ($, { threadId, title }) => $.evolve({ menu: '', renaming: null }).run(AskPurge.make({ threadId, title })),
      CancelledPurge: ($, { threadId }) => $.evolve({}).run(returnFocus(threadId)),
      // One question, one run: the confirmation goes with the answer, so a second click has nothing left to press.
      ConfirmedPurge: ($, { threadId }) => $.evolve({}).run(PurgeThread.make({ threadId })),
      Purged: ($, { threadId, purged, reason }) => {
        const title = titleOf($.model.threads, threadId)
        const toasted = startToast($.model.toastSeq, { message: purged ? purgeToastText(title) : purgeSkipText(title, reason) })
        const next = $.evolve({
          ...toasted,
          // Only the server's own `purged` list takes a row off the page: a skipped thread is still there, and the list
          // reads the page again to show it where it now belongs.
          threads: purged ? $.model.threads.filter(thread => thread.id !== threadId) : $.model.threads,
          hits: purged ? $.model.hits.filter(hit => hit.thread.id !== threadId) : $.model.hits,
          activity: purged ? withRunState($.model.activity, threadId, null) : $.model.activity,
        })
        return next.run(ExpireToast.make({ id: toasted.toast.id }), LoadThreadsPage.make(pageRequest($.model.filter, $.model.project, $.model.layoutProjects)))
      },
      ToggledSelecting: $ => $.evolve({ selecting: !$.model.selecting, selected: [] }),
      ToggledSelection: ($, { threadId }) => {
        // Only a row the list draws now, and only one that can be archived: a fold, a filter or a search takes a row
        // out of reach as surely as it takes it off the screen.
        if (!selectableThreads($.model).some(thread => thread.id === threadId)) return $.evolve({})
        if ($.model.selected.includes(threadId)) return $.evolve({ selected: $.model.selected.filter(id => id !== threadId) })
        if ($.model.selected.length >= maxSelected) return $.evolve({})
        return $.evolve({ selected: [...$.model.selected, threadId] })
      },
      // Frozen at the human's submit: a page that arrives mid-batch cannot widen what the batch touches.
      ArchiveSelected: $ => {
        const threadIds = [...new Set($.model.selected)].slice(0, maxSelected)
        return threadIds.length === 0 ? $.evolve({}) : $.evolve({ selected: threadIds }).run(ArchiveSelected.make({ threadIds }))
      },
      ArchivedSelected: ($, { archived, refusedThreadId, refusedReason }) => {
        const done = new Set(archived)
        const remaining = $.model.selected.filter(threadId => !done.has(threadId))
        const batch = {
          message: batchNoticeText({
            done: archived.length,
            total: $.model.selected.length,
            verb: 'archived',
            refusal: refusedThreadId === null ? null : { title: titleOf($.model.threads, refusedThreadId), reason: refusedReason },
          }),
          undo: archived.map(threadId => ({ threadId, title: titleOf($.model.threads, threadId) })),
        }
        const next = $.evolve({
          // A row leaves only on its own confirmation: the refused one is still there, and still picked.
          threads: $.model.threads.filter(thread => !done.has(thread.id)),
          hits: $.model.hits.filter(hit => !done.has(hit.thread.id)),
          activity: $.model.activity.filter(entry => !done.has(entry.threadId)),
          selected: remaining,
          selecting: remaining.length > 0,
          batch,
        })
        return next.run(LoadThreadsPage.make(pageRequest($.model.filter, $.model.project, $.model.layoutProjects)))
      },
      UndoSelected: $ =>
        $.model.batch === null || $.model.batch.undo.length === 0
          ? $.evolve({})
          : $.evolve({}).run(UndoSelected.make({ threadIds: $.model.batch.undo.map(entry => entry.threadId) })),
      UndoneSelected: ($, { restored, refusedThreadId, refusedReason }) => {
        const batch = $.model.batch
        if (batch === null) return $.evolve({})
        const done = new Set(restored)
        const remaining = batch.undo.filter(entry => !done.has(entry.threadId))
        const message = batchNoticeText({
          done: restored.length,
          total: batch.undo.length,
          verb: 'restored',
          refusal:
            refusedThreadId === null
              ? null
              : { title: batch.undo.find(entry => entry.threadId === refusedThreadId)?.title ?? refusedThreadId, reason: refusedReason },
        })
        // Nothing left to restore: the notice has said what it came to say and goes. A refusal keeps its ids, so the
        // person can press Undo again instead of hunting the row down in the Archived view.
        return $.evolve({ batch: remaining.length === 0 && refusedThreadId === null ? null : { message, undo: remaining } }).run(
          LoadThreadsPage.make(pageRequest($.model.filter, $.model.project, $.model.layoutProjects)),
        )
      },
      DismissedBatch: $ => $.evolve({ batch: null }),
      Refresh: $ => $.evolve({}).run(LoadThreadsPage.make(refreshRequest($.model.filter, $.model.project, $.model.layoutProjects))),
      ReceivedPage: ($, { threads, next, append, empty, refresh }) => {
        // A re-read of the first page under pages already loaded keeps them and their cursor.
        const keeps = refresh === true && !append && $.model.threads.length > threads.length
        // A row this page re-read that now has messages leaves Empty drafts: keep the older rows' empties only.
        const pageIds = new Set(threads.map(thread => thread.id))
        const keptEmpty = append || keeps ? $.model.empty.filter(id => !pageIds.has(id) || empty.includes(id)) : []
        const nextCursor = keeps ? $.model.next : next
        // `LoadThreadsPage` is a `switch` group: this read, issued while a next page loaded, cut that page's run, which
        // delivers nothing. Ask for it again, or the list stays at "Loading…" with its later pages never read.
        const cutMore = !append && $.model.loadingMore
        const landed = $.evolve({
          threads: append ? mergePage($.model.threads, threads) : keeps ? refreshedRows($.model.threads, threads, $.model.firstPage ?? []) : threads,
          firstPage: append ? ($.model.firstPage ?? []) : threads.map(thread => thread.id),
          // The page's own empties, kept with the rows it answers: a fresh page replaces the set, an appended one adds to it.
          empty: [...new Set([...keptEmpty, ...empty])],
          next: nextCursor,
          lastPage: keeps ? $.model.lastPage : threads.map(thread => thread.id),
          loadingMore: cutMore && nextCursor !== null,
          slowMore: false,
          error: '',
          projects: [...new Set([...$.model.projects, ...threads.flatMap(thread => (thread.project === null ? [] : [thread.project]))])].sort(),
        })
        return cutMore && nextCursor !== null
          ? landed.run(
              ReadClock.make(),
              LoadThreadsPage.make(moreRequest($.model.filter, nextCursor, $.model.project, $.model.layoutProjects)),
              WaitSlowMore.make({ cursor: nextCursor }),
            )
          : landed.run(ReadClock.make())
      },
      SlowMore: ($, { cursor }) => ($.model.loadingMore && $.model.next === cursor ? $.evolve({ slowMore: true }) : $.evolve({})),
      ToggledProjectMenu: ($, { open }) => $.evolve({ projectMenu: open, projectQuery: '' }),
      TypedProjectQuery: ($, { value }) => $.evolve({ projectQuery: value }),
      ChoseProject: ($, { project }) => {
        ListUrl.pick({ project })
        const next = $.evolve({ project, projectMenu: false, projectQuery: '', selected: [] })
        return project === $.model.project ? next : next.run(LoadThreadsPage.make(pageRequest($.model.filter, project, $.model.layoutProjects)))
      },
      TypedQuery: ($, { value }) => {
        searchWriter.schedule(value)
        return $.evolve({ query: value, hits: [], searching: value.trim() !== '', error: '', selected: [] }).run(
          value.trim() === '' ? ReadClock.make() : SearchThreads.make({ query: value }),
        )
      },
      ClearedQuery: $ => {
        searchWriter.cancel()
        ListUrl.write({ q: '' })
        return $.evolve({ query: '', hits: [], searching: false, error: '', selected: [] })
      },
      ScopedProject: ($, { project }) => {
        // The value at subscription comes too: the one the list mounted on changes nothing.
        if (project === $.model.scoped) return $.evolve({})
        const next = scoped(ListUrl.read(), project)
        const evolved = $.evolve({ ...next, projectMenu: false, projectQuery: '', selected: [] })
        return next.project === $.model.project ? evolved : evolved.run(LoadThreadsPage.make(pageRequest($.model.filter, next.project, $.model.layoutProjects)))
      },
      LayoutProjects: ($, { projects }) => {
        // The value at subscription comes too: the list the view mounted on changes nothing.
        if (layoutKey(projects) === layoutKey($.model.layoutProjects)) return $.evolve({})
        const next = $.evolve({
          layoutProjects: projects,
          hits: $.model.project === '' ? $.model.hits.filter(hit => inListProject(hit.thread, '', projects)) : $.model.hits,
          selected: [],
        })
        // A chosen project is unaffected; All reads the new bubbles' projects, and the search runs again over them.
        if ($.model.project !== '') return next
        const reloaded = next.run(LoadThreadsPage.make(pageRequest($.model.filter, '', projects)))
        return $.model.query.trim() === '' ? reloaded : reloaded.run(SearchThreads.make({ query: $.model.query }))
      },
      UrlState: ($, { q, sort, filter, ...url }) => {
        searchWriter.cancel()
        // While the page's project scope is on, the bubbles choose the project, whatever the address bar's names.
        const { group, project } = scoped(url, $.model.scoped)
        const next = $.evolve({
          query: q,
          sort,
          filter,
          group,
          project,
          hits: [],
          searching: q.trim() !== '',
          selected: [],
          selecting: filter === 'archived' ? false : $.model.selecting,
        })
        // Back and Forward cross the same boundary the filter's own control does.
        const reloaded =
          crossesArchive($.model.filter, filter) || project !== $.model.project
            ? next.run(LoadThreadsPage.make(pageRequest(filter, project, $.model.layoutProjects)))
            : next
        return q.trim() === '' ? reloaded : reloaded.run(SearchThreads.make({ query: q }))
      },
      ToggledFilters: ($, { open }) => $.evolve({ filtersOpen: open }),
      ToggledChildren: ($, { threadId }) => {
        const expandedParents = $.model.expandedParents.includes(threadId)
          ? $.model.expandedParents.filter(id => id !== threadId)
          : [...$.model.expandedParents, threadId].slice(-maxOpenedParents)
        // A fold drops the row's page and an opening reads a fresh one: what changed while it was folded shows.
        const childPages = Record.remove($.model.childPages, threadId)
        const finishedShown = $.model.finishedShown.filter(id => id !== threadId)
        return $.evolve({ expandedParents, childPages, finishedShown }).run(
          RememberListFolds.make({ folds: { collapsed: $.model.collapsed, expandedParents } }),
        )
      },
      ToggledFinishedChildren: ($, { threadId }) =>
        $.evolve({
          finishedShown: $.model.finishedShown.includes(threadId) ? $.model.finishedShown.filter(id => id !== threadId) : [...$.model.finishedShown, threadId],
        }),
      ShowMoreChildren: ($, { threadId }) => {
        const page = $.model.childPages[threadId]
        if (page === undefined || page.loading) return $.evolve({})
        const shown = page.shown + $.model.subagentsMore
        const reads = page.next !== null && page.threads.length < shown
        const opened = $.evolve({ childPages: { ...$.model.childPages, [threadId]: { ...page, shown, loading: reads } } })
        return reads && page.next !== null ? opened.run(LoadChildren.make({ parent: threadId, limit: shown - page.threads.length, cursor: page.next })) : opened
      },
      ReceivedChildren: ($, { parent, threads, next }) => {
        if (!$.model.expandedParents.includes(parent)) return $.evolve({})
        const page = $.model.childPages[parent]
        return $.evolve({
          childPages: {
            ...$.model.childPages,
            [parent]: { threads: mergePage(page?.threads ?? [], threads), next, shown: page?.shown ?? $.model.subagentsShown, loading: false },
          },
        })
      },
      LoadedActiveSubagents: ($, { threads }) => {
        const read = new Set(threads.map(thread => thread.id))
        return $.evolve({ activeThreads: [...$.model.activeThreads.filter(thread => !read.has(thread.id)), ...threads] })
      },
      ChildrenFailed: ($, { parent, message }) => {
        if (!$.model.expandedParents.includes(parent)) return $.evolve({})
        const page = $.model.childPages[parent]
        return $.evolve({
          error: message,
          childPages: {
            ...$.model.childPages,
            [parent]: { threads: page?.threads ?? [], next: page?.next ?? null, shown: page?.shown ?? $.model.subagentsShown, loading: false },
          },
        })
      },
      SubagentWindow: ($, { shown, more }) => $.evolve({ subagentsShown: shown, subagentsMore: more }),
      ArchiveGroup: ($, { threadIds }) => {
        const picked = [...new Set(threadIds)].slice(0, maxSelected)
        return picked.length === 0 ? $.evolve({}) : $.evolve({ selected: picked }).run(ArchiveSelected.make({ threadIds: picked }))
      },
      ReadingCounts: ($, { version }) => $.evolve({ countsReading: version }),
      LoadedCounts: ($, { counts }) => $.evolve({ counts, countsReading: null }),
      LoadedHosts: ($, { hosts }) => $.evolve({ hosts }),
      HoverCapable: ($, { yes }) => $.evolve({ canHover: yes }),
      PointedRow: ($, { thread }) => (!$.model.canHover || $.model.compact ? $.evolve({}) : $.evolve({ hover: hoverIntent.pointed($.model.hover, thread) })),
      LeftRow: ($, { thread }) => $.evolve({ hover: hoverIntent.left($.model.hover, thread) }),
      RestedOnRow: ($, { thread }) => $.evolve({ hover: hoverIntent.rested($.model.hover, thread) }),
      ClosedRowCard: $ => $.evolve({ hover: hoverIntent.closed() }),
      LoadedRowUsage: ($, { thread, usage }) => $.evolve({ rowUsage: { ...$.model.rowUsage, [thread]: usage } }),
      ResetList: $ => {
        ListUrl.write({ filter: 'all', sort: 'recent', group: 'state' }, 'push')
        const next = $.evolve({ filter: 'all', sort: 'recent', group: 'state', filtersOpen: false, selected: [] })
        return crossesArchive($.model.filter, 'all') ? next.run(LoadThreadsPage.make(pageRequest('all', $.model.project, $.model.layoutProjects))) : next
      },
      ChoseGroup: ($, { group }) => {
        // Picking the grouping already on unselects it: one flat list (`none`), as the other lists' grouping toggles do.
        const next = group === $.model.group && group !== 'none' ? 'none' : group
        if (next === $.model.group) return $.evolve({})
        ListUrl.write({ group: next }, 'push')
        return $.evolve({ group: next })
      },
      MarkThread: ($, { threadId, mark }) => {
        const current = $.model.facts[threadId]
        if (current === undefined) return $.evolve({ menu: '' }).run(MarkThread.make({ threadId, mark }))
        // Optimistic: the row takes the mark and its section at once, while `threads.mark` is in flight.
        const pending = pendingMark(mark, current, $.model.now)
        const facts = { ...$.model.facts, [threadId]: withPendingMark(current, pending) }
        const from = sectionOfModel($.model, threadId)
        const to = sectionOfModel({ activity: $.model.activity, facts }, threadId)
        return $.evolve({
          menu: '',
          facts,
          pendingMarks: { ...$.model.pendingMarks, [threadId]: pending },
          counts: adjustCounts($.model.counts, from, to),
        }).run(MarkThread.make({ threadId, mark }))
      },
      // The marks moved a row between sections: read the facts again to reconcile the server's answer.
      Marked: ($, { threadId, mark }) => {
        const pending = $.model.pendingMarks[threadId]
        if (pending === undefined || (mark !== undefined && pending.mark !== mark)) return $.evolve({ factsVersion: $.model.factsVersion + 1 })
        const { [threadId]: _reconciled, ...pendingMarks } = $.model.pendingMarks
        return $.evolve({ pendingMarks, factsVersion: $.model.factsVersion + 1 })
      },
      MarkFailed: ($, { threadId, mark, message }) => {
        const pending = $.model.pendingMarks[threadId]
        if (pending === undefined || pending.mark !== mark) return $.evolve({ factsVersion: $.model.factsVersion + 1, error: message })
        const facts = { ...$.model.facts, [threadId]: pending.before }
        const from = sectionOfModel($.model, threadId)
        const to = sectionOfModel({ activity: $.model.activity, facts }, threadId)
        const { [threadId]: _rolledBack, ...pendingMarks } = $.model.pendingMarks
        return $.evolve({
          facts,
          pendingMarks,
          counts: adjustCounts($.model.counts, from, to),
          factsVersion: $.model.factsVersion + 1,
          error: message,
        })
      },
      ReadAll: $ => {
        const reads = Object.values($.model.facts).filter(fact => fact.unread)
        const pending = Object.fromEntries(reads.map(fact => [fact.thread, { mark: 'read', before: fact, unread: false }]))
        return $.evolve({
          filtersOpen: false,
          facts: { ...$.model.facts, ...Object.fromEntries(reads.map(fact => [fact.thread, { ...fact, unread: false }])) },
          pendingMarks: { ...$.model.pendingMarks, ...pending },
          counts: $.model.counts === null ? null : { ...$.model.counts, unread: 0 },
        }).run(MarkAllRead.make({ project: $.model.project }))
      },
      MarkedAllRead: $ =>
        $.evolve({
          pendingMarks: Record.filter($.model.pendingMarks, pending => pending.mark !== 'read'),
          factsVersion: $.model.factsVersion + 1,
        }),
      MarkAllReadFailed: ($, { message }) => {
        const rolledBack = Object.values($.model.pendingMarks).filter(pending => pending.mark === 'read')
        return $.evolve({
          facts: { ...$.model.facts, ...Object.fromEntries(rolledBack.map(pending => [pending.before.thread, pending.before])) },
          pendingMarks: Record.filter($.model.pendingMarks, pending => pending.mark !== 'read'),
          factsVersion: $.model.factsVersion + 1,
          error: message,
        })
      },
      RemotePinned: ($, { threadId, pinned }) => {
        const current = $.model.facts[threadId]
        if (current === undefined || current.pinned === pinned) return $.evolve({ factsVersion: $.model.factsVersion + 1 })
        const facts = { ...$.model.facts, [threadId]: { ...current, pinned } }
        const from = sectionOfModel($.model, threadId)
        const to = sectionOfModel({ activity: $.model.activity, facts }, threadId)
        return $.evolve({ facts, counts: adjustCounts($.model.counts, from, to), factsVersion: $.model.factsVersion + 1 })
      },
      CopyLink: ($, { threadId }) => $.evolve({ menu: '' }).run(CopyLink.make({ threadId })),
      CopiedLink: ($, { copied }) => {
        const toasted = startToast($.model.toastSeq, { message: copied ? 'Link copied' : 'Could not copy the link: the browser refused the clipboard.' })
        return $.evolve(toasted).run(ExpireToast.make({ id: toasted.toast.id }))
      },
      ReadingFacts: ($, read) =>
        $.evolve({
          factsReading: read,
          factsAt: Record.filter($.model.factsAt, (at, thread) => at !== factsStale || !read.wanted.split(',').includes(thread)),
        }),
      LoadedFacts: ($, { facts }) =>
        $.evolve({
          facts: {
            ...$.model.facts,
            ...Object.fromEntries(facts.map(fact => [fact.thread, withPendingMark(fact, $.model.pendingMarks[fact.thread])])),
          },
          factsAt: {
            ...$.model.factsAt,
            ...Object.fromEntries(
              facts
                .filter(fact => $.model.factsAt[fact.thread] !== factsStale)
                .map(fact => [fact.thread, $.model.factsReading?.version ?? $.model.factsVersion]),
            ),
          },
          factsReading: null,
          factsRead: true,
        }),
      Watched: ($, { event }) => {
        // A feed restart re-sends the whole list for the server's default filter: read the page again as this view asks it.
        if (event._tag === 'Snapshot') return $.run(LoadThreadsPage.make(refreshRequest($.model.filter, $.model.project, $.model.layoutProjects)))
        if (event._tag === 'Removed')
          return $.evolve({
            listVersion: $.model.listVersion + 1,
            threads: $.model.threads.filter(thread => thread.id !== event.thread),
            hits: $.model.hits.filter(hit => hit.thread.id !== event.thread),
            activity: withRunState($.model.activity, event.thread, null),
          })
        const thread = event.thread
        const loaded = $.model.threads.find(row => row.id === thread.id)
        // A message or a rename counts nothing new; an archive or a restore moves the thread between All and Archived.
        if (loaded !== undefined)
          return $.evolve({
            threads: $.model.threads.map(row => (row.id === thread.id ? thread : row)),
            hits: $.model.hits.map(hit => (hit.thread.id === thread.id ? { ...hit, thread } : hit)),
            listVersion: loaded.archivedAt === thread.archivedAt ? $.model.listVersion : $.model.listVersion + 1,
          })
        // A row not loaded yet joins the top of the page only when it belongs to the project and filter drawn now.
        if (!inListProject(thread, $.model.project, $.model.layoutProjects)) return $.evolve({})
        if ($.model.filter === 'archived') return $.evolve({ listVersion: $.model.listVersion + 1 })
        return $.evolve({ threads: [thread, ...$.model.threads], listVersion: $.model.listVersion + 1 })
      },
      ChoseSort: ($, { sort }) => {
        ListUrl.write({ sort }, 'push')
        return $.evolve({ sort, selected: [] })
      },
      ChoseFilter: ($, { filter }) => {
        ListUrl.pick({ filter })
        // Another scope draws other rows, so a pick taken in the old one would name a row nobody can see.
        const next = $.evolve({ filter, selected: [], selecting: filter === 'archived' ? false : $.model.selecting })
        // Only the Archived view asks for archived threads, so crossing that boundary needs a page of its own.
        return crossesArchive($.model.filter, filter) ? next.run(LoadThreadsPage.make(pageRequest(filter, $.model.project, $.model.layoutProjects))) : next
      },
      // `threads.search` takes one project at most: on All under a bubble list, the hits of other projects are left out here.
      FoundHits: ($, { hits }) =>
        $.evolve({
          hits: $.model.project === '' ? hits.filter(hit => inListProject(hit.thread, '', $.model.layoutProjects)) : hits,
          searching: false,
          error: '',
        }),
      SearchFailed: ($, { message }) => $.evolve({ searching: false, error: message }),
      ReachedEnd: $ =>
        $.model.next === null || $.model.loadingMore || $.model.query.trim() !== ''
          ? $.evolve({})
          : $.evolve({ loadingMore: true, slowMore: false }).run(
              LoadThreadsPage.make(moreRequest($.model.filter, $.model.next, $.model.project, $.model.layoutProjects)),
              WaitSlowMore.make({ cursor: $.model.next }),
            ),
      // A row that just aged past the settle delay reads its facts and the section counts again.
      Ticked: ($, { now }) =>
        $.evolve({
          now,
          factsVersion: agedRows({ ...$.model, now }).length > agedRows($.model).length ? $.model.factsVersion + 1 : $.model.factsVersion,
        }),
      TurnProgress: ($, { step }) => {
        const changed = (step.state ?? '') !== runStateOf($.model.activity, step.threadId)
        // The row's new age and place come from `threads.watch`; a turn ran on it, so it is no longer a draft. Only its
        // own facts are read again (the other rows did not move), and the counts, whose Active and Needs you it moves.
        return $.evolve({
          activity: withRunState($.model.activity, step.threadId, step.state),
          factsAt: changed ? { ...$.model.factsAt, [step.threadId]: factsStale } : $.model.factsAt,
          listVersion: changed ? $.model.listVersion + 1 : $.model.listVersion,
          empty: $.model.empty.includes(step.threadId) ? $.model.empty.filter(id => id !== step.threadId) : $.model.empty,
        })
      },
      Failed: ($, { message }) => $.evolve({ searching: false, loadingMore: false, slowMore: false, menu: '', renaming: null, error: message }),
      ToggledRowMenu: ($, { threadId, at }) => {
        const menu = $.model.menu === threadId ? '' : threadId
        // A right click opens it at the pointer; the context-menu key reports no pointer (0, 0): under the row's `⋯`.
        const menuPoint = menu === '' || at === undefined || (at.x === 0 && at.y === 0) ? null : { threadId, x: at.x, y: at.y }
        return $.evolve({ menu, menuPoint, submenu: '', renaming: null })
      },
      // The kit gives the focus back to an active trigger as it closes, but the row's ⋯ stops being one in the render that
      // closes the menu: Escape puts the caret back on that ⋯ here. A press elsewhere leaves the focus where it went.
      ClosedRowMenu: ($, { focusBack }) => {
        const closed = $.evolve({ menu: '', submenu: '' })
        return focusBack && $.model.menu !== '' ? closed.run(returnFocus($.model.menu)) : closed
      },
      OpenedSubmenu: ($, { submenu }) => $.evolve({ submenu }),
      ClosedSubmenu: $ => $.evolve({ submenu: '' }),
      PickedMenuEntry: ($, { command, input }) => $.evolve({ menu: '', submenu: '' }).emit(IslandEvents.RunCommand({ command, input })),
      BeganRename: ($, { threadId, title }) => $.evolve({ menu: '', renaming: { threadId, title } }),
      TypedRename: ($, { value }) => ($.model.renaming === null ? $.evolve({}) : $.evolve({ renaming: { ...$.model.renaming, title: value } })),
      CommittedRename: ($, { threadId }) => {
        const renaming = $.model.renaming
        if (renaming === null || renaming.threadId !== threadId) return $.evolve({ renaming: null })
        const title = ThreadRow.renameTitle(renaming.title)
        const current = $.model.threads.find(thread => thread.id === threadId)?.title
        // An empty name is refused in place: the field stays open with what was typed and the row says why, instead of
        // closing on the old title as if the rename had happened (QA 2026-11-28 item 9).
        if (title === null) return $.evolve({})
        if (title === current) return $.evolve({ renaming: null })
        return $.evolve({ renaming: null }).run(RenameThread.make({ threadId, title }))
      },
      CancelledRename: $ => $.evolve({ renaming: null }),
      Renamed: ($, { threadId, title }) =>
        $.evolve({
          threads: withTitle($.model.threads, threadId, title),
          hits: $.model.hits.map(hit => (hit.thread.id === threadId ? { ...hit, thread: { ...hit.thread, title } } : hit)),
          renaming: null,
        }),
      ForkThread: ($, { threadId }) => $.evolve({ menu: '' }).run(ForkThread.make({ threadId })),
      Forked: ($, { threadId, title }) => $.evolve({ menu: '' }).emit(opened({ threadId, title, newTab: false })),
      Toasted: ($, { message }) => {
        const toasted = startToast($.model.toastSeq, { message })
        return $.evolve(toasted).run(ExpireToast.make({ id: toasted.toast.id }))
      },
      ToastExpired: ($, { id }) => ($.model.toast?.id === id ? $.evolve({ toast: null }) : $.evolve({})),
      DismissedToast: $ => $.evolve({ toast: null }),
      SectionAsked: ($, { event }) => $.emit(event),
      JumpedToSection: ($, { section }) => {
        const key = `section:${section}`
        // Unfolded: Done starts folded, so its key in `collapsed` means open; the others' key means folded.
        const open = foldedSections.includes(section) === $.model.collapsed.includes(key)
        const collapsed = open
          ? $.model.collapsed
          : foldedSections.includes(section)
            ? [...$.model.collapsed, key]
            : $.model.collapsed.filter(each => each !== key)
        const scroll = HtmlCommand.ScrollIntoView.make({ ref: sectionHeaderRef(section), options: { block: 'start', behavior: 'smooth' } }).pipe(Command.asNoop)
        // A section it unfolds stays unfolded next time, as a tap on its heading does.
        return open
          ? $.evolve({ collapsed }).run(scroll)
          : $.evolve({ collapsed }).run(RememberListFolds.make({ folds: { collapsed, expandedParents: $.model.expandedParents } }), scroll)
      },
      ToggledProject: ($, { project }) => {
        const collapsed = $.model.collapsed.includes(project) ? $.model.collapsed.filter(key => key !== project) : [...$.model.collapsed, project]
        // A folded group's rows are not drawn, so they leave the batch with the screen.
        const shown = new Set(renderedThreads({ threads: $.model.threads, filter: $.model.filter, facts: $.model.facts, collapsed }).map(thread => thread.id))
        return $.evolve({ collapsed, selected: $.model.selected.filter(threadId => shown.has(threadId)) }).run(
          RememberListFolds.make({ folds: { collapsed, expandedParents: $.model.expandedParents } }),
        )
      },
    },
    view: (h, read) => {
      const model = { ...read, facts: settledFacts(read) }
      /**
       * Whether the paired server a row lives on is unreachable now: its last dial failed, or its link dropped and is
       * redialing. A row of this server, or of a server nothing has asked yet, is never offline.
       */
      const hostDown = (host: string) => host !== '' && (model.hosts[host]?.status === 'offline' || model.hosts[host]?.status === 'connecting')
      const offline = (threadId: string) => hostDown(ThreadRow.hostOf(threadId))

      /** What the run on `threadId` is doing right now, if one is: the chip beside the title and the row's place. */
      const runState = (threadId: string): ThreadRunState | undefined => model.activity.find(entry => entry.threadId === threadId)?.state

      /** The row's state: the live chip's while a turn moves, else the facts the list read for it. */
      const stateOf = (threadId: string): Facts['state'] => {
        const live = runState(threadId)
        if (live === 'running') return 'working'
        if (live === 'waiting') return 'waiting'
        return model.facts[threadId]?.state ?? 'idle'
      }

      /** The title's weight: forward while a turn works or waits, back once done or settled. */
      const titleTone = (threadId: string) => {
        const state = stateOf(threadId)
        if (state === 'working' || state === 'waiting') return styles.titleWorking
        const facts = model.facts[threadId]
        return facts?.done === true || facts?.settled === true ? styles.titleDone : false
      }

      /** The glyph before the title: the live run's chip while a turn moves, else the state the facts or the marks say. */
      const glyphOf = (thread: Thread) => {
        if (runState(thread.id) !== undefined) return stateChip(thread.id)
        const facts = model.facts[thread.id]
        const state = stateOf(thread.id)
        // Marked done or settled (no write for the settle delay, `threads.settleAfterHours`): both read as Done.
        const done = facts?.done === true || facts?.settled === true
        const [mark, glyphWords] = state === 'idle' && done ? glyphs.done : glyphs[state]
        // A question the run asked reads as one everywhere: the card, the header and the tab say Needs your answer.
        const words = state === 'waiting' && pageApprovalViews.asksQuestion(facts?.waitingOn) ? 'Needs your answer' : glyphWords
        return [
          h.span
            .attr('data-part', 'row-glyph')
            .attr('data-state', done && state === 'idle' ? 'done' : state)
            .attr('data-tip', words)
            .class(styles.glyph)
            .attr('data-mark', mark)
            .children(words),
        ]
      }

      /** The row's second line: the project's avatar, then what the turn does or the project, its jobs and subagents. */
      /** The loaded threads made from `threadId` (its subagents, a handoff): drawn under it, not in a section. */
      const loadedIds = new Set(model.threads.map(thread => thread.id))
      const openIds = openThreads(model)
      const loadedChildrenOf = (threadId: string) => model.threads.filter(thread => model.facts[thread.id]?.parent === threadId)
      /** The loaded pages' children, then the opened row's own subagent page. */
      const childrenOf = (threadId: string) => {
        const loaded = loadedChildrenOf(threadId)
        const known = new Set(loaded.map(thread => thread.id))
        return [...loaded, ...(model.childPages[threadId]?.threads ?? []).filter(thread => !known.has(thread.id))]
      }
      const busy = (threadId: string) => stateOf(threadId) === 'working' || stateOf(threadId) === 'waiting'
      /**
       * The sub-threads a row nests under it when opened: a running one is already a line of the row's own subagent list
       * (`thread.row.children`), so it is nested only once it settled (owner 2026-12-14: each running subagent read twice).
       * A sub-thread waiting on a question still runs for that list (owner 2026-12-18: it read twice too).
       */
      const inlineChildren = pageRegistry.of().hasItems('thread.row.children')
      const nestedOf = (threadId: string) =>
        childrenOf(threadId)
          .filter(child => !(inlineChildren && busy(child.id)))
          .sort((left, right) => Number(busy(right.id)) - Number(busy(left.id)) || right.updatedAt - left.updatedAt)
      /** Every subagent a row's chevron opens to: its running ones (the row's own list) and its loaded or counted threads. */
      const childCount = (threadId: string) => Math.max(childrenOf(threadId).length, model.facts[threadId]?.subagents ?? 0)
      const finishedCount = (threadId: string) => Math.max(0, childCount(threadId) - childrenOf(threadId).filter(child => busy(child.id)).length)
      /** An opened row nests its running subagents; its finished ones only once "Show N finished" opened them (owner 2026-12-19). */
      const visibleNestedOf = (threadId: string) =>
        model.finishedShown.includes(threadId) ? nestedOf(threadId) : nestedOf(threadId).filter(child => busy(child.id))

      /** One project's list would repeat the same avatar on every row: it tells rows apart only across projects. */
      const spansProjects = new Set(model.threads.flatMap(thread => (thread.project === null ? [] : [thread.project]))).size > 1

      const subagentRows = activeSubagentRows(model)
      const titles = new Map(knownThreads(model).map(each => [each.id, each.title]))
      const ancestorsOf = new Map(subagentRows.map(entry => [entry.thread.id, entry.ancestors]))
      const chainOf = (thread: Thread) => (ancestorsOf.get(thread.id) ?? []).map(ancestor => titles.get(ancestor) || ancestor.slice(0, 8)).join(' › ')

      const metaLine = (thread: Thread) => {
        const facts = model.facts[thread.id]
        const chain = chainOf(thread)
        const state = stateOf(thread.id)
        const project = thread.project === null ? '' : ThreadRow.projectLabel(thread.project)
        // A waiting row says what it waits for (a question, a tool to approve), not again that it waits: its section and
        // its dot already say so (visual council round 4).
        const waits = state === 'waiting' ? (facts?.waitingOn ?? '') : ''
        const asked = waits === '' ? '' : pageApprovalViews.asksQuestion(waits) ? 'Answer its question' : `Approve ${waits}`
        const activity = facts?.activity ?? ''
        const said = asked !== '' ? asked : activity
        const what = state === 'failed' || said === '' ? project : said
        const lives = ThreadRow.hostOf(thread.id)
        // Grouped by machine, the group's header already names where a paired server's row lives and whether it answers.
        const machine = lives === '' ? (facts?.host ?? '') : model.group === 'host' ? '' : lives
        return h.span
          .class(styles.meta)
          .attr('data-part', 'row-meta')
          .children(
            // The glyph's width: the second line starts where the title does, whatever it carries.
            h.span.class(styles.metaIndent).attr('aria-hidden', 'true'),
            // All in the page's project scope (VP12): each row carries its project's colour, the bubble's own.
            ...(model.scoped === '' && thread.project !== null
              ? [
                  h.span
                    .class(classes(styles.projectDot, viewToneOf(thread.project).solid))
                    .attr('data-part', 'row-project-dot')
                    .attr('data-tip', thread.project)
                    .attr('aria-hidden', 'true'),
                ]
              : []),
            ...(project === '' || !spansProjects || model.scoped === ''
              ? []
              : [
                  h.span
                    .class(classes(styles.avatar, avatarTone(project)))
                    .attr('data-part', 'row-avatar')
                    .attr('aria-hidden', 'true')
                    .children(project.slice(0, 2).toUpperCase()),
                ]),
            ...(chain === '' ? [] : [h.span.class(classes(styles.metaText, truncate)).attr('data-part', 'row-parents').children(chain)]),
            ...(what === '' ? [] : [h.span.class(classes(styles.metaText, truncate)).attr('data-part', 'row-activity').children(what)]),
            ...((facts?.model ?? '') === ''
              ? []
              : [
                  h.span
                    .class(classes(styles.metaCount, styles.metaModel))
                    .attr('data-part', 'row-model')
                    .attr('data-tip', [facts?.model ?? '', facts?.account ?? ''].filter(s => s !== '').join(' · '))
                    .children(
                      ...routeIcons(h, { model: facts?.model ?? '' }),
                      h.span.class(truncate).children((facts?.model ?? '').slice((facts?.model ?? '').indexOf('/') + 1)),
                      ...((facts?.account ?? '') === '' || model.compact
                        ? []
                        : [
                            h.span.class(styles.metaCount).attr('aria-hidden', 'true').children('·'),
                            h.span
                              .class(truncate)
                              .attr('data-part', 'row-account')
                              .children(facts?.account ?? ''),
                          ]),
                    ),
                ]),
            // The machine it lives on (a paired server's row, known from its id before any fact) or the fleet worker its last
            // turn ran on (DSH's machine on the row); nothing when it ran here.
            ...(machine === ''
              ? []
              : [
                  h.span
                    .class(classes(styles.metaCount, styles.metaHost, offline(thread.id) ? styles.metaHostOffline : false))
                    .attr('data-part', 'row-host')
                    .children(
                      h.span.class(iconMasks.monitor).attr('aria-hidden', 'true'),
                      h.span.class(truncate).children(machine),
                      ...(offline(thread.id) ? [h.span.class(styles.hostOffline).attr('data-part', 'row-offline').children('offline')] : []),
                    ),
                ]),
            ...((facts?.jobs ?? 0) === 0 ? [] : [h.span.class(styles.metaCount).children(TextKit.plural({ count: facts?.jobs ?? 0, one: 'job' }))]),
            ...((facts?.subagents ?? 0) === 0
              ? []
              : [h.span.class(styles.metaCount).children(TextKit.plural({ count: facts?.subagents ?? 0, one: 'subagent' }))]),
          )
      }

      const stateChip = (threadId: string) => {
        const state = runState(threadId)
        return state === undefined
          ? []
          : [
              h.span
                .attr('data-part', 'run-state')
                .attr('data-state', state)
                .attr('aria-label', state === 'running' ? 'A turn is running' : 'Waiting for you')
                .attr('data-tip', state === 'running' ? 'A turn is running' : 'Waiting for you')
                .class(styles.glyph)
                .attr('data-mark', state === 'running' ? '◌' : '◔')
                .children(state),
            ]
      }

      /**
       * Escape closes the open menu from whichever control has the caret. The framework hands a key to the innermost
       * element that handles it, so the row's own control, its items and the row itself each answer Escape themselves;
       * a handler on the row alone would only see a key pressed on the row's own background.
       */
      /** Where a right click opened the row menu, while it is open for that thread; `null` when it hangs off the row's `⋯`. */
      const menuPoint = model.menuPoint !== null && model.menuPoint.threadId === model.menu ? model.menuPoint : null
      const rowMenuPoint = (threadId: string) => (menuPoint !== null && menuPoint.threadId === threadId ? `${menuPoint.x},${menuPoint.y}` : undefined)
      const closesOnEscape = (threadId: string, key: string) =>
        key === 'Escape' && model.menu === threadId ? ThreadListMessage.ClosedRowMenu({ focusBack: true }) : undefined

      /**
       * What plugins put beside a row's title (`thread.row.badges`, the inbox's unread pill): each item gets the row's
       * thread, whether a panel shows it and whether the person picked it here, so it can stay quiet on a thread being read.
       */
      const rowBadges = (threadId: string) =>
        slotItems(h, {
          slot: 'thread.row.badges',
          params: {
            threadId,
            inPanel: String(model.openThreadIds.includes(threadId)),
            selected: String(model.opened === threadId),
          },
          key: `badges:${threadId}`,
          inline: true,
        })

      /**
       * What plugins draw under a top-level row (`thread.row.children`, delegation's running subagents, as dshfiles lists
       * them under an active thread): each item gets the row's thread and whether a turn of it works now.
       */
      const rowChildren = (threadId: string) => {
        const state = stateOf(threadId)
        return slotItems(h, {
          slot: 'thread.row.children',
          // Its subagents count too: a thread whose subagents work while its own turn is idle still lists them.
          params: {
            threadId,
            working: String(state === 'working' || state === 'waiting'),
            subagents: String((model.facts[threadId]?.subagents ?? 0) + loadedChildrenOf(threadId).length),
          },
          key: `children:${threadId}`,
          // A child row opens its subagent's tab (owner 2026-12-13: a press did nothing, the event was dropped here).
          onEmit: event => (event._tag === 'RunCommand' || event._tag === 'OpenPanel' ? ThreadListMessage.SectionAsked({ event }) : undefined),
        })
      }

      /**
       * DSH's filters popover (\"All threads ▾\"): the presets with every thread's count, the list's order and grouping,
       * and Select threads. A radio item keeps the popover open, as DSH's does; a preset closes it.
       */
      const filtersMenu = () => {
        const counts = model.counts
        const presets: ReadonlyArray<{ readonly value: ThreadFilter; readonly label: string; readonly count: number | null }> = [
          { value: 'all', label: 'All threads', count: counts?.all ?? null },
          { value: 'working', label: 'Working', count: counts?.working ?? null },
          { value: 'unread', label: 'Unread', count: counts?.unread ?? null },
          { value: 'done', label: 'Done', count: counts?.done ?? null },
          { value: 'archived', label: 'Archived', count: counts?.archived ?? null },
        ]
        const sorts = [
          { value: 'recent', label: 'Newest first' },
          { value: 'oldest', label: 'Oldest first' },
          { value: 'title', label: 'By title' },
        ] as const
        const groups = [
          { value: 'state', label: 'Group by state' },
          { value: 'project', label: 'Group by project' },
          { value: 'host', label: 'Group by machine' },
          { value: 'none', label: 'No grouping' },
        ] as const
        const selectable = model.filter !== 'archived' && model.threads.length > 0
        const readable = (counts?.unread ?? 0) > 0 || unreadOf(model.facts).length > 0
        const items = [
          ...presets.map(preset => ({ value: `filter:${preset.value}`, label: preset.label })),
          ...sorts.map(sort => ({ value: `sort:${sort.value}`, label: sort.label })),
          ...groups.map(group => ({ value: `group:${group.value}`, label: group.label })),
          ...(readable ? [{ value: 'read-all', label: 'Mark all read' }] : []),
          ...(selectable ? [{ value: 'select', label: model.selecting ? 'Done selecting' : 'Select threads' }] : []),
        ]
        const picked = (value: string): ThreadListMessage | undefined => {
          const [kind, option] = value.split(':')
          if (kind === 'filter' && Schema.is(ThreadFilter)(option)) return ThreadListMessage.ChoseFilter({ filter: option })
          if (kind === 'sort' && Schema.is(ThreadSort)(option)) return ThreadListMessage.ChoseSort({ sort: option })
          if (kind === 'group' && Schema.is(ThreadGroup)(option)) return ThreadListMessage.ChoseGroup({ group: option })
          if (value === 'read-all') return ThreadListMessage.ReadAll()
          return value === 'select' ? ThreadListMessage.ToggledSelecting() : undefined
        }
        const current = presets.find(preset => preset.value === model.filter)?.label ?? 'All threads'
        const radio = (menu: RowMenuParts, value: string, label: string, count: number | null, closeOnClick: boolean) =>
          menu
            .radioItem({ element: h.div, value, closeOnClick })
            .class(styles.menuEntry)
            .attr('data-list-option', value)
            .children(
              h.span.class(classes(styles.menuLabel, truncate)).children(label),
              ...(count === null ? [] : [h.span.class(styles.menuCount).children(String(count))]),
              h.span.class(styles.menuCheck).children(menu.radioItemIndicator({ element: h.span.class(iconMasks.check), value }) ?? []),
            )
        return Menu(h, {
          key: 'list-filters',
          // DSH opens it beside the sidebar, top-aligned with the button, so it never covers the list it filters; a phone
          // has no room beside it and falls back below (`fallbackAxisSide`).
          props: {
            open: model.filtersOpen,
            id: 'thread-filters-menu',
            items,
            side: 'inline-end',
            align: 'start',
            sideOffset: 16,
            collisionAvoidance: { fallbackAxisSide: 'end' },
          },
          onEmit: {
            Picked: ({ value }) => picked(value),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => ThreadListMessage.ToggledFilters({ open: true }),
            RequestedClose: () => ThreadListMessage.ToggledFilters({ open: false }),
          },
          view: (menu: RowMenuParts) =>
            h.div.class(styles.filtersBox).children(
              menu
                .trigger({ element: h.button })
                .attr('type', 'button')
                .attr('id', 'thread-filters')
                .attr('data-filter', model.filter)
                .attr('data-sort', model.sort)
                .attr('data-group', model.group)
                .class(styles.picker)
                .children(h.span.class(iconMasks.filter).attr('aria-hidden', 'true'), h.span.class(truncate).children(current)),
              menu.positioner(h.div.class(styles.menuPositioner)).children(
                menu
                  .popup(h.div.class(classes(styles.menuPopup, styles.filtersPopup)))
                  .attr('aria-label', 'Filters')
                  .children(
                    h.div.class(styles.menuHead).children(
                      h.span.children('Filters'),
                      Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ResetList() })
                        .attr('id', 'thread-filters-reset')
                        .class(buttonClasses.ghostSm)
                        .children('Reset'),
                    ),
                    h.div.class(styles.menuHeading).children('Presets'),
                    menu
                      .radioGroup({ element: h.div, value: `filter:${model.filter}` })
                      .children(...presets.map(preset => radio(menu, `filter:${preset.value}`, preset.label, preset.count, true))),
                    menu.separator(h.div.class(styles.menuSeparator)),
                    h.div.class(styles.menuHeading).children('Thread list'),
                    menu
                      .radioGroup({ element: h.div, value: `sort:${model.sort}` })
                      .children(...sorts.map(sort => radio(menu, `sort:${sort.value}`, sort.label, null, false))),
                    menu
                      .radioGroup({ element: h.div, value: `group:${model.group}` })
                      .children(...groups.map(group => radio(menu, `group:${group.value}`, group.label, null, false))),
                    ...(readable || selectable ? [menu.separator(h.div.class(styles.menuSeparator))] : []),
                    ...(readable
                      ? [
                          menu
                            .item({ element: h.div, value: 'read-all' })
                            .class(styles.menuEntry)
                            .attr('data-list-option', 'read-all')
                            .children(
                              h.span.class(iconMasks.circleCheck).attr('aria-hidden', 'true'),
                              h.span.class(styles.menuLabel).children('Mark all read'),
                            ),
                        ]
                      : []),
                    ...(selectable
                      ? [
                          menu
                            .item({ element: h.div, value: 'select' })
                            .class(styles.menuEntry)
                            .attr('data-list-option', 'select')
                            .children(
                              h.span.class(iconMasks.check).attr('aria-hidden', 'true'),
                              h.span.class(styles.menuLabel).children(model.selecting ? 'Done selecting' : 'Select threads'),
                            ),
                        ]
                      : []),
                  ),
              ),
            ),
        })
      }

      /**
       * DSH's project picker, a combobox whose search sits in its popup (ui-kit `Combobox`, `inputInPopup`): opening it
       * focuses the search, the arrows move through the projects, Enter picks, Escape closes and gives focus back to the
       * button. The popup is in the top layer, so the rows never draw over it.
       */
      const projectPicker = () => {
        const label = model.project === '' ? 'All projects' : model.project === noProject ? 'No project' : ThreadRow.projectLabel(model.project)
        const query = model.projectQuery.trim().toLowerCase()
        // Two projects may read just `project`: each namesake grows the folder that tells it apart, drawn muted after the name.
        // Under a bubble list, the picker offers its projects only (VP12), besides All and No project.
        const choices = model.layoutProjects ?? model.projects
        const names = projectNames(choices)
        const projects = choices.map(project => ({ value: project, label: names.get(project)?.name ?? ThreadRow.projectLabel(project) }))
        const suffixOf = (project: string) => names.get(project)?.suffix ?? ''
        const fixed = [
          { value: allProjects, label: 'All projects' },
          { value: noProject, label: 'No project' },
        ]
        // A project matches on its whole path, not only the name the row shows; the two fixed choices only while unsearched.
        const offered = query === '' ? [...fixed, ...projects] : projects.filter(project => project.value.toLowerCase().includes(query))
        const avatar = (value: string) =>
          value === allProjects || value === noProject
            ? []
            : [
                h.span
                  .class(classes(styles.avatar, avatarTone(ThreadRow.projectLabel(value))))
                  .attr('aria-hidden', 'true')
                  .children(ThreadRow.projectLabel(value).slice(0, 2).toUpperCase()),
              ]
        return Combobox(h, {
          key: 'project-picker',
          props: {
            open: model.projectMenu,
            inputValue: model.projectQuery,
            items: [...fixed, ...projects],
            filteredItems: offered,
            value: model.project === '' ? allProjects : model.project,
            inputInPopup: true,
            autoHighlight: true,
            id: 'thread-project',
            side: 'bottom',
            align: 'start',
            sideOffset: 4,
          },
          onEmit: {
            RequestedOpen: () => ThreadListMessage.ToggledProjectMenu({ open: true }),
            RequestedClose: () => ThreadListMessage.ToggledProjectMenu({ open: false }),
            Picked: ({ value }) => (typeof value === 'string' ? ThreadListMessage.ChoseProject({ project: value === allProjects ? '' : value }) : undefined),
            RequestedInputValue: ({ inputValue }) => ThreadListMessage.TypedProjectQuery({ value: inputValue }),
            Highlighted: () => undefined,
            Settled: () => undefined,
          },
          view: (combobox: ProjectPickerParts) =>
            h.div.class(styles.pickerBox).children(
              combobox
                .trigger(h.button)
                .attr('type', 'button')
                .class(styles.picker)
                .attr('data-tip', model.project === '' ? undefined : model.project)
                .children(
                  combobox.value(h.span.class(classes(styles.groupLabel, truncate))).children(label),
                  combobox.icon(h.span.class(iconMasks.chevronDown)).attr('aria-hidden', 'true'),
                ),
              combobox.positioner(h.div.class(styles.menuPositioner)).children(
                combobox
                  .popup(h.div.class(classes(styles.menuPopup, styles.projectPopup)))
                  .attr('id', 'thread-project-menu')
                  .children(
                    h.div
                      .class(styles.pickerSearchBox)
                      .children(
                        h.span.class(styles.searchIcon).children(h.span.class(iconMasks.search).attr('aria-hidden', 'true')),
                        combobox
                          .input(h.input)
                          .attr('id', 'thread-project-search')
                          .attr('aria-label', 'Search projects')
                          .attr('placeholder', 'Search projects…')
                          .class(styles.search),
                      ),
                    combobox.empty(h.div.class(styles.empty)).children('No project matches.'),
                    combobox.list(h.div.class(styles.projectList)).children(
                      ...combobox.items.map(item =>
                        combobox
                          .item({ element: h.div, value: item.value })
                          .class(styles.menuEntry)
                          .attr('data-project-option', item.value)
                          .attr('data-tip', item.value === allProjects || item.value === noProject ? undefined : item.value)
                          .children(
                            ...avatar(item.value),
                            h.span
                              .class(classes(styles.menuLabel, truncate))
                              .children(item.label, suffixOf(item.value) !== '' && h.span.class(styles.menuSuffix).children(` · ${suffixOf(item.value)}`)),
                            h.span
                              .class(styles.menuCheck)
                              .children(combobox.itemIndicator({ element: h.span.class(iconMasks.check), value: item.value }) ?? []),
                          ),
                      ),
                    ),
                  ),
              ),
            ),
        })
      }

      /** t3code's Add project: the folder picker, beside the project picker it adds to. */
      const addProject = () =>
        !model.startsThreads
          ? null
          : h.span
              .key('add-project')
              .attr('data-add-project', '')
              .children(
                ProjectPicker(h, {
                  key: 'add-project',
                  props: { id: 'add-project', mode: 'add', project: '', threadId: '' },
                  onEmit: event => (event._tag === 'Added' ? ThreadListMessage.AddedProject({ path: event.path }) : undefined),
                }),
              )

      /**
       * DSH's row menu, one for the list: the open row's actions with their icons and keys, Snooze › and More › as
       * submenus. The `⋯` of every row is its trigger (`MenuTrigger`), so the popup floats over the list instead of pushing
       * its rows down, and focus goes back to that row's `⋯` when it closes.
       */
      const rowMenu = () => {
        const thread = model.threads.find(each => each.id === model.menu) ?? model.hits.find(hit => hit.thread.id === model.menu)?.thread
        const plan = thread === undefined ? null : rowMenuPlan(thread, model.facts[thread.id])
        const shortcuts =
          plan === null
            ? {}
            : Object.fromEntries([
                ...plan.main.flatMap(item => (item.key === undefined ? [] : [[item.key.toLowerCase(), item.value] as const])),
                ...(plan.snooze?.key === undefined ? [] : [[plan.snooze.key.toLowerCase(), 'snooze-hour'] as const]),
                ...plan.moreEntries.flatMap(item => (item.key === undefined ? [] : [[item.key.toLowerCase(), item.value] as const])),
              ])
        // What plugins add (`MenuItem` on `thread.row`), as Linear's row menu groups them under the list's own.
        const added = thread === undefined ? [] : pageMenuItems.entries({ menu: 'thread.row', facts: { threadId: thread.id } })
        const pick = (value: string) => {
          const plugin = added.find(each => each.value === value)
          if (plugin !== undefined) return ThreadListMessage.PickedMenuEntry(pageMenuItems.runArgs(plugin))
          return thread === undefined ? undefined : rowAction(thread, value)
        }
        const addedEntries = added.map(
          each => ({ value: each.value, label: each.label, icon: each.icon !== undefined && isMask(each.icon) ? each.icon : 'command' }) satisfies RowMenuEntry,
        )
        const events = {
          Picked: ({ value }: { readonly value: string }) => pick(value),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
        }
        const entry = (menu: RowMenuParts, item: RowMenuEntry) =>
          menu
            .item({ element: h.div, value: item.value })
            .class(styles.menuEntry)
            .attr('data-row-menu-item', item.value)
            .children(...entryBody(item))
        const entryBody = (item: RowMenuEntry) => [
          h.span.class(iconMasks[item.icon]).attr('aria-hidden', 'true'),
          h.span.class(classes(styles.menuLabel, truncate)).children(item.label),
          ...(item.key === undefined ? [] : [h.span.class(styles.menuKey).attr('aria-hidden', 'true').children(item.key)]),
        ]
        const submenu = (menu: RowMenuParts, name: 'snooze' | 'more', item: RowMenuEntry, entries: ReadonlyArray<RowMenuEntry>) =>
          Menu(h, {
            key: `row-menu-${name}`,
            props: { open: model.submenu === name, items: entries.map(each => ({ value: each.value, label: each.label })), parentItem: item.value },
            onEmit: {
              ...events,
              RequestedOpen: () => ThreadListMessage.OpenedSubmenu({ submenu: name }),
              RequestedClose: () => ThreadListMessage.ClosedSubmenu(),
            },
            view: (sub: RowMenuParts) =>
              h.div.children(
                menu
                  .item({ element: sub.submenuTrigger(h.div), value: item.value })
                  .class(styles.menuEntry)
                  .attr('data-row-menu-item', item.value)
                  .children(...entryBody(item), h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
                sub
                  .positioner(h.div.class(styles.menuPositioner))
                  .children(sub.popup(h.div.class(classes(styles.menuPopup, popupHeight))).children(...entries.map(each => entry(sub, each)))),
              ),
          })
        return Menu(h, {
          key: 'row-menu',
          shortcuts,
          props: {
            open: plan !== null,
            id: 'thread-row-menu',
            triggerId: plan === null ? null : `row-actions-${model.menu}`,
            // A right click opens it where the pointer is, as a desktop context menu does; the ⋯ and the keyboard, under the ⋯.
            ...(menuPoint === null ? {} : { anchor: { x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 } }),
            items:
              plan === null
                ? []
                : [...plan.main, plan.snooze, ...addedEntries, plan.more].flatMap(each => (each === null ? [] : [{ value: each.value, label: each.label }])),
            side: 'bottom',
            align: 'end',
          },
          onEmit: {
            ...events,
            RequestedOpen: () => undefined,
            RequestedClose: ({ reason }) => ThreadListMessage.ClosedRowMenu({ focusBack: reason === 'escape-key' }),
          },
          view: (menu: RowMenuParts) =>
            menu.positioner(h.div.class(styles.menuPositioner)).children(
              menu
                .popup(h.div.class(classes(styles.menuPopup, popupHeight)))
                .attr('aria-label', thread === undefined ? 'Thread actions' : `Actions for ${thread.title}`)
                .children(
                  ...(plan === null
                    ? []
                    : [
                        ...plan.main.map(item => entry(menu, item)),
                        ...(plan.snooze === null ? [] : [submenu(menu, 'snooze', plan.snooze, plan.snoozeEntries)]),
                        ...(addedEntries.length === 0
                          ? []
                          : [menu.separator(h.div.class(styles.menuSeparator)), ...addedEntries.map(item => entry(menu, item))]),
                        menu.separator(h.div.class(styles.menuSeparator)),
                        submenu(menu, 'more', plan.more, plan.moreEntries),
                      ]),
                ),
            ),
        })
      }

      /**
       * The row's hover card (owner 2026-12-15): the machine, model, account, turn, usage and project of the row the
       * pointer or keyboard focus rested on, placed beside the sidebar by the kit's `PreviewCard`. The row itself is the
       * anchor; opening and closing ride the shared hover intent (`@notrecode/web-plugin/hover-intent`), so a passing pointer shows nothing.
       */
      const rowCard = () => {
        const thread = model.threads.find(each => each.id === model.hover.open)
        if (thread === undefined) return null
        const facts = model.facts[thread.id]
        const lives = ThreadRow.hostOf(thread.id)
        const machine = lives === '' ? (facts?.host ?? '') : lives
        const lines = rowCardLines({
          thread,
          facts,
          machine,
          offline: offline(thread.id),
          usage: model.rowUsage[thread.id],
          remote: lives !== '',
          now: model.now,
        })
        const open = !model.compact && model.menu === '' && model.renaming === null && !model.selecting
        return PreviewCard(h, {
          key: 'row-card',
          props: {
            open,
            triggerId: `select-${model.hover.open}`,
            // Placed against the whole row, past the sidebar's edge: against the row's title it covered the row's own
            // buttons and took their clicks (owner 2026-12-17).
            anchor: `row-${model.hover.open}`,
            side: 'inline-end',
            align: 'start',
            sideOffset: 16,
            collisionPadding: 8,
            positionMethod: 'fixed',
          },
          onEmit: {
            RequestedOpen: () => undefined,
            RequestedClose: () => ThreadListMessage.ClosedRowCard(),
            Settled: () => undefined,
          },
          view: card =>
            h.div.attr('data-part', 'row-card-host').children(
              card.portal(h.div)?.children(
                card.positioner(h.div.class(hoverCard.positioner)).children(
                  card
                    .popup(h.div.class(classes(hoverCard.popup, styles.rowCard)))
                    .attr('data-row-card', model.hover.open)
                    .children(
                      h.div.class(hoverCard.head).children(...glyphOf(thread), h.span.class(classes(hoverCard.title, truncate)).children(thread.title)),
                      ...lines.map(line =>
                        h.div
                          .class(classes(hoverCard.line, line.part === 'usage' && hoverCard.foot))
                          .attr('data-row-card-line', line.part)
                          .attr('data-tone', line.tone)
                          .children(
                            line.glyph === 'maker'
                              ? providerIcon(h, { agent: '', provider: (line.tip ?? '').split('/')[0] ?? '', model: line.tip ?? '' })
                              : h.span.class(classes(iconMasks[line.glyph], hoverCard.lineGlyph)).attr('data-line-glyph', '').attr('aria-hidden', 'true'),
                            h.span.class(truncate).attr('data-tip', line.tip).children(line.value),
                          ),
                      ),
                    ),
                ),
              ),
            ),
        })
      }

      /**
       * A row pressed with a mouse's or pen's primary button may become a drag into the layout. A finger keeps the list's
       * scroll and its long-press menu; the phone landing and selection mode keep the press to themselves.
       */
      const pressedRow = (thread: Thread, pointer: { readonly button: number; readonly x: number; readonly y: number; readonly pointerType: string }) =>
        pointer.button === 0 && (pointer.pointerType === 'mouse' || pointer.pointerType === 'pen') && !model.compact && !model.selecting
          ? ThreadListMessage.PressedRow({ threadId: thread.id, title: thread.title, x: pointer.x, y: pointer.y })
          : undefined

      const rowBody = (thread: Thread) => {
        if (model.renaming?.threadId === thread.id)
          return [
            h.div.class(styles.renaming).children(
              h.span.class(styles.lines).children(
                h.span.class(styles.line).children(
                  ...glyphOf(thread),
                  // The old title keeps the line's height, unseen; the field lies over it, a little larger (VS Code's
                  // explorer rename): the row does not move by a pixel.
                  h.span.class(styles.renameSlot).children(
                    h.span.class(styles.renameGhost).attr('aria-hidden', 'true').children(thread.title),
                    h.input
                      .attr('id', `rename-${thread.id}`)
                      .class(styles.rename)
                      .attr('type', 'text')
                      .value(model.renaming.title)
                      .attr('aria-label', `Rename ${thread.title}`)
                      .onMount(selectAllMount)
                      .on('input', ({ value }) => ThreadListMessage.TypedRename({ value }))
                      .on(
                        'keydown',
                        ({ key }) =>
                          key === 'Enter'
                            ? ThreadListMessage.CommittedRename({ threadId: thread.id })
                            : key === 'Escape'
                              ? ThreadListMessage.CancelledRename()
                              : undefined,
                        { preventDefault: true },
                      ),
                  ),
                ),
                metaLine(thread),
              ),
            ),
            h.span.class(srOnly).children('Enter to save, Escape to cancel'),
            // The field is empty: the row says why Enter will not save it, and stays open.
            ...(model.renaming.title.trim() === ''
              ? [h.span.attr('id', `rename-empty-${thread.id}`).class(inlineError).attr('role', 'alert').children('A thread needs a title.')]
              : []),
          ]
        // A paired server's thread was started by the owner there, under that machine's own participant id: naming it
        // would only crowd the title, and the machine chip already says where it lives.
        const creator = ThreadRow.hostOf(thread.id) === '' ? ThreadRow.creator(thread, viewer.participant) : Option.none()
        return [
          h.button
            .attr('id', `select-${thread.id}`)
            .ref(rowSelectRef(thread.id))
            .attr('tabindex', thread.id === rover ? '0' : '-1')
            .class(styles.select)
            .attr('aria-current', thread.id === model.activeThreadId ? 'page' : undefined)
            .on('focus', ({ focusVisible }) => (focusVisible ? ThreadListMessage.PointedRow({ thread: thread.id }) : undefined))
            .on('blur', () => ThreadListMessage.LeftRow({ thread: thread.id }))
            .on('click', payload => {
              const intent = Link.intent(payload)
              // Cmd/Ctrl-click opens a background tab, Shift-click a split beside; a plain click is Enter/Space on the row
              // (an explicit open, so the composer takes the caret) or a pointer preview (VS Code's italic tab).
              if (intent === 'newTab' || intent === 'split')
                return ThreadListMessage.Selected({
                  threadId: thread.id,
                  title: thread.title,
                  newTab: intent === 'newTab',
                  ...(intent === 'newTab' ? { background: true } : { beside: true }),
                })
              return ThreadListMessage.Selected(
                payload.pointerType === ''
                  ? { threadId: thread.id, title: thread.title, newTab: false, focus: true }
                  : { threadId: thread.id, title: thread.title, newTab: false, preview: true },
              )
            })
            // A double-click keeps the thread open (the second click's preview open clears its preview flag).
            .on('dblclick', ThreadListMessage.Selected({ threadId: thread.id, title: thread.title, newTab: false }))
            .on('pointerdown', pointer =>
              pointer.button === 1
                ? ThreadListMessage.Selected({ threadId: thread.id, title: thread.title, newTab: true, background: true })
                : pressedRow(thread, pointer),
            )
            .on(
              'keydown',
              payload => {
                const { key, meta, ctrl, alt, shift } = payload
                const escape = closesOnEscape(thread.id, key)
                if (escape !== undefined) return escape
                if (key === 'Enter') {
                  const intent = Link.keyIntent(payload)
                  return intent === undefined
                    ? undefined
                    : ThreadListMessage.Selected({
                        threadId: thread.id,
                        title: thread.title,
                        newTab: intent === 'newTab',
                        ...(intent === 'newTab' ? { background: true, focus: true } : intent === 'split' ? { beside: true } : { focus: true }),
                      })
                }
                if (key === 'F2') return ThreadListMessage.BeganRename({ threadId: thread.id, title: thread.title })
                if (meta || ctrl || alt || shift) return undefined
                return treeMove(thread, key) ?? cursorMove(thread.id, key) ?? rowKey(thread, model.facts[thread.id], key)
              },
              { preventDefault: true },
            )
            .children(
              h.span.class(styles.lines).children(
                h.span.class(styles.line).children(
                  ...glyphOf(thread),
                  h.span
                    .class(classes(styles.title, truncate, titleTone(thread.id)))
                    .attr('data-part', 'row-title')
                    .attr('data-tip', thread.title)
                    .attr('data-tip-when', 'cut')
                    .children(thread.title),
                  ...Option.toArray(
                    Option.map(creator, (id: string) =>
                      h.span.attr('data-creator', id).attr('data-tip', `started by ${id}`).class(classes(styles.creator, truncate)).children(id),
                    ),
                  ),
                  // A thread another installation hosts says so beside its title: the word carries it, the colour does not.
                  ...(isRemoteThread(thread.id)
                    ? [
                        h.span
                          .attr('data-part', 'remote')
                          .attr('aria-label', 'On another installation')
                          .attr('data-tip', 'On another installation')
                          .class(styles.remote)
                          .children('Remote'),
                      ]
                    : []),
                  ...rowBadges(thread.id),
                  h.span
                    .class(styles.age)
                    .attr('data-tip', TextKit.timestamp({ at: thread.updatedAt }))
                    .children(TextKit.age({ now: model.now, at: thread.updatedAt, style: 'row' })),
                ),
                metaLine(thread),
              ),
            ),
        ]
      }

      /** `parent`: the opened row this one is drawn under, `depth` steps in. */
      const row = (thread: Thread, parent?: string, depth = 1) =>
        h.li
          .key(thread.id)
          .class(
            classes(
              rowClass,
              styles.row,
              stateOf(thread.id) === 'failed' ? styles.rowFailed : false,
              parent === undefined ? false : styles.nested,
              parent !== undefined && depth > 1 && styles.nestedDeeper,
              offline(thread.id) ? styles.rowOffline : false,
            ),
          )
          .attr('data-child-of', parent)
          .attr('data-active', thread.id === model.activeThreadId ? 'true' : 'false')
          .attr('data-open', model.menu === thread.id ? 'true' : 'false')
          .attr('data-thread', thread.id)
          .attr('id', `row-${thread.id}`)
          .on('keydown', ({ key }) => closesOnEscape(thread.id, key), { preventDefault: true })
          // A phone's long press asks for it too (the shell's `row-press.ts`): the row has no ⋯ there.
          .attr('data-press-menu', '')
          // A phone's swipe toward the start runs the row's Done (or Dismiss): `row-press.ts`'s `rowSwipe`.
          .attr('data-swipe-row', thread.archivedAt === null && model.renaming?.threadId !== thread.id && !model.selecting ? '' : undefined)
          // A right click opens the same menu, against the row's `⋯` (DSH's context menu). Archived rows in a batch keep
          // the browser's own menu: the row has nothing more to offer there.
          // Where its menu opened, readable as state: `x,y` at the pointer, absent when it hangs off the row's `⋯`.
          .attr('data-menu-point', rowMenuPoint(thread.id))
          .on(
            'contextmenu',
            ({ x, y }) => (model.renaming?.threadId === thread.id ? undefined : ThreadListMessage.ToggledRowMenu({ threadId: thread.id, at: { x, y } })),
            { preventDefault: true },
          )
          .children(
            // The row's own block is the hover target, not the item: the subagent lines a plugin draws under it
            // (`thread.row.children`) are other threads, and pointing at one opened this row's card (owner 2026-12-17).
            h.div
              .class(styles.rowMain)
              .attr('data-row-hover', thread.id)
              .on('mouseenter', ThreadListMessage.PointedRow({ thread: thread.id }))
              .on('mouseleave', ThreadListMessage.LeftRow({ thread: thread.id }))
              .children(
                // The batch's own control: a real checkbox, so a keyboard and a screen reader reach it, named by the row, and
                // inside a label so the whole square beside the title picks the row instead of the 22 px box alone.
                ...(model.selecting && model.renaming?.threadId !== thread.id && thread.archivedAt === null
                  ? [
                      h.label
                        .attr('data-pick', thread.id)
                        .class(styles.pickTarget)
                        .children(
                          h.input
                            .attr('type', 'checkbox')
                            .attr('id', `pick-${thread.id}`)
                            .class(styles.pick)
                            .attr('aria-label', `Select ${thread.title}`)
                            .checked(model.selected.includes(thread.id))
                            .on('click', ThreadListMessage.ToggledSelection({ threadId: thread.id })),
                        ),
                    ]
                  : []),
                ...rowBody(thread),
                ...(model.renaming?.threadId === thread.id
                  ? []
                  : [
                      // DSH's quick action on hover: Done in one press (Not done on a done row); the menu holds the rest.
                      ...(thread.archivedAt !== null
                        ? []
                        : stateOf(thread.id) === 'failed' && model.facts[thread.id]?.done !== true
                          ? [
                              h.button
                                .attr('type', 'button')
                                .attr('tabindex', thread.id === rover ? undefined : '-1')
                                .class(styles.dismiss)
                                .attr('data-row-dismiss', thread.id)
                                .attr('aria-label', `Dismiss: ${thread.title}`)
                                .attr('data-tip', 'Mark done')
                                .attr('data-swipe-action', 'Done')
                                .on('click', ThreadListMessage.MarkThread({ threadId: thread.id, mark: 'done' }))
                                .children('Dismiss'),
                            ]
                          : [
                              h.button
                                .attr('type', 'button')
                                .attr('tabindex', thread.id === rover ? undefined : '-1')
                                .class(classes(styles.rowActions, styles.quickDone))
                                .attr('data-row-done', thread.id)
                                .attr('aria-label', model.facts[thread.id]?.done === true ? `Not done: ${thread.title}` : `Done: ${thread.title}`)
                                .on(
                                  'click',
                                  ThreadListMessage.MarkThread({ threadId: thread.id, mark: model.facts[thread.id]?.done === true ? 'undone' : 'done' }),
                                )
                                .attr('data-tip', model.facts[thread.id]?.done === true ? 'Not done' : 'Done')
                                .attr('data-swipe-action', model.facts[thread.id]?.done === true ? 'Not done' : 'Done')
                                .children(h.span.class(iconMasks.circleCheck).attr('aria-hidden', 'true')),
                            ]),
                      // DSH's \"N subagents ⌄\": the threads this one delegated to, opened under the row.
                      ...(childCount(thread.id) === 0
                        ? []
                        : [
                            h.button
                              .attr('type', 'button')
                              .attr('tabindex', thread.id === rover ? undefined : '-1')
                              .class(styles.rowIcon)
                              .attr('data-row-children', thread.id)
                              .attr('aria-expanded', model.expandedParents.includes(thread.id) ? 'true' : 'false')
                              .attr(
                                'aria-label',
                                `${model.expandedParents.includes(thread.id) ? 'Hide' : 'Show'} ${childCount(thread.id)} subagent threads of ${thread.title}`,
                              )
                              .attr('data-tip', 'Subagents')
                              .on('click', ThreadListMessage.ToggledChildren({ threadId: thread.id }))
                              .children(
                                h.span
                                  .class(classes(iconMasks.chevronDown, model.expandedParents.includes(thread.id) ? styles.chevronUp : false))
                                  .attr('aria-hidden', 'true'),
                              ),
                          ]),
                      MenuTrigger(h, {
                        element: h.button
                          .attr('type', 'button')
                          .attr('id', `row-actions-${thread.id}`)
                          .attr('tabindex', thread.id === rover ? undefined : '-1')
                          .class(classes(styles.rowActions, styles.rowIcon))
                          .attr('aria-label', `Thread actions for ${thread.title}`)
                          .attr('data-tip', 'More actions')
                          .attr('data-row-actions', thread.id)
                          .ref(rowActionsRef(thread.id)),
                        props: { open: model.menu === thread.id, popupId: 'thread-row-menu' },
                        onPress: ThreadListMessage.ToggledRowMenu({ threadId: thread.id }),
                      }).children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
                    ]),
              ),
            // Its running subagents are the opened list's head (owner 2026-12-17): a closed chevron draws no child at all. A
            // sub-thread's chevron opens its own the same way (owner 2026-12-17: it flipped and drew nothing).
            ...(model.expandedParents.includes(thread.id) ? rowChildren(thread.id) : []),
          )

      const hitRow = (hit: ThreadSearchHit) =>
        h.li
          .key(hit.thread.id)
          .class(classes(rowClass, styles.row))
          .attr('data-active', hit.thread.id === model.activeThreadId ? 'true' : 'false')
          .children(
            h.button
              .ref(rowSelectRef(hit.thread.id))
              .attr('tabindex', hit.thread.id === rover ? '0' : '-1')
              .class(styles.hitSelect)
              .on('click', payload => {
                const intent = Link.intent(payload)
                return intent === 'newTab' || intent === 'split'
                  ? ThreadListMessage.Selected({
                      threadId: hit.thread.id,
                      title: hit.thread.title,
                      newTab: intent === 'newTab',
                      ...(intent === 'newTab' ? { background: true } : { beside: true }),
                    })
                  : ThreadListMessage.Selected({ threadId: hit.thread.id, title: hit.thread.title, newTab: false })
              })
              .on('pointerdown', pointer =>
                pointer.button === 1
                  ? ThreadListMessage.Selected({ threadId: hit.thread.id, title: hit.thread.title, newTab: true, background: true })
                  : undefined,
              )
              .on(
                'keydown',
                payload => {
                  const { key, meta, ctrl, alt, shift } = payload
                  if (key === 'Enter') {
                    const intent = Link.keyIntent(payload)
                    return intent === undefined
                      ? undefined
                      : ThreadListMessage.Selected({
                          threadId: hit.thread.id,
                          title: hit.thread.title,
                          newTab: intent === 'newTab',
                          ...(intent === 'newTab' ? { background: true, focus: true } : intent === 'split' ? { beside: true } : { focus: true }),
                        })
                  }
                  if (meta || ctrl || alt || shift) return undefined
                  return cursorMove(hit.thread.id, key)
                },
                { preventDefault: true },
              )
              .children(
                h.span.class(styles.hitTitleRow).children(
                  h.span.class(classes(styles.title, truncate)).children(hit.thread.title),
                  h.span
                    .class(styles.age)
                    .attr('data-tip', TextKit.timestamp({ at: hit.thread.updatedAt }))
                    .children(TextKit.age({ now: model.now, at: hit.thread.updatedAt, style: 'row' })),
                ),
                h.span.class(classes(styles.snippet, truncate)).children(hit.snippet),
              ),
          )

      /** The section a row sits in, by `threads.counts`' rules, with the live state a run moved it to since. */
      const sectionOf = (thread: Thread): Section =>
        ThreadSections.sectionOf({
          archived: thread.archivedAt !== null,
          state: stateOf(thread.id),
          facts: model.facts[thread.id] ?? unreadPlacement(model, thread),
        })

      /** The subagents drawn under a row while it is opened: running first, then the latest, `web.subagentsShown` of them. */
      const shownChildren = (threadId: string) => model.childPages[threadId]?.shown ?? model.subagentsShown
      const expandedChildren = (thread: Thread) =>
        model.expandedParents.includes(thread.id) ? visibleNestedOf(thread.id).slice(0, shownChildren(thread.id)) : []
      const hidesChildren = (thread: Thread) =>
        model.expandedParents.includes(thread.id) &&
        (visibleNestedOf(thread.id).length > shownChildren(thread.id) ||
          (model.finishedShown.includes(thread.id) && (model.childPages[thread.id]?.next ?? null) !== null))
      const holdsFinished = (thread: Thread) => model.expandedParents.includes(thread.id) && finishedCount(thread.id) > 0

      /** Opens or folds an opened row's finished subagents, after its running ones. */
      const finishedChildren = (thread: Thread, depth: number) => {
        const open = model.finishedShown.includes(thread.id)
        return h.li
          .key(`finished-${thread.id}`)
          .class(classes(styles.nested, depth > 0 && styles.nestedDeeper))
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(styles.childrenMore, phoneTargets))
              .attr('data-row-children-finished', thread.id)
              .attr('aria-expanded', open ? 'true' : 'false')
              .on('click', ThreadListMessage.ToggledFinishedChildren({ threadId: thread.id }))
              .children(open ? 'Hide finished' : `Show ${finishedCount(thread.id)} finished`),
          )
      }

      /** Show more under an opened row's last drawn subagent, while some are left. */
      const moreChildren = (thread: Thread, depth: number) =>
        h.li
          .key(`more-${thread.id}`)
          .class(classes(styles.nested, depth > 0 && styles.nestedDeeper))
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(styles.childrenMore, phoneTargets))
              .attr('data-row-children-more', thread.id)
              .attr('aria-busy', model.childPages[thread.id]?.loading === true ? 'true' : undefined)
              .on('click', ThreadListMessage.ShowMoreChildren({ threadId: thread.id }))
              .children('Show more'),
          )

      /**
       * A row, then (opened) the subagents it delegated to, each with its own opened ones, one step further in per level,
       * and Show more after a level that holds some back.
       */
      const openedTree = (
        thread: Thread,
        parent?: string,
        depth = 0,
      ): ReadonlyArray<{
        readonly thread: Thread
        readonly parent: string | undefined
        readonly depth: number
        readonly line: 'row' | 'finished' | 'more'
      }> => {
        const children = expandedChildren(thread)
        const running = children.filter(child => busy(child.id))
        const finished = children.filter(child => !busy(child.id))
        return [
          { thread, parent, depth, line: 'row' },
          ...running.flatMap(child => openedTree(child, thread.id, depth + 1)),
          ...(holdsFinished(thread) ? [{ thread, parent, depth, line: 'finished' as const }] : []),
          ...finished.flatMap(child => openedTree(child, thread.id, depth + 1)),
          ...(hidesChildren(thread) ? [{ thread, parent, depth, line: 'more' as const }] : []),
        ]
      }

      const withChildren = (thread: Thread) =>
        openedTree(thread).map(entry =>
          entry.line === 'more'
            ? moreChildren(entry.thread, entry.depth)
            : entry.line === 'finished'
              ? finishedChildren(entry.thread, entry.depth)
              : row(entry.thread, entry.parent, entry.depth),
        )

      /**
       * A group's threads in the order it draws them: the ones a run works on first. Every row of the Active section is
       * active, also one whose turn began before this page read `agent.events`, so that section is in the stable order alone.
       */
      const inOrder = (threads: ReadonlyArray<Thread>, section?: Section) =>
        section === 'active' ? ThreadRow.orderActive(threads, model.sort) : activeFirst(threads, model.activity, model.sort)

      /** A group's rows in the order it draws them, each opened row before its subagents. */
      const rowsIn = (threads: ReadonlyArray<Thread>, section?: Section) =>
        inOrder(threads, section).flatMap(thread => openedTree(thread).flatMap(entry => (entry.line === 'row' ? [entry.thread] : [])))

      /** Where a row belongs outside the sections (`threads.counts`' rules): under its loaded parent, its missing parent's group, or a draft. */
      const placeOf = (thread: Thread) =>
        ThreadSections.placeOf({
          facts: model.facts[thread.id],
          listed: parent => loadedIds.has(parent),
          emptyMarked: model.empty.includes(thread.id),
          open: openIds.includes(thread.id),
          archived: thread.archivedAt !== null,
        })

      /**
       * DSH's groups below the sections: the subagents whose parent the list has not loaded (\"Parent thread 6065bf1e (9)\")
       * and the threads nothing was ever sent in (\"Empty drafts (4)\"). Folded until opened; Archive all clears one.
       */
      const extraGroup = (key: string, title: string, threads: ReadonlyArray<Thread>) => {
        const foldKey = `extra:${key}`
        const open = model.collapsed.includes(foldKey)
        const archivable = threads.filter(thread => thread.archivedAt === null).map(thread => thread.id)
        return h.li
          .key(foldKey)
          .class(styles.group)
          .attr('data-extra-group', key)
          .children(
            h.div.class(styles.extraGroup).children(
              h.button
                .attr('type', 'button')
                .class(classes(styles.groupHeader, styles.extraTitle))
                .attr('aria-expanded', open ? 'true' : 'false')
                .on('click', ThreadListMessage.ToggledProject({ project: foldKey }))
                .children(
                  h.span.class(classes(styles.groupLabel, truncate)).children(title),
                  h.span.class(styles.groupCount).children(String(threads.length)),
                  h.span.class(classes(iconMasks.chevron, open ? styles.groupChevronOpen : false)).attr('aria-hidden', 'true'),
                ),
              ...(archivable.length === 0
                ? []
                : [
                    h.button
                      .attr('type', 'button')
                      .class(styles.rowIcon)
                      .attr('data-archive-group', key)
                      .attr('aria-label', `Archive all ${threads.length}: ${title}`)
                      .attr('data-tip', 'Archive all')
                      .on('click', ThreadListMessage.ArchiveGroup({ threadIds: archivable }))
                      .children(h.span.class(iconMasks.archive).attr('aria-hidden', 'true')),
                  ]),
            ),
            ...(open ? [h.ul.class(styles.threads).children(...threads.map(thread => row(thread)))] : []),
          )
      }

      const extraLists = (threads: ReadonlyArray<Thread>) => {
        const orphans = new Map<string, Array<Thread>>()
        for (const thread of threads)
          if (placeOf(thread) === 'orphan') {
            const parent = model.facts[thread.id]?.parent ?? ''
            orphans.set(parent, [...(orphans.get(parent) ?? []), thread])
          }
        const drafts = threads.filter(thread => placeOf(thread) === 'draft')
        return [
          ...[...orphans].map(([parent, children]) => ({ key: `parent:${parent}`, title: `Parent thread ${parent.slice(0, 8)}`, threads: children })),
          ...(drafts.length === 0 ? [] : [{ key: 'drafts', title: 'Empty drafts', threads: drafts }]),
        ]
      }

      /** Whether a section is folded: Done and Archived start folded, a press flips either way. */
      const sectionCollapsed = (section: Section) => sectionFolded(model, section)

      const stateSection = (section: Section, threads: ReadonlyArray<Thread>, count: number) => {
        const key = `section:${section}`
        const collapsed = sectionCollapsed(section)
        return h.li
          .key(key)
          .class(styles.group)
          .attr('data-section', section)
          .children(
            h.button
              .attr('type', 'button')
              .attr('id', `section-${section}`)
              .ref(sectionHeaderRef(section))
              .class(classes(styles.groupHeader, styles.sectionHeader))
              .attr('aria-expanded', collapsed ? 'false' : 'true')
              .attr('aria-controls', `section-rows-${section}`)
              .on('click', ThreadListMessage.ToggledProject({ project: key }))
              .children(
                h.span.class(classes(styles.groupLabel, truncate)).children(sectionTitles[section]),
                h.span.class(styles.groupCount).attr('data-part', 'section-count').children(String(count)),
                h.span.class(classes(iconMasks.chevron, collapsed ? false : styles.groupChevronOpen)).attr('aria-hidden', 'true'),
              ),
            ...(collapsed
              ? []
              : [
                  h.ul
                    .attr('id', `section-rows-${section}`)
                    .class(styles.threads)
                    .children(...inOrder(threads, section).flatMap(withChildren)),
                ]),
          )
      }

      /**
       * t3code's project header: the folder, its count, then a new thread in it and (for a folder) Remove from the list.
       * The actions sit beside the toggle, never inside it, and show on hover or focus; a touch screen always shows them.
       */
      const projectActions = (group: ThreadProjectGroup) =>
        h.span.class(styles.projectActions).children(
          !!model.startsThreads &&
            h.button
              .attr('type', 'button')
              .class(styles.rowIcon)
              .attr('data-project-new', group.key === '' ? 'none' : group.key)
              .attr('aria-label', group.key === '' ? 'New thread' : `New thread in ${group.label}`)
              .attr('data-tip', group.key === '' ? 'New thread' : `New thread in ${group.label}`)
              .on('click', group.key === '' ? ThreadListMessage.StartedNew() : ThreadListMessage.StartedIn({ project: group.key }))
              .children(h.span.class(iconMasks.compose).attr('aria-hidden', 'true')),
          !(group.key === '' || !model.known.includes(group.key)) &&
            h.button
              .attr('type', 'button')
              .class(styles.rowIcon)
              .attr('data-project-remove', group.key)
              .attr('aria-label', `Remove ${group.label} from the list`)
              .attr('data-tip', 'Remove from the list')
              .on('click', ThreadListMessage.RemovedProject({ project: group.key }))
              .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
        )

      const projectSection = (group: ThreadProjectGroup) => {
        const key = group.key === '' ? 'none' : group.key
        return h.li
          .key(`project:${group.key}`)
          .class(styles.group)
          .attr('data-project', key)
          .children(
            h.div.class(classes(rowClass, styles.projectHead)).children(
              h.button
                .attr('type', 'button')
                .attr('id', `project-${key}`)
                .class(styles.groupHeader)
                .attr('aria-expanded', group.collapsed ? 'false' : 'true')
                .attr('aria-controls', `project-rows-${key}`)
                .on('click', ThreadListMessage.ToggledProject({ project: group.key }))
                .children(
                  h.span.class(classes(iconMasks.chevron, group.collapsed ? false : styles.groupChevronOpen)).attr('aria-hidden', 'true'),
                  h.span
                    .class(classes(styles.groupLabel, truncate))
                    .attr('data-tip', group.key === '' ? undefined : group.key)
                    .children(group.label),
                  h.span.class(styles.groupCount).children(String(group.threads.length)),
                ),
              projectActions(group),
            ),
            ...(group.collapsed
              ? []
              : [
                  h.ul
                    .attr('id', `project-rows-${key}`)
                    .class(styles.threads)
                    .children(...inOrder(group.threads).flatMap(withChildren)),
                ]),
          )
      }

      /** When an offline machine last answered (Tailscale's "Last seen"): never "just now", which an offline one is not. */
      const lastAnswered = (at: number) => {
        const age = TextKit.age({ now: model.now, at, style: 'row' })
        return age === 'now' ? '<1m ago' : `${age} ago`
      }

      /** One machine's group (Tailscale's Machines): its name, `offline` in words when its link is down, its rows. */
      const hostSection = (group: ThreadProjectGroup) => {
        const host = group.key.slice('host:'.length)
        const down = hostDown(host)
        const seen = model.hosts[host]?.lastSeenAt ?? null
        return h.li
          .key(group.key)
          .class(styles.group)
          .attr('data-host', host === '' ? 'here' : host)
          .children(
            h.div.class(classes(rowClass, styles.projectHead)).children(
              h.button
                .attr('type', 'button')
                .attr('id', `host-${host === '' ? 'here' : host}`)
                .class(styles.groupHeader)
                .attr('aria-expanded', group.collapsed ? 'false' : 'true')
                .attr('aria-controls', `host-rows-${host === '' ? 'here' : host}`)
                .on('click', ThreadListMessage.ToggledProject({ project: group.key }))
                .children(
                  h.span.class(classes(iconMasks.chevron, group.collapsed ? false : styles.groupChevronOpen)).attr('aria-hidden', 'true'),
                  h.span.class(iconMasks.monitor).attr('aria-hidden', 'true'),
                  h.span.class(classes(styles.groupLabel, truncate)).children(group.label),
                  // Tailscale's Machines dot: green while its link answers, grey once it stopped; the word says it too.
                  ...(host === '' ? [] : [h.span.class(classes(styles.hostDot, down ? styles.hostDotDown : styles.hostDotUp)).attr('aria-hidden', 'true')]),
                  ...(down
                    ? [
                        h.span
                          .class(styles.hostOffline)
                          .attr('data-part', 'host-offline')
                          .attr('data-tip', seen === null ? undefined : `Last answered ${TextKit.timestamp({ at: seen })}`)
                          .children(seen === null ? 'offline' : `offline · last answered ${lastAnswered(seen)}`),
                      ]
                    : []),
                  h.span.class(styles.hostCount).children(String(group.threads.length)),
                ),
            ),
            ...(group.collapsed
              ? []
              : [
                  h.ul
                    .attr('id', `host-rows-${host === '' ? 'here' : host}`)
                    .class(styles.threads)
                    .children(...inOrder(group.threads).flatMap(withChildren)),
                ]),
          )
      }

      /** What the plain list draws: its sections or project groups, and the groups below them. */
      const listing = () => {
        const drawn = ThreadRow.drawnThreads(model.threads, model.filter, unreadOf(model.facts))
        // Working and Done read the rows' facts: the presets DSH adds over the plain page.
        const threads =
          model.filter === 'working'
            ? drawn.filter(thread => stateOf(thread.id) === 'working' || stateOf(thread.id) === 'waiting')
            : model.filter === 'done'
              ? drawn.filter(thread => model.facts[thread.id]?.done === true || model.facts[thread.id]?.settled === true)
              : drawn
        const ordered = ThreadRow.orderThreads(threads, model.sort).filter(thread => placeOf(thread) === 'row')
        // Every thread's count when the list shows every thread (DSH's \"Done 295\" over rows that are not loaded), else the
        // rows drawn: a search or a preset narrows them, and a count of every thread would not be theirs.
        const counted = model.filter === 'all' && model.counts !== null ? model.counts : null
        const insideOf = (section: Section) => ordered.filter(thread => sectionOf(thread) === section)
        // `threads.counts` places every thread by the same rules (`thread-sections.ts`). Never below the rows drawn: a count
        // read a moment before a turn started must not hide the row it now holds.
        const countOf = (section: Section, inside: number): number =>
          counted === null || section === 'archived' ? inside : Math.max(inside, counted.sections[section])
        return {
          sections: !model.factsRead
            ? []
            : ThreadSections.order.flatMap(section => {
                const roots = insideOf(section)
                // A running subagent at any depth joins Active (owner 2026-12-20), or Needs you when it waits on the owner.
                const subagents = subagentRows
                  .map(entry => entry.thread)
                  .filter(thread => (sectionOf(thread) === 'needs-you' ? 'needs-you' : 'active') === section)
                const inside = [...roots, ...subagents]
                const count = countOf(section, roots.length) + subagents.length
                return count === 0 ? [] : [{ section, inside, count }]
              }),
          groups:
            model.group === 'state' || model.group === 'none'
              ? []
              : model.group === 'host'
                ? ThreadRow.hostGroups(
                    threads.filter(thread => placeOf(thread) === 'row'),
                    model.collapsed,
                    model.sort,
                  )
                : ThreadRow.projectGroups(
                    threads.filter(thread => placeOf(thread) === 'row'),
                    model.collapsed,
                    model.sort,
                    // Known folders without a thread yet keep their header (and its +) on the plain list only.
                    model.filter === 'all' && model.project === ''
                      ? model.known.filter(path => model.layoutProjects === null || model.layoutProjects.includes(path))
                      : [],
                  ),
          flat: model.group === 'none' ? ordered : [],
          extras: extraLists(threads),
        }
      }

      const searchActive = model.query.trim() !== ''
      const listed = listing()
      /** Every row's id in the order the list draws it, folded groups left out: what J/K and the arrows walk. */
      const order: ReadonlyArray<string> = searchActive
        ? model.hits.map(hit => hit.thread.id)
        : [
            ...(model.group === 'state'
              ? listed.sections.filter(entry => !sectionCollapsed(entry.section)).flatMap(entry => rowsIn(entry.inside, entry.section))
              : model.group === 'none'
                ? rowsIn(listed.flat)
                : listed.groups.filter(group => !group.collapsed).flatMap(group => rowsIn(group.threads))),
            ...listed.extras.filter(extra => model.collapsed.includes(`extra:${extra.key}`)).flatMap(extra => extra.threads),
          ].map(thread => thread.id)
      // The dock's list is what Alt+↑/↓ walk (`page.thread.next`); the phone landing's short list is not.
      if (!model.compact) threadOrderChannel.publish(order)
      // One pin concept: every known row's pin reaches the shell, which keeps its open thread tabs on the same state.
      threadPinsChannel.publish(
        Object.fromEntries(
          model.threads.flatMap(thread => {
            const facts = model.facts[thread.id]
            return facts === undefined ? [] : [[thread.id, facts.pinned] as const]
          }),
        ),
      )
      const rover = ListKeys.rovingRow(order, model.cursor, model.activeThreadId) ?? ''
      /** Right expands a row's subagent threads (then steps into the first), Left folds them or goes back to the parent. */
      const treeMove = (thread: Thread, key: string) => {
        if (key !== 'ArrowRight' && key !== 'ArrowLeft') return undefined
        const children = visibleNestedOf(thread.id)
        const expanded = model.expandedParents.includes(thread.id)
        if (key === 'ArrowRight') {
          if (childCount(thread.id) === 0) return undefined
          if (!expanded) return ThreadListMessage.ToggledChildren({ threadId: thread.id })
          const first = children[0]?.id
          return first !== undefined && order.includes(first) ? ThreadListMessage.MovedCursor({ threadId: first }) : undefined
        }
        if (expanded && childCount(thread.id) > 0) return ThreadListMessage.ToggledChildren({ threadId: thread.id })
        const parent = model.facts[thread.id]?.parent ?? null
        return parent !== null && order.includes(parent) ? ThreadListMessage.MovedCursor({ threadId: parent }) : undefined
      }
      const cursorMove = (threadId: string, key: string) => {
        const target = cursorTarget(order, threadId, key)
        return target === undefined || target === threadId ? undefined : ThreadListMessage.MovedCursor({ threadId: target })
      }

      const listView = () => {
        if (searchActive)
          return model.hits.length === 0
            ? h.div.attr('id', 'threads-empty-block').children(
                h.p
                  .attr('id', 'threads-empty')
                  .class(styles.empty)
                  .children(model.searching ? 'Searching…' : 'No threads found.'),
                // The search found nothing: the one next action is to drop the query and see every thread again.
                ...(model.searching
                  ? []
                  : [
                      Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ClearedQuery() })
                        .attr('id', 'threads-clear-search')
                        .class(buttonClasses.primarySm)
                        .children('Clear search'),
                    ]),
              )
            : h.ul
                .attr('id', 'threads')
                .class(styles.groups)
                .attr('role', 'list')
                .attr('aria-label', 'Search results')
                .children(...model.hits.map(hitRow))
        const stateUnread = model.group === 'state' && !model.factsRead && listed.sections.length === 0
        const sectionItems = () => {
          if (stateUnread)
            return [
              // The facts are not read yet: a quiet skeleton holds the sections' place (S2/S3), never "Loading…"
              // beside a row that may be waiting on the person.
              h.li
                .key('threads-facts-loading')
                .children(PanelParts.loading(h, { label: 'Reading what each thread is doing', rows: 3, marker: 'data-threads-loading' })),
            ]
          if (model.group === 'state') return listed.sections.map(entry => stateSection(entry.section, entry.inside, entry.count))
          if (model.group === 'none') return inOrder(listed.flat).flatMap(withChildren)
          return listed.groups.map(group => (model.group === 'host' ? hostSection(group) : projectSection(group)))
        }
        return h.ul
          .attr('id', 'threads')
          .class(styles.groups)
          .attr('role', 'list')
          .attr('aria-label', 'Threads')
          .children(
            ...sectionItems(),
            ...listed.extras.map(extra => extraGroup(extra.key, extra.title, extra.threads)),
            ...(model.next === null || stateUnread
              ? []
              : !model.lastPage.some(id => drawnRows(model).has(id))
                ? [
                    // The last page drew nothing (its rows sit under a folded section or group): newest first, so the
                    // pages after it would not either, and reaching the end must not read them one after another.
                    h.li.key(`threads-older:${model.next}`).children(
                      h.button
                        .attr('type', 'button')
                        .attr('id', 'threads-older')
                        .class(classes(styles.childrenMore, phoneTargets))
                        .attr('aria-busy', model.loadingMore ? 'true' : undefined)
                        .on('click', ThreadListMessage.ReachedEnd())
                        .children('Show older'),
                    ),
                  ]
                : [
                    // Keyed by the cursor: each page mounts a fresh observer, which reports at once while the end is still in reach.
                    h.li
                      .key(`threads-more:${model.next}`)
                      .attr('id', 'threads-more')
                      .class(styles.sentinel)
                      .attr('aria-hidden', 'true')
                      .onMount(reachEnd)
                      .children(h.span.children(model.slowMore ? 'Loading…' : ''), h.span.class(srOnly).children('Load more threads')),
                  ]),
          )
      }

      /**
       * A phone's three cards over the list (visual council round 7): what waits on the person, what works, what is
       * done, each a count that takes the list to its section. Slack's Home leads with such cards; the sections stay the
       * list, so a 200-thread list keeps its density under them.
       */
      const summaryView = () => {
        if (model.compact || model.group !== 'state' || searchActive || !model.factsRead) return null
        const countIn = (section: Section) => listed.sections.find(entry => entry.section === section)?.count ?? 0
        // A card for a section with nothing in it is dead weight (visual council round 8): only the counts that hold some.
        const card = (section: 'needs-you' | 'active' | 'done', label: string) => {
          const count = countIn(section)
          if (count === 0) return null
          return h.button
            .key(`summary-${section}`)
            .attr('type', 'button')
            .class(styles.summaryCard)
            .attr('data-summary', section)
            .attr('data-count', String(count))
            .attr('aria-label', `${label}: ${count}`)
            .on('click', ThreadListMessage.JumpedToSection({ section }))
            .children(h.span.class(styles.summaryCount).children(String(count)), h.span.class(styles.summaryLabel).children(label))
        }
        const cards = [card('needs-you', 'Needs you'), card('active', 'Working'), card('done', 'Done')]
        // One card only repeats the section heading under it: the cards earn their row when they compare two places.
        if (cards.filter(each => each !== null).length < 2) return null
        return h.nav
          .attr('aria-label', 'Threads at a glance')
          .class(styles.summary)
          .children(...cards)
      }

      /** The bar the mode adds: how many rows the batch holds, and the one button that runs it. */
      const selectionBar = () =>
        model.selecting
          ? [
              h.div
                .attr('id', 'selection-bar')
                .class(styles.selectionBar)
                .children(
                  h.span
                    .attr('id', 'selection-count')
                    .class(styles.selectionCount)
                    .children(model.selected.length === 0 ? 'Select threads to archive' : `${model.selected.length} selected`),
                  Button(h, { props: { type: 'button', disabled: model.selected.length === 0 }, onPress: ThreadListMessage.ArchiveSelected() })
                    .attr('id', 'archive-selected')
                    .class(buttonClasses.primarySm)
                    .children('Archive selected'),
                  // The mode is entered from the filters popover (Select threads) and left here.
                  Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ToggledSelecting() })
                    .attr('id', 'thread-select')
                    .attr('aria-pressed', 'true')
                    .class(buttonClasses.ghostSm)
                    .children('Done'),
                ),
            ]
          : []

      /**
       * The notice a finished batch leaves: what changed, then Undo for the rows that did, and Dismiss. It has no timer
       * of its own, because a batch is several receipts and one toast with one Undo would lose the rest.
       */
      const batchView = () => {
        const batch = model.batch
        if (batch === null) return []
        return [
          h.div
            .attr('id', 'batch-notice')
            .class(styles.batchNotice)
            .attr('role', 'status')
            .attr('aria-live', 'polite')
            .children(
              h.span.attr('id', 'batch-message').class(styles.batchMessage).children(batch.message),
              ...(batch.undo.length === 0
                ? []
                : [
                    Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.UndoSelected() })
                      .attr('id', 'batch-undo')
                      .class(buttonClasses.ghostSm)
                      .children('Undo'),
                  ]),
              Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.DismissedBatch() })
                .attr('id', 'batch-dismiss')
                .class(buttonClasses.ghostSm)
                .children('Dismiss'),
            ),
        ]
      }

      /** No toast, nothing drawn: an empty `#toast` box would still take a corner over the list. */
      const toastView = () => {
        const toast = model.toast
        if (toast === null) return []
        return [
          h.div
            .attr('id', 'toast')
            .class(styles.toast)
            .attr('role', 'status')
            .attr('aria-live', 'polite')
            .attr('aria-atomic', 'true')
            .children(
              h.span.class(styles.toastMessage).children(toast.message),
              toast.unarchive === undefined
                ? Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.DismissedToast() })
                    .attr('id', 'toast-dismiss')
                    .class(buttonClasses.ghostSm)
                    .children('Dismiss')
                : Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.UndoArchive({ threadId: toast.unarchive }) })
                    .attr('id', 'toast-undo')
                    .class(buttonClasses.ghostSm)
                    .children('Undo'),
            ),
        ]
      }

      // What an item another plugin put in the list asks the page for: a command or a panel, passed on.
      const passOn = (event: IslandEvents) =>
        event._tag === 'RunCommand' || event._tag === 'OpenPanel' ? ThreadListMessage.SectionAsked({ event }) : undefined
      /** What other plugins put under the list in its dock (`sidebar.sections`); the phone's landing draws only the rows. */
      const sidebarSections = () =>
        model.compact || pageSlots.ordered('sidebar.sections', {}).length === 0
          ? []
          : [
              h.div.class(styles.sidebarSlot).children(
                ...slotItems(h, {
                  slot: 'sidebar.sections',
                  params: {},
                  key: 'sidebar',
                  onEmit: passOn,
                }),
              ),
            ]

      /**
       * What other plugins draw over the list and under its rows (`threads.list-head`, `threads.list-foot`): each item
       * gets the list's project (`''` for every project) and follows its preset through `ListUrl`. The phone's
       * landing keeps its short list. A head drawn for a picked project names it, so the picker and Add project step aside.
       */
      const listSlot = (slot: string) => (model.compact ? [] : slotItems(h, { slot, params: { project: model.project }, key: slot, onEmit: passOn }))
      const headItems = listSlot('threads.list-head')
      const headNamesProject = headItems.length > 0 && model.project !== ''

      const sections = sidebarSections()
      const card = rowCard()
      const list = h.div
        .attr('id', 'thread-list')
        .class(sections.length === 0 ? styles.list : styles.listShrinks)
        .children(
          ...headItems,
          h.div.class(styles.searchBox).children(
            h.span.class(styles.searchIcon).children(h.span.class(iconMasks.search).attr('aria-hidden', 'true')),
            h.input
              .attr('id', 'thread-search')
              .class(styles.search)
              .attr('type', 'search')
              .attr('data-page-search', '')
              .attr('aria-label', 'Search threads')
              .attr('placeholder', 'Search')
              .value(model.query)
              .on('input', ({ value }) => ThreadListMessage.TypedQuery({ value }))
              .on(
                'keydown',
                ({ key }) =>
                  key === 'Escape'
                    ? ThreadListMessage.ClearedQuery()
                    : key === 'ArrowDown' && order[0] !== undefined
                      ? ThreadListMessage.MovedCursor({ threadId: order[0] })
                      : undefined,
                { preventDefault: true },
              ),
          ),
          // DSH's toolbar: the project picker, then the filters popover (presets with counts, the list's order and
          // grouping, Select threads). The compact landing leaves both to the dock's own list: the rows are what it is for.
          !model.compact &&
            h.div.class(styles.toolbar).children(...(headNamesProject || model.scoped !== null ? [] : [projectPicker(), addProject()]), filtersMenu()),
          model.error === ''
            ? h.p.attr('id', 'thread-list-error').children('')
            : h.p.attr('id', 'thread-list-error').class(inlineError).attr('role', 'alert').children(model.error),
          ...selectionBar(),
          ...batchView(),
          summaryView(),
          listView(),
          ...listSlot('threads.list-foot'),
          rowMenu(),
          ...(card === null ? [] : [card]),
          ...toastView(),
        )
      return h.div
        .attr('id', 'thread-list-island')
        .attr('data-threads-panel', model.compact ? undefined : '')
        .class(classes(styles.host, phoneTargets))
        .onMount(RowPrefetch())
        .children(list, ...sections)
    },
  })

export const ThreadListNoDeps = makeThreadList(false)

/** The phone's landing: the same list without the dock's toolbar. */
export const ThreadListLandingNoDeps = makeThreadList(true)

/** The Commands the list runs, provided by the island at mount: they read through the page's connection. */
const commandLayers = [
  LoadThreadsPage.layer,
  MarkThread.layer,
  MarkAllRead.layer,
  CopyLink.layer,
  SearchThreads.layer,
  ArchiveThread.layer,
  UnarchiveThread.layer,
  PurgeThread.layer,
  AskPurge.layer.pipe(Layer.provide(PageDialog.layer)),
  ArchiveSelected.layer,
  UndoSelected.layer,
  RenameThread.layer,
  RemoveProject.layer,
  ForkThread.layer,
  ExpireToast.layer,
  ReadClock.layer,
  WaitSlowMore.layer,
  LoadChildren.layer,
] as const

export const ThreadList = ThreadListNoDeps.pipe(Component.provide(commandLayers))

export const ThreadListLanding = ThreadListLandingNoDeps.pipe(Component.provide(commandLayers))

/** The list's own address-bar state (`p.threads.*`), for a view or a test that reads what the list wrote. */
export { ListUrl } from './list-url.ts'

/** How a row reads (its creator, its project group): the browser tests check the labels against it. */
export { ThreadRow }

/** The threads plugin's `threads` panel (`ui-metadata.ts`): the list in a dock or a tab. */
export default { component: ThreadList, events: IslandEvents } satisfies IslandModule
