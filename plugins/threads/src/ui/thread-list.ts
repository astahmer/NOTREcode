import { Command, Component, Mount, Subscription } from '@effect/ui'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { KeyboardList } from '@notrecode/web-plugin/keyboard-list'
import { Link } from '@notrecode/web-plugin/link'
import { listHands } from '@notrecode/web-plugin/list-hands'
import { ListKeys } from '@notrecode/web-plugin/list-keys'
import { Counts, Facts, FactsRead, HostLink, ThreadListMessage, ThreadRunState } from './thread-list-messages.ts'
import { DoneCheck } from './done-check.ts'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import { Button, MenuTrigger } from '@effect/ui-kit'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import {
  type StartedByCreator,
  Thread,
  ThreadSearchHit,
  threadsArchive,
  threadsFork,
  threadsList,
  threadsMany,
  threadsPurge,
  threadsRename,
  threadsSearch,
  threadsUnarchive,
  threadsWatch,
} from '../contracts.ts'
import { Array, Clock, Duration, Effect, Layer, Match, Option, Queue, Record, Schema, Stream } from 'effect'
import { classes, inlineError, menuSheet, phoneTargets, popupHeight, srOnly, truncate } from '@notrecode/web-plugin/design'
import { boardLane } from '@notrecode/web-plugin/board-lane'
import { phoneLookHooks } from '@notrecode/web-plugin/phone-look'
import { KeepListPlace, phoneListOrder } from '@notrecode/web-plugin/phone-list'
import { css } from '@notrecode/design/css'
import { shapeGlyph, ThreadGlyph, type ThreadShape } from './thread-glyph.ts'
import { shellChannel, threadOrderChannel, threadPinsChannel } from '@notrecode/web-plugin/shell-channel'
import { PendingGuess, type ThreadGuessEvent, ThreadGuesses } from '@notrecode/web-plugin/thread-guesses'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { pageOperations, pageSlots, pageTurns } from '@notrecode/web-plugin/page-sources'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { IslandEvents, IslandParams, type IslandModule, makeRowKey, threadIdOfRowKey } from '@notrecode/web-plugin'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Ui } from '@notrecode/web-plugin/parts'
import { providerIcon, routeIcons } from '@notrecode/web-plugin/provider-icon'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { HoverIntent, hoverIntent } from '@notrecode/web-plugin/hover-intent'
import { HoveredRow } from '@notrecode/web-plugin/hovered-row'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { composerRequests } from '@notrecode/web-plugin/composer-requests'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { toasts } from '@notrecode/web-plugin/toast'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { pageScope, scopedProject } from '@notrecode/web-plugin/scoped-project'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { readSettings } from '@notrecode/web-plugin/setting-reads'
import { ThreadSort } from '../thread-sort.ts'
import {
  layoutChanges,
  layoutUrl,
  ListScope,
  ListUrl,
  type ListUrlState,
  ListViews,
  RememberListViews,
  SavedView,
  SortChoice,
  sortOrder,
  ThreadFilter,
  ThreadGroup,
  ThreadLayout,
} from './list-url.ts'
import { type BoardMove, StateGroup, ThreadBoard } from './thread-board.ts'
import { type FolderCarry, type FolderGroup, FolderTree } from './folder-tree.ts'
import { FolderCommands } from './folder-commands.ts'
import { FolderPlacement, FolderRules, maxFolderName, ThreadFolder } from '../folder-rules.ts'
import { readListFolds, RememberListFolds } from './list-folds.ts'
import { LastArchived, LastSections, readLastSections, rememberLastSections } from './last-sections.ts'
import { DisplayChoice, DisplayOption, InstallationDisplay, readDisplayChoice, RememberListDisplay, resolveListDisplay } from './list-display.ts'
import { RunningGroup, RunningShows } from './running-group.ts'
import { ProjectMark } from './project-mark.ts'
import { ThreadFeed, ThreadFeedState } from '@notrecode/runtime-contracts/thread-feed'
import { UrlSearch } from './search-writer.ts'
import { viewer } from '@notrecode/web-plugin/viewer'
import { type CreatorNaming, ThreadRow, type ThreadProjectGroup } from './thread-list-helpers.ts'
import { RowUsage, rowCardLines } from './thread-row-card.ts'
import { projectNames } from './project-names.ts'
import { projectDragData, projectDragSource } from '@notrecode/web-plugin/project-drag'
import { maxActiveSubagents, reviewWait, reviewWaitWords, type ThreadSection, ThreadSections } from '../thread-sections.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { SlotWords } from '@notrecode/runs/slot-place'
import { prefetchThreadPanel } from './thread-prefetch.ts'
import { agentShortName, modelShortName } from '@notrecode/web-plugin/model-short-name'
import { CreatorFace, creatorFace, readCreators } from './row-creator.ts'
import { keepRowFocus } from './row-focus.ts'
import { clearGeneratingTitle, generateThreadTitle, generatingTitleChanges, generatingTitleIds, titleOutcomeToast } from './title-generation.ts'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { type BandStep, DragBand } from './drag-select.ts'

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

/** A row's optimistic mark while `threads.mark` is in flight: the patch to show and the facts to restore on failure. */
const PendingMark = Schema.Struct({
  mark: Schema.String,
  before: Facts,
  pinned: Schema.optionalKey(Schema.Boolean),
  done: Schema.optionalKey(Schema.Boolean),
  snoozedUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  unread: Schema.optionalKey(Schema.Boolean),
  /** The page's guess it came from when another view pressed it (`ThreadGuesses`); absent for this list's own press. */
  guess: Schema.optionalKey(Schema.Number),
})
type PendingMark = typeof PendingMark.Type

/** An opened row's subagent threads read by `threads.list` with `parent`, newest first: how many it draws, the next page. */
const ChildPage = Schema.Struct({
  threads: Schema.Array(Thread),
  next: Schema.NullOr(Schema.String),
  shown: Schema.Number,
  loading: Schema.Boolean,
})

/**
 * An opened row's subagent read: in flight, or the message it failed with. A failed Show more keeps the cursor and the
 * limit it was asked with, so Try again asks that same read.
 */
const ChildRead = Schema.Struct({
  loading: Schema.Boolean,
  error: Schema.String,
  cursor: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Number),
})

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

/** How long a restarted facts read waits before it asks the server, so a burst of key changes costs one read. */
const burstDebounce = '250 millis'

/**
 * Every thread's counts, pushed by the server after each burst of changes (`threads.countsWatch`); only another project,
 * other open threads or other creators picked under Started by (`[project, open, by]`) open a new watch. With creators
 * picked the server counts their threads alone (multiplayer M77), so the counts stay the list's.
 */
const watchCounts = (input: readonly [string, string, string]) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
      const open = input[1] === '' ? [] : input[1].split(',')
      const startedBy = ListScope.startedBy(input[2], viewer.installation)
      const scope = { open, ...(startedBy === undefined ? {} : { startedBy }) }

      return yield* KernelClient.use(client =>
        Effect.succeed(client.stream(contracts.threadsCountsWatch, input[0] === '' ? scope : { project: serverProject(input[0]), ...scope })),
      )
    }),
  ).pipe(
    Stream.map(counts => ThreadListMessage.LoadedCounts({ counts })),
    // A server that cannot count draws the presets without counts, never a count of zero it did not read.
    Stream.catch(() => Stream.make(ThreadListMessage.LoadedCounts({ counts: null }))),
    Stream.prepend([ThreadListMessage.ReadingCounts()]),
  )

/**
 * The folders threads run in (`projects.list`), read again after a project is added or removed (`version`). A
 * subscription, like the counts: a read nobody asked a person for, so a scene that never adds a project never answers it.
 */
const readKnownProjects = (_version: number) =>
  Stream.fromEffect(
    Effect.gen(function* () {
      const contracts = yield* pageCode(() => import('../projects-contracts.ts'))
      const result = yield* KernelClient.use(client => client.invoke(contracts.projectsList, {}, { maxAge: 5_000 }))

      return ThreadListMessage.ReceivedKnownProjects({
        paths: result.projects.map(project => project.path),
        icons: Object.fromEntries(result.projects.map(project => [project.path, project.image])),
        usedAt: Object.fromEntries(result.projects.map(project => [project.path, project.lastUsedAt])),
      })
    }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.ReceivedKnownProjects({ paths: [] })))),
  )

/** `threads.listSort`: the order a list starts on when the address names none. A server that cannot say leaves newest first. */
const listSortKey = 'threads.listSort'
const listSortSetting = readSettings([listSortKey])
const readListSort = Stream.fromEffect(
  Effect.gen(function* () {
    const [value] = yield* listSortSetting
    const sort = Option.getOrElse(Option.flatMap(Option.fromNullishOr(value), Schema.decodeUnknownOption(ThreadSort)), () => 'recent' as const)

    return ThreadListMessage.LoadedListSort({ sort })
  }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedListSort({ sort: 'recent' as const })))),
)

/** `threads.listDisplay`: the defaults of the Display menu. A server that cannot say leaves today's list. */
const listDisplayKey = 'threads.listDisplay'
const listDisplaySetting = readSettings([listDisplayKey])
const readListDisplayConfig = Stream.fromEffect(
  Effect.gen(function* () {
    const [value] = yield* listDisplaySetting
    const display = Option.getOrElse(Option.flatMap(Option.fromNullishOr(value), Schema.decodeUnknownOption(InstallationDisplay)), () => ({}))

    return ThreadListMessage.LoadedListDisplay({ display })
  }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedListDisplay({ display: {} })))),
)

/** A row whose turn moved since its facts were asked for: the answer of a read already running does not cover it. */
const factsStale = -1

/** The most rows one `threads.facts` call takes (its input's max length). */
const factsBatch = 100

/**
 * The facts of every loaded row, read again when the pages or a turn change (`version`), in calls of `factsBatch`: a row
 * past the first hundred without facts drew under Idle and outside its parent. A subscription rather than a Command: a
 * read the page did not ask a person for, so a scene that resolves pages never has to answer it. The short wait first
 * coalesces the restarts a burst of changes causes: a restart closes the previous wait before it sends anything. The
 * list's `first` reads have no burst behind them and the first paint waits on them, so they ask at once. No row wanted reads
 * nothing: it used to hold the key for that wait, so a new tab's first rows waited twice (half a second, 2026-12-23).
 */
export const readFacts = (input: readonly [string, number], first: boolean) => {
  if (input[0] === '') return Stream.empty
  return Stream.concat(
    Stream.succeed(ThreadListMessage.ReadingFacts({ wanted: input[0], version: input[1] })),
    Stream.fromEffect(
      Effect.gen(function* () {
        if (!first) yield* Effect.sleep(burstDebounce)
        const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
        const found = yield* Effect.forEach(Array.chunksOf(input[0].split(','), factsBatch), threads =>
          KernelClient.use(client => client.invoke(contracts.threadsFacts, { threads })),
        )

        return ThreadListMessage.LoadedFacts({ facts: found.flatMap(batch => batch.facts) })
      }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedFacts({ facts: [] })))),
    ),
  )
}

/** One thread a run is working on, as the rows read it: the chip beside the title and the place in the list. */
const ThreadActivity = Schema.Struct({ threadId: Schema.String, state: ThreadRunState })
type ThreadActivity = typeof ThreadActivity.Type

const searchWriter = UrlSearch.debouncedSearch()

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
  readonly message?: string | undefined
}) =>
  IslandEvents.RunCommand({
    command: 'thread.open',
    input: {
      threadId: input.threadId,
      title: input.title,
      ...(input.message === undefined ? {} : { message: input.message }),
      ...(input.beside === true
        ? { beside: true }
        : input.newTab
          ? { newTab: true, ...(input.background === true ? { background: true } : {}) }
          : { ...(input.focus === true ? { focus: true } : {}), ...(input.preview === true ? { preview: true } : {}) }),
    },
  })

/** The opened rows' subagent pages without the threads that left the list (archived here or anywhere else). */
const withoutChildren = (childPages: Readonly<Record<string, typeof ChildPage.Type>>, gone: ReadonlySet<string>) =>
  Record.map(childPages, page =>
    page.threads.some(thread => gone.has(thread.id)) ? { ...page, threads: page.threads.filter(thread => !gone.has(thread.id)) } : page,
  )

/** The activity list with one thread's state set, or dropped when the turn ended. */
const withRunState = (activity: ReadonlyArray<ThreadActivity>, threadId: string, state: ThreadRunState | null): ReadonlyArray<ThreadActivity> => {
  const rest = activity.filter(entry => entry.threadId !== threadId)
  return state === null ? rest : [...rest, { threadId, state }]
}

type ApartRows = Pick<GuessedRows, 'activeThreads' | 'childPages' | 'hits'> & Pick<ActiveInput, 'activity'>

/** What the list read apart from its own pages (subagent pages, Running, search hits) and the run chips, without `gone`. */
const withoutApart = (model: ApartRows, gone: ReadonlySet<string>) => ({
  childPages: withoutChildren(model.childPages, gone),
  activeThreads: model.activeThreads.filter(thread => !gone.has(thread.id)),
  hits: model.hits.filter(hit => !gone.has(hit.thread.id)),
  activity: model.activity.filter(entry => !gone.has(entry.threadId)),
})

/** What a run is doing on one row right now, `''` when no turn works on it. */
const runStateOf = (activity: ReadonlyArray<ThreadActivity>, threadId: string): ThreadRunState | '' =>
  activity.find(entry => entry.threadId === threadId)?.state ?? ''

/**
 * The facts of a row whose run just went on: a hold they name is over, so it does not come back when the live state drops
 * out before the next read. It reads as working until that read says how the run stands.
 */
const holdOver = (facts: Facts): Facts => (facts.waitingOn === 'held' ? { ...facts, state: 'working', waitingOn: '' } : facts)

/**
 * Where a row goes in its group: the rows a run works on first, in their stable order (`ThreadRow.orderActive`), then the
 * rest in the order the sort asked for. Running and waiting share one place, so a turn pausing on a tool never moves
 * its row (owner, 2026-12-13: active threads do not change order).
 */
const activeFirst = (
  threads: ReadonlyArray<Thread>,
  activity: ReadonlyArray<ThreadActivity>,
  sort: ThreadSort,
  naming: CreatorNaming,
): ReadonlyArray<Thread> => {
  const live = new Set(activity.map(entry => entry.threadId))
  return [
    ...ThreadRow.orderActive(
      threads.filter(thread => live.has(thread.id)),
      sort,
      naming,
    ),
    ...threads.filter(thread => !live.has(thread.id)),
  ]
}

/**
 * The grouping the list reads: while the board is drawn (`Display › Layout`) its columns are the state groups, so the
 * sections, the rows and the page request read this, and `model.group` keeps the person's own choice for the list they go
 * back to (review 2026-12-27: choosing Board left a project grouping standing, and the board drew five empty columns).
 */
const readGroup = (scope: { readonly group: ThreadGroup; readonly layout?: ThreadLayout }): ThreadGroup => (scope.layout === 'board' ? 'state' : scope.group)

/** Whether a list is about projects: grouped by project, or limited to one or more picked or layout projects. */
const aboutProjects = (scope: {
  readonly group: ThreadGroup
  readonly layout?: ThreadLayout
  readonly project: string
  readonly layoutProjects: ReadonlyArray<string> | null
}): boolean => readGroup(scope) === 'project' || ListScope.projects(scope.project).length > 0 || scope.layoutProjects !== null

/** One `threads.list` input as this list builds it: a page size, and only the fields that apply. */
interface ListInput {
  readonly limit: number
  cursor?: string
  includeArchived?: boolean
  project?: string
  projects?: ReadonlyArray<string>
  startedBy?: ReadonlyArray<StartedByCreator>
  parent?: string
  roots?: boolean
  rootsPerProject?: boolean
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
  readonly startedBy?: ReadonlyArray<StartedByCreator> | undefined
  readonly rootsPerProject?: boolean | undefined
}): ListInput => {
  const input: ListInput = { limit: pageSize }
  if (options.cursor !== undefined) input.cursor = options.cursor
  if (options.includeArchived === true) input.includeArchived = true
  // Subagents come with the row that opens them (`readChildPage`): a busy lead's children must not fill the first page.
  else input.roots = true
  if (input.roots === true && options.rootsPerProject === true) input.rootsPerProject = true
  // `''` is the threads with no project (the picker's No project), so only an absent project is left out.
  if (options.project !== undefined) input.project = options.project
  if (options.projects !== undefined) input.projects = options.projects
  if (options.startedBy !== undefined) input.startedBy = options.startedBy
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
    /** A list about projects draws a thread started from another project as a row of its own (`rootsPerProject`). */
    rootsPerProject: Schema.optionalKey(Schema.Boolean),
    /**
     * Started by's picks (`p.threads.by`, multiplayer M77): `threads.list` reads only those creators' threads, Me being
     * the participant this page's connection speaks for.
     */
    by: Schema.optionalKey(Schema.String),
    /** A background re-read of the first page: the rows and pages already shown stay where they are. */
    refresh: Schema.optionalKey(Schema.Boolean),
    /** The feed's `removals` now, once there is one: the answer carries it back. */
    asked: Schema.optionalKey(Schema.Number),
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
        rootsPerProject,
        by,
        refresh,
        asked,
      }: {
        readonly cursor?: string
        readonly append: boolean
        readonly includeArchived?: boolean
        readonly project?: string
        readonly projects?: ReadonlyArray<string>
        readonly rootsPerProject?: boolean
        readonly by?: string
        readonly refresh?: boolean
        readonly asked?: number
      }) =>
        client
          .invoke(
            threadsList,
            listInput({ cursor, includeArchived, project, projects, rootsPerProject, startedBy: ListScope.startedBy(by ?? '', viewer.installation) }),
          )
          .pipe(
            Effect.map(page =>
              ThreadListMessage.ReceivedPage({
                threads: page.threads,
                next: page.next,
                append,
                empty: page.empty,
                refresh: refresh === true,
                ...(page.since === undefined ? {} : { since: page.since }),
                ...(asked === undefined ? {} : { asked }),
              }),
            ),
            Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
          )
    }),
  )
}

/**
 * Reads the `project` param of the `project.tabs` slot (`IslandParams`) for the pinned Threads tab; the sidebar never
 * runs it. A param read in a Command keeps `ThreadListDef`'s `init` pure, as the starter tasks read theirs.
 */
export class ReadPinnedProject extends Command.Service<ReadPinnedProject>()('thread-list-island/ReadPinnedProject', {
  args: {},
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // Absent outside a page (a story, a sidebar test): the Command only runs for the pinned tab, where the slot
      // hands its `project` param.
      const params = Option.getOrElse(yield* Effect.serviceOption(IslandParams), (): Readonly<Record<string, string>> => ({}))

      return () => Effect.succeed(ThreadListMessage.PinnedProject({ project: params['project'] ?? '' }))
    }),
  )
}

/** The most subagents one `threads.list` page takes (its input's max `limit`). */
const childPageMax = 200

/**
 * One page of a row's subagent threads, with their facts: a page whose rows waited for the list's own facts read drew
 * its failed subagents behind "N finished" until that read answered (owner 2026-12-20: 12 to 30 s on :7340). A
 * server that cannot read facts leaves them to that read.
 *
 * A first page (no cursor) also reads every failed subagent of the row, however old (`threads.list` with `failed`), so
 * the first open draws them before "N finished": the newest page alone hides an old failure behind the count (owner
 * 2026-12-20: 17 of 25 failed ones hidden). Both reads run at once and the facts are read once for both. A failed read
 * of either fails the whole page, which Try again reads again.
 */
const readChildPage = (input: {
  readonly parent: string
  readonly limit: number
  readonly cursor?: string | undefined
  readonly asked?: number | undefined
}) => {
  const request: ListInput = { parent: input.parent, limit: Math.min(input.limit, childPageMax) }
  if (input.cursor !== undefined) request.cursor = input.cursor
  const firstPage = input.cursor === undefined
  return KernelClient.use(client =>
    Effect.gen(function* () {
      // Every page of the failed subagents, until `next` is null.
      const failedRead = Effect.gen(function* () {
        const failed: Array<Thread> = []
        let cursor: string | undefined
        do {
          const page = yield* client.invoke(threadsList, {
            parent: input.parent,
            failed: true,
            limit: childPageMax,
            ...(cursor === undefined ? {} : { cursor }),
          })
          failed.push(...page.threads)
          cursor = page.next ?? undefined
        } while (cursor !== undefined)

        return failed
      })
      const [page, failed] = yield* Effect.all([client.invoke(threadsList, request), firstPage ? failedRead : Effect.succeed([])], {
        concurrency: 2,
      })
      // A failed subagent on the newest page is already a page row: only the others are active threads.
      const onPage = new Set(page.threads.map(thread => thread.id))
      const failedOnly = failed.filter(thread => !onPage.has(thread.id))
      const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
      const facts = yield* Effect.forEach(
        Array.chunksOf(
          [...page.threads, ...failedOnly].map(thread => thread.id),
          factsBatch,
        ),
        threads => client.invoke(contracts.threadsFacts, { threads }),
      ).pipe(
        Effect.map(batches => batches.flatMap(batch => batch.facts)),
        Effect.orElseSucceed(() => []),
      )

      return ThreadListMessage.ReceivedChildren({
        parent: input.parent,
        threads: page.threads,
        next: page.next,
        facts,
        ...(firstPage ? { failed: failedOnly } : {}),
        ...(input.asked === undefined ? {} : { asked: input.asked }),
      })
    }),
  ).pipe(
    Effect.catch(error =>
      // The cursor and limit are kept so Try again asks this same read, not the first page.
      Effect.succeed(
        ThreadListMessage.ChildrenFailed({
          parent: input.parent,
          message: describeError(error),
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          limit: input.limit,
        }),
      ),
    ),
  )
}

/** The most threads one `threads.many` call takes (its input's max length). */
const activeThreadsPerRead = 100

/**
 * The threads no page loaded that the list names (`missingThreads`): read in calls of `activeThreadsPerRead`, a thread
 * gone since is left out and its id is not asked for again. The read holds the key (`ReadingActiveSubagents`) until it
 * answers, so a counts change during it neither cancels it nor asks the same ids twice; a read that fails answers with
 * none, so the first paint never waits on it again.
 */
export const readActiveSubagents = (ids: string, asked?: number) =>
  Stream.concat(
    Stream.succeed(ThreadListMessage.ReadingActiveSubagents({ ids })),
    Stream.fromEffect(
      KernelClient.use(client =>
        Effect.forEach(Array.chunksOf(ids.split(','), activeThreadsPerRead), chunk => client.invoke(threadsMany, { threads: chunk }), {
          concurrency: 1,
        }),
      ).pipe(
        Effect.map(read =>
          ThreadListMessage.LoadedActiveSubagents({
            threads: read.flatMap(answer => answer.threads),
            gone: read.flatMap(answer => answer.missing),
            ...(asked === undefined ? {} : { asked }),
          }),
        ),
        // A read nobody asked a person for draws the section without it, as the facts read answers instead.
        Effect.catch(() => Effect.succeed(ThreadListMessage.LoadedActiveSubagents({ threads: [], gone: [] }))),
      ),
    ),
  )

export class LoadChildren extends Command.Service<LoadChildren>()('thread-list-island/LoadChildren', {
  args: {
    parent: Schema.String,
    limit: Schema.Number,
    cursor: Schema.optionalKey(Schema.String),
    /** As `LoadThreadsPage`'s. */
    asked: Schema.optionalKey(Schema.Number),
  },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly parent: string; readonly limit: number; readonly cursor?: string; readonly asked?: number }) =>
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

/** What has already occupied space under an open parent, local to this list and forgotten on folding. */
const Branch = Schema.Struct({
  waiting: Schema.Boolean,
  finished: Schema.Boolean,
  summary: Schema.Boolean,
})
type Branch = typeof Branch.Type

/** A subagent keeps its old path briefly between turns, including under a folded parent in Running. */
const Recent = Schema.Struct({ until: Schema.Number, ancestors: Schema.Array(Schema.String) })
type Recent = typeof Recent.Type

type ChildFolds = {
  readonly recent: Readonly<Record<string, Recent>>
  readonly branches: Readonly<Record<string, Branch>>
  readonly expandSubagents: boolean
  readonly expandedParents: ReadonlyArray<string>
  readonly foldedParents: ReadonlyArray<string>
  readonly activity: ReadonlyArray<ThreadActivity>
  readonly facts: Readonly<Record<string, Facts>>
  readonly counts: Counts | null
}

/**
 * Whether a row runs or waits on the person, or a subagent of it works at any depth: Expand subagents opens such a row's
 * subagents by itself, so they are drawn under it and not as rows of their own (owner 2026-12-26).
 */
const runsNow = (model: ChildFolds, threadId: string) => {
  const state = stateOfModel(model, threadId)
  if (state === 'working' || state === 'waiting') return true
  return (model.counts?.activeSubagents ?? []).some(entry => entry.ancestors.includes(threadId) && stateOfModel(model, entry.thread) === 'working')
}

/**
 * Whether a row draws its subagents under it: one the person opened (`expandedParents`), or, while Expand subagents is
 * on, one that started running on this screen. Only a press folds it again.
 */
const opensChildren = (model: ChildFolds, threadId: string) =>
  model.expandedParents.includes(threadId) ||
  (model.expandSubagents && !model.foldedParents.includes(threadId) && (model.branches[threadId] !== undefined || runsNow(model, threadId)))

/** Whether a row is open only because it runs: the one Only running subagents narrows to its running subagents. */
const opensByItself = (model: ChildFolds, threadId: string) => !model.expandedParents.includes(threadId) && opensChildren(model, threadId)

/**
 * How many subagents an opened row's first page reads: the first page it draws (`web.subagentsShown`), never every child a
 * lead ever had (owner 2026-12-28: a row with hundreds of children waited seconds before any row showed).
 */
const childPageLimit = (model: { readonly subagentsShown: number }) => Math.min(model.subagentsShown, childPageMax)

/**
 * A failed read of a row's subagent page, asked again as it was asked: the same cursor and limit, so the page the failed
 * Show more was meant to add loads in place. Nothing when the page has no read with a cursor to ask again.
 */
const repeatedPageRead = (
  model: {
    readonly childPages: Readonly<Record<string, typeof ChildPage.Type>>
    readonly childReads: Readonly<Record<string, typeof ChildRead.Type>>
    readonly subagentsShown: number
  },
  threadId: string,
) => {
  const page = model.childPages[threadId]
  const read = model.childReads[threadId]
  if (page === undefined || read?.cursor === undefined) return undefined
  const cursor = read.cursor
  const limit = read.limit ?? childPageLimit(model)
  return {
    cursor,
    limit,
    childReads: { ...model.childReads, [threadId]: { loading: true, error: '', cursor, limit } },
    childPages: { ...model.childPages, [threadId]: { ...page, loading: true } },
  }
}

/**
 * The rows whose subagents are drawn and read: a row with a counted or loaded subagent that `opensChildren`. The list
 * pages root threads only, so a sub-thread comes from its parent's subagent page and opens from there too.
 */
const openedParents = (model: ChildFolds & Pick<ActiveInput, 'threads' | 'childPages' | 'activeThreads'>): ReadonlyArray<string> => {
  const ids = [...new Set(knownThreads(model).map(thread => thread.id))]
  const withChildren = new Set(ids.flatMap(id => [model.facts[id]?.parent ?? null].filter(parent => parent !== null)))
  return ids.filter(id => ((model.facts[id]?.subagents ?? 0) > 0 || withChildren.has(id) || model.expandedParents.includes(id)) && opensChildren(model, id))
}

/** The picker's \"No project\" (`?project=none`, never a path): `threads.list` reads `''` as the threads with none. */
const noProject = 'none'
/** The picker's "All projects" item: a combobox value is never `''`, which it reads as no value at all. */
const allProjects = 'all'
const serverProject = (project: string) => (project === noProject ? '' : project)

/**
 * The one project the server can scope a read to (`threads.list`, `threads.counts`, the list's slots): the picked one, or
 * `''` when none or several are picked. Several are read whole and narrowed here (`inScope`).
 */
/**
 * Why a saved view cannot take `draft` as its name, `''` when it can: an empty name, or one another view already has
 * (trimmed, any case), since two rows of the same name could not be told apart.
 */
const viewNameProblem = (views: ReadonlyArray<SavedView>, editing: SavedView, draft: string) => {
  const name = draft.trim()
  if (name === '') return 'A view needs a name.'
  const taken = views.some(view => !ListViews.same(view, editing) && view.name.trim().toLowerCase() === name.toLowerCase())
  return taken ? 'Another view has this name.' : ''
}

/**
 * A saved view's name: what it shows, then the order and grouping when they are not the default ones, e.g.
 * "Done, Settled · alpha, beta · By title".
 */
const scopeName = (scope: {
  readonly filter: string
  readonly project: string
  readonly sort: SortChoice
  readonly group: ThreadGroup
  readonly by?: string
  readonly creatorFaces?: Readonly<Record<string, CreatorFace>>
}) => {
  const stateWords = {
    'needs-you': 'Needs you',
    working: 'Running',
    waiting: 'Waiting',
    unread: 'Unread',
    idle: 'Idle',
    done: 'Done',
    settled: 'Settled',
    archived: 'Archived',
  }
  const states = ListScope.states(scope.filter).map(state => stateWords[state])
  const projects = ListScope.projects(scope.project).map(project => (project === noProject ? 'No project' : ThreadRow.projectLabel(project)))
  const creators = ListScope.creators(scope.by ?? '').map(key => creatorWord(key, scope.creatorFaces ?? {}))
  const sort = (
    {
      '': '',
      recent: '',
      oldest: 'Oldest first',
      title: 'By title',
      'title-desc': 'By title, Z to A',
      creator: 'By who started it',
      'needs-you': 'Needs you first',
    } satisfies Record<SortChoice, string>
  )[scope.sort]
  const group = { state: '', folder: 'By folder', project: 'By project', host: 'By machine', creator: 'By who started it', none: 'Ungrouped' }[scope.group]
  const parts = [states.length === 0 ? 'All threads' : states.join(', '), projects.join(', '), creators.join(', '), sort, group].filter(part => part !== '')
  return parts.join(' · ')
}

/**
 * How Started by names a creator key (multiplayer M77): Me for the reader, the name `participants.resolve` gave, else the
 * id without its `mcp:` or `agent:`.
 */
const creatorWord = (key: string, faces: Readonly<Record<string, CreatorFace>>): string => {
  if (key === ListScope.me) return 'Me'
  const ref = ListScope.creatorRef(key, viewer.installation)
  const name = ref.installation === null ? faces[ref.id]?.name : undefined
  return name ?? ref.id.replace(/^(mcp|agent):/u, '')
}

/** The names the list knows by creator key: the faces read for this installation's creators. */
const creatorNames = (faces: Readonly<Record<string, CreatorFace>>): Readonly<Record<string, string>> => Record.map(faces, face => face.name)

/** How the creator order and groups name each row's creator: the reader as Me, the others by the faces read. */
const creatorNamingOf = (model: { readonly creatorFaces: Readonly<Record<string, CreatorFace>> }): CreatorNaming =>
  ThreadRow.creatorNaming({ reader: viewer, names: creatorNames(model.creatorFaces) })

const soleProject = (project: string) => {
  const projects = ListScope.projects(project)
  return projects.length === 1 ? (projects[0] ?? '') : ''
}

/**
 * Whether the View menu's Show and Project keep `thread`: one of the list's projects (`inListProject`), and one of the
 * ticked states (none ticked: any unarchived thread). Done is a person's mark, Settled a quiet thread nobody marked, Idle
 * one neither of those; the states other than Archived only ever name unarchived threads. Every unarchived thread is in
 * at least one state, so ticking them all never leaves one out.
 */
const inScope = (
  model: {
    readonly filter: string
    readonly project: string
    readonly layoutProjects: ReadonlyArray<string> | null
    readonly activity: ReadonlyArray<ThreadActivity>
    readonly facts: Readonly<Record<string, Facts>>
    readonly counts: Counts | null
  },
  thread: Thread,
): boolean => {
  // The counts name running threads of every project: a layout limited to its own draws none of the others'.
  if (!inListProject(thread, model.project, model.layoutProjects)) return false
  const archived = thread.archivedAt !== null
  const states = ListScope.states(model.filter)
  if (states.length === 0) return !archived
  const facts = model.facts[thread.id]
  const state = stateOfModel(model, thread.id)
  // Only needs you and failed are read from it, and neither depends on the clock or on what waits below. A pin says where
  // a row is drawn, not what it does: read with it, a pinned thread whose last turn failed was in no state at all.
  const unpinned = facts === undefined ? undefined : { ...facts, pinned: false }
  const section = ThreadSections.sectionOf({ archived: false, state, facts: unpinned, workingBelow: 0, waitsBelow: undefined, now: 0, waitingAfter: 0 })
  const done = facts?.done === true
  const settled = facts?.settled === true && !done
  const needsYou = section === 'needs-you' || section === 'failed'
  // A lead whose own turn ended stands under Waiting while its subagents only wait, so it is found there too.
  const waitsBelow = () =>
    state === 'idle' &&
    !done &&
    (model.counts?.subagents.some(each => each.thread === thread.id && each.working === 0 && each.inLine + each.waiting > 0) ?? false)
  const is = (each: ThreadFilter): boolean => {
    if (each === 'archived') return archived
    if (archived) return false
    if (each === 'needs-you') return needsYou
    if (each === 'waiting') return (state === 'waiting' && !needsYou) || waitsBelow()
    // Its number (`threads.counts` working) and the status bar's "running" count what works, never what waits.
    if (each === 'working') return state === 'working'
    if (each === 'unread') return facts?.unread === true
    if (each === 'done') return done
    if (each === 'settled') return settled
    return state === 'idle' && !done && !settled
  }
  return states.some(is)
}

/**
 * The page read a Show draws: with Archived ticked `threads.list` also sends archived threads, else the plain page, for
 * the one picked project (`soleProject`). Returning the same args an unfiltered reload always sent keeps the rest of the
 * list unchanged.
 */

/** `LoadThreadsPage`'s args, built field by field so an absent field stays absent. */
interface PageRequest {
  readonly append: boolean
  cursor?: string
  includeArchived?: boolean
  project?: string
  projects?: ReadonlyArray<string>
  by?: string
  rootsPerProject?: boolean
  asked?: number
}

/**
 * What a page read asks besides its projects: the Show states, Started by's creators and the grouping (`ListScope`), and
 * where the list stands when it asks.
 */
interface PageScope {
  readonly filter: string
  readonly by: string
  readonly group: ThreadGroup
  /** The panel's own layout when it is the model read now: a board asks for the state grouping (`readGroup`). */
  readonly layout?: ThreadLayout
  readonly feed: ThreadFeedState
}

/** What a read says of the threads removed before it was asked for; nothing until one was. */
const askedAt = (feed: ThreadFeedState): { readonly asked?: number } => (feed.removals === 0 ? {} : { asked: feed.removals })

/** The project part of a request: the one picked project, else with none picked the bubbles' projects (`view`, `null`: every project). */
const withProject = (request: PageRequest, project: string, view: ReadonlyArray<string> | null) => {
  if (soleProject(project) !== '') request.project = serverProject(soleProject(project))
  else if (view !== null && ListScope.projects(project).length === 0) request.projects = view
  return request
}

/** The Show and Started by part of a request: archived threads only when Archived is ticked, the creators only when picked. */
const withScope = (request: PageRequest, scope: PageScope) => {
  if (ListScope.showsArchived(scope.filter)) request.includeArchived = true
  if (scope.by !== '') request.by = scope.by
  return Object.assign(request, askedAt(scope.feed))
}

/** A page read's request for one list scope: its Show, creators, project and grouping. */
const scopedRequest = (request: PageRequest, scope: PageScope, project: string, view: ReadonlyArray<string> | null) => {
  withScope(request, scope)
  withProject(request, project, view)
  // A list about projects draws a thread started from another project at its top level; the filter stays in SQL so pages keep their cursor.
  if (request.includeArchived !== true && aboutProjects({ group: scope.group, project, layoutProjects: view })) request.rootsPerProject = true
  return request
}

const pageRequest = (scope: PageScope, project = '', view: ReadonlyArray<string> | null = null) => scopedRequest({ append: false }, scope, project, view)

/** The next page's request: the cursor, and the archived threads only in the view that draws them. */
const moreRequest = (scope: PageScope, cursor: string, project = '', view: ReadonlyArray<string> | null = null) =>
  scopedRequest({ cursor, append: true }, scope, project, view)

/** A background re-read of the first page (a turn ended, the list's own refresh): it keeps what is drawn. */
const refreshRequest = (scope: PageScope, project = '', view: ReadonlyArray<string> | null = null) => ({
  ...pageRequest(scope, project, view),
  refresh: true,
})

/** Whether a thread belongs to what the list reads: one of its picked projects, else with none picked the bubbles' projects. */
const inListProject = (thread: Thread, project: string, view: ReadonlyArray<string> | null) => {
  const projects = ListScope.projects(project)
  if (projects.length > 0) return projects.some(each => (thread.project ?? '') === serverProject(each))
  return view === null || (thread.project !== null && view.includes(thread.project))
}

/** Whether a thread the feed sends belongs to the list drawn now: its projects, its filter and its Started by. */
const joinsList = (
  thread: Thread,
  list: { readonly project: string; readonly layoutProjects: ReadonlyArray<string> | null; readonly filter: string; readonly by: string },
) =>
  inListProject(thread, list.project, list.layoutProjects) &&
  !ListScope.onlyArchived(list.filter) &&
  // The server narrowed the pages to the creators picked, so the feed's rows are narrowed the same way.
  ThreadRow.startedByKeeps(thread, list.by, viewer)

/** How long a next page may load before the list says "Loading…": a fast page shows nothing at all. */
const slowLoadMillis = 400

/**
 * The rows a background re-read of the first page leaves: the page's own rows, then the rows of the pages loaded after
 * it, which the re-read did not cover. Replacing them all dropped those pages, so the end marker came back into view and
 * loaded them again, flashing "Loading…" at every refresh (owner 2026-12-12).
 */
const refreshedRows = (options: {
  readonly current: ReadonlyArray<Thread>
  readonly page: ReadonlyArray<Thread>
  readonly firstPage: ReadonlyArray<string>
  readonly full: boolean
}): ReadonlyArray<Thread> => {
  const fresh = new Set(options.page.map(thread => thread.id))
  const last = options.page.at(-1)
  // A full page re-read after new threads leaves its oldest rows to the next page: still listed, only below the re-read.
  const pushedDown = (thread: Thread) =>
    options.full && last !== undefined && (thread.updatedAt < last.updatedAt || (thread.updatedAt === last.updatedAt && thread.id < last.id))
  // The rows of the *old* first page are the ones the re-read answers: a thread archived since it was read left that page,
  // so a row of it is not a later page's, even when the list shifts up (an archived row at the top used to be kept, and
  // the sidebar showed the archived thread until the next reload).
  const replaced = new Set(options.firstPage)
  return [...options.page, ...options.current.filter(thread => !fresh.has(thread.id) && (!replaced.has(thread.id) || pushedDown(thread)))]
}

/**
 * `seen` with the creators of `threads` added (multiplayer M77): what Started by offers. A row another installation
 * hosts names its creators in its owner's frame, where our own person is our did: until the page learned that did
 * (`viewer.installation`) it cannot tell them from a stranger, so such a row is left out until then.
 */
const seenCreators = (seen: Readonly<Record<string, string>>, threads: ReadonlyArray<Thread>): Readonly<Record<string, string>> => {
  const framed = Option.isSome(viewer.installation)
  const keyed = threads
    .filter(thread => framed || !thread.id.startsWith('notre://'))
    .map(thread => [ThreadRow.creatorKey(thread, viewer.installation), thread.createdBy.kind] as const)
  const added = keyed.filter(([key]) => seen[key] === undefined)
  return added.length === 0 ? seen : { ...seen, ...Object.fromEntries(added) }
}

/** Started by's creators as one comparable value: the order they were picked in reads the same threads. */
const creatorsKey = (by: string) => [...ListScope.creators(by)].sort().join('|')

/**
 * Whether two scopes draw from different pages: Archived ticked or not, another project the server scopes to, other
 * creators, which `threads.list` narrows to, or a list about projects or not (`rootsPerProject`).
 */
const crossesPage = (
  from: {
    readonly filter: string
    readonly project: string
    readonly by: string
    readonly group: ThreadGroup
    readonly layoutProjects: ReadonlyArray<string> | null
  },
  to: {
    readonly filter: string
    readonly project: string
    readonly by: string
    readonly group: ThreadGroup
    readonly layoutProjects: ReadonlyArray<string> | null
  },
): boolean =>
  ListScope.showsArchived(from.filter) !== ListScope.showsArchived(to.filter) ||
  creatorsKey(from.by) !== creatorsKey(to.by) ||
  soleProject(from.project) !== soleProject(to.project) ||
  ListScope.projects(from.project).length > 1 !== ListScope.projects(to.project).length > 1 ||
  aboutProjects(from) !== aboutProjects(to)

/**
 * Typing restarts the run, so the delay debounces: only the query that rests for 150 ms reaches the kernel. `by` is the
 * list's Started by: the server searches the picked creators' threads only (multiplayer M77), so a pick searches again.
 */
export class SearchThreads extends Command.Service<SearchThreads>()('thread-list-island/SearchThreads', {
  args: {
    query: Schema.String,
    by: Schema.optionalKey(Schema.String),
    /** As `LoadThreadsPage`'s. */
    asked: Schema.optionalKey(Schema.Number),
  },
  success: ThreadListMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ query, by, asked }: { readonly query: string; readonly by?: string; readonly asked?: number }) => {
        const startedBy = ListScope.startedBy(by ?? '', viewer.installation)
        return Effect.sleep(Duration.millis(150)).pipe(
          Effect.andThen(client.invoke(threadsSearch, { query, limit: 20, ...(startedBy === undefined ? {} : { startedBy }) })),
          Effect.map(({ hits, notSearched, note }) =>
            ThreadListMessage.FoundHits({
              hits,
              ...(notSearched === undefined ? {} : { notSearched }),
              ...(note === undefined ? {} : { note }),
              ...(asked === undefined ? {} : { asked }),
            }),
          ),
          Effect.catch(error => Effect.succeed(ThreadListMessage.SearchFailed({ message: describeError(error) }))),
        )
      }
    }),
  )
}

/** The search of `query` under Started by's `by`, asked where the list's `feed` stands: what `SearchThreads` runs for the list's scope. */
const searchOf = (query: string, by: string, feed: ThreadFeedState) => SearchThreads.make({ query, ...(by === '' ? {} : { by }), ...askedAt(feed) })

/**
 * What a Started by change does to a resting query (multiplayer M77): `threads.search` narrows to the creators picked, so
 * other creators search again, and the hits read for the ones before wait for that answer.
 */
const searchAgain = (model: { readonly query: string; readonly by: string; readonly feed: ThreadFeedState }, by: string) =>
  model.query.trim() === '' || creatorsKey(model.by) === creatorsKey(by)
    ? { fields: {}, search: [] }
    : { fields: { hits: [], searching: true }, search: [searchOf(model.query, by, model.feed)] }

const RowMark = Schema.Literals(['pin', 'unpin', 'done', 'undone', 'snooze-hour', 'snooze-tomorrow', 'wake', 'unread'])
type RowMark = typeof RowMark.Type

const pendingMark = (mark: RowMark, before: Facts, now: number): PendingMark => ({ mark, before, ...DoneCheck.input(mark, now) })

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

/** The loaded rows a mark pressed in another view changes: the one it names, or every unread row Mark all read covers. */
const markedElsewhere = (
  model: Pick<ActiveInput, 'threads' | 'childPages' | 'activeThreads'> & {
    readonly facts: Readonly<Record<string, Facts>>
    readonly pendingMarks: Readonly<Record<string, PendingMark>>
  },
  event: ThreadGuessEvent,
): Readonly<Record<string, PendingMark>> => {
  const guess = event.guess
  // A row with a mark already in flight keeps it: this list's own press reaches it here too.
  const pend = (threadId: string, mark: Omit<PendingMark, 'mark' | 'before' | 'guess'>) => {
    const before = model.facts[threadId]
    return before === undefined || model.pendingMarks[threadId] !== undefined
      ? []
      : [[threadId, { mark: `guess:${event.id}`, before, ...mark, guess: event.id }] as const]
  }
  if (guess._tag === 'Marked') return Object.fromEntries(pend(guess.threadId, guess.mark))
  if (guess._tag !== 'ReadAll') return {}
  return Object.fromEntries(
    knownThreads(model)
      .filter(thread => model.facts[thread.id]?.unread === true && inListProject(thread, guess.project, null))
      .flatMap(thread => pend(thread.id, { unread: false })),
  )
}

type SettleInput = {
  readonly threads: ReadonlyArray<Thread>
  readonly childPages: Readonly<Record<string, { readonly threads: ReadonlyArray<Thread> }>>
  readonly facts: Readonly<Record<string, Facts>>
  readonly counts: Counts | null
  readonly now: number
}

/** "2 running · 3 in line · 1 waiting": the status bar's words, without the ones that count nothing. */
const workWords = (work: { readonly working: number; readonly inLine: number; readonly waiting: number }): string =>
  [
    ...(work.working === 0 ? [] : [`${work.working} running`]),
    ...(work.inLine === 0 ? [] : [`${work.inLine} in line`]),
    ...(work.waiting === 0 ? [] : [`${work.waiting} waiting`]),
  ].join(' · ')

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
  return { pinned: false, done: false, settled: true, snoozedUntil: null, waitingOn: '', wake: null, inLine: false, endedAt: null }
}

/** The rows' facts as of the list's clock: a row that aged past the settle delay since its read is settled. */
const settledFacts = (model: SettleInput & Pick<ChildFolds, 'activity'>): Readonly<Record<string, Facts>> => {
  const aged = agedRows(model)
  // A step from a new turn precedes the facts read that clears the old turn's settled flag.
  const live = model.activity.filter(step => step.state === 'running')
  if (aged.length === 0 && live.length === 0) return model.facts
  const facts = { ...model.facts }
  for (const fact of aged) facts[fact.thread] = { ...fact, settled: true }
  for (const step of live) {
    const fact = facts[step.threadId]
    if (fact?.settled) facts[step.threadId] = { ...fact, settled: false }
  }
  return facts
}

type RunsInput = Parameters<typeof knownThreads>[0] & {
  readonly facts: Readonly<Record<string, Facts>>
  readonly counts: Counts | null
  readonly activity: ReadonlyArray<ThreadActivity>
  readonly countsReading: boolean
  readonly linkedWork: Readonly<Record<string, Readonly<Record<string, string>>>>
  readonly project: string
  readonly by: string
}

/**
 * The threads whose facts say a turn works while the server's counts no longer name them: the turn ended while the page
 * was offline, so no step of it ever said so. The status bar says what the counts say, so the list does too. A live step
 * is newer than the counts, and counts that leave threads out (another scope, archived ones, a full list) say nothing.
 */
const endedUnheard = (model: RunsInput): ReadonlyArray<Facts> => {
  const { counts } = model
  if (counts === null || model.countsReading || model.by !== '' || counts.runningThreads.length >= maxActiveSubagents) return []
  const working = Object.values(model.facts).filter(facts => facts.state === 'working' && ThreadRow.hostOf(facts.thread) === '')
  if (working.length === 0) return []
  const named = new Set([...counts.runningThreads.map(entry => entry.thread), ...model.activity.map(entry => entry.threadId)])
  const unnamed = working.filter(facts => !named.has(facts.thread))
  if (unnamed.length === 0) return []
  const known = new Map(knownThreads(model).map(thread => [thread.id, thread]))
  const project = soleProject(model.project)
  return unnamed.filter(({ thread }) => {
    const row = known.get(thread)
    if (row === undefined) return project === ''
    return row.archivedAt === null && (project === '' || serverProject(project) === (row.project ?? ''))
  })
}

/** The rows' facts with the turns the counts say are over: idle until the row's own facts are read again. */
const countedFacts = (model: RunsInput): Readonly<Record<string, Facts>> => {
  const ended = endedUnheard(model)
  // A mirrored CLI call can have a thread but no run of its own. Its parent reports the work, the list owns the row.
  const changed: Record<string, Facts> = {}
  for (const fact of ended) changed[fact.thread] = { ...fact, state: 'idle' }
  for (const [parent, children] of Object.entries(model.linkedWork)) {
    for (const [id, name] of Object.entries(children)) {
      const fact = model.facts[id]
      if (fact?.parent === parent && !fact.done && fact.state !== 'waiting' && fact.state !== 'failed')
        changed[id] = { ...fact, state: 'working', settled: false, model: name || fact.model }
    }
  }
  return Object.keys(changed).length === 0 ? model.facts : { ...model.facts, ...changed }
}

const stateOfModel = (
  model: { readonly activity: ReadonlyArray<ThreadActivity>; readonly facts: Readonly<Record<string, Facts>> },
  threadId: string,
): Facts['state'] => {
  const live = model.activity.find(entry => entry.threadId === threadId)?.state
  // A turn stopped at its review is announced as running (its run only waits on an event): the facts say it asks the person.
  if (live === 'running') return model.facts[threadId]?.waitingOn === reviewWait ? 'waiting' : 'working'
  if (live === 'waiting') return 'waiting'
  return model.facts[threadId]?.state ?? 'idle'
}

/** Its turn waits for a free slot and nothing in the thread asks for the person. */
const standsInLine = (facts: Pick<Facts, 'inLine' | 'waitingOn'>): boolean => facts.inLine && facts.waitingOn === ''

/**
 * Whether a thread waits on something that comes by itself: an armed wake, its background jobs, a quota that resets, a
 * free slot. A turn in line for one is live before it starts, so the line is read first; any other live turn that waits,
 * a wake that will never come, or a wait that names nothing or something else, is read as asking for the person.
 */
const waitsByItself = (
  model: { readonly activity: ReadonlyArray<ThreadActivity>; readonly facts: Readonly<Record<string, Facts>> },
  threadId: string,
): boolean => {
  const facts = model.facts[threadId]
  if (facts === undefined || stateOfModel(model, threadId) !== 'waiting') return false
  if (facts.waitingOn === 'quota' || standsInLine(facts)) return true
  return (
    !model.activity.some(entry => entry.threadId === threadId) &&
    facts.waitingOn === '' &&
    (facts.wake !== null || facts.backgroundJobs > 0) &&
    facts.wake?.dead === undefined
  )
}

/** How many subagents work below each thread now, by the live states and the ancestors `threads.counts` names. */
const workingBelowOf = (model: {
  readonly activity: ReadonlyArray<ThreadActivity>
  readonly facts: Readonly<Record<string, Facts>>
  readonly counts: Counts | null
}): ReadonlyMap<string, number> => {
  const below = new Map(
    ThreadSections.workingBelow(
      Object.values(model.facts).flatMap(facts => (facts.parent === null ? [] : [{ ...facts, state: stateOfModel(model, facts.thread) }])),
      new Map((model.counts?.activeSubagents ?? []).map(entry => [entry.thread, entry.ancestors])),
    ),
  )
  // The counts add only the subagents whose facts this list did not read: for the others the live state is newer, and an
  // older count would keep a parent under Running after its last subagent ended.
  const active = model.counts?.activeSubagents ?? []
  const unread = active.filter(entry => model.facts[entry.thread] === undefined)
  for (const { thread, working } of model.counts?.subagents ?? []) {
    const known = below.get(thread) ?? 0
    // A full list of names left some out, so how many are unread is not known: the count stands.
    const unnamed = active.length >= maxActiveSubagents
    const added = unnamed ? working - known : Math.min(working - known, unread.filter(entry => entry.ancestors.includes(thread)).length)
    if (added > 0) below.set(thread, known + added)
  }

  return below
}

type SectionInput = Pick<SettleInput, 'facts' | 'counts' | 'now'> & { readonly activity: ReadonlyArray<ThreadActivity> }

/** How long a wait lasts before its row leaves Running, by the counts; the setting's default until they are read. */
const waitClock = (model: Pick<SectionInput, 'counts' | 'now'>) => ({ now: model.now, waitingAfter: model.counts?.waitingAfter ?? 2 * 60_000 })

/** A thread's facts beside its live state: a turn that began to wait since they were read has no end to count from. */
const liveFacts = <Read extends Pick<Facts, 'state' | 'endedAt'>>(facts: Read, state: Facts['state']): Read & Pick<Facts, 'state' | 'endedAt'> => ({
  ...facts,
  state,
  endedAt: state === 'waiting' && facts.state !== 'waiting' ? null : facts.endedAt,
})

/** How the subagents that wait below each thread stand: by their facts as the list reads them now, else by the counts. */
const waitsBelowOf = (model: SectionInput) => {
  const active = model.counts?.activeSubagents ?? []
  const below = new Map(
    ThreadSections.waitsBelow(
      Object.values(model.facts).flatMap(facts => (facts.parent === null ? [] : [liveFacts(facts, stateOfModel(model, facts.thread))])),
      waitClock(model),
      new Map(active.map(entry => [entry.thread, entry.ancestors])),
    ),
  )
  // As for the working ones, the counts speak only for subagents whose facts this list did not read, or left out by name.
  const unread = new Set(active.flatMap(entry => (model.facts[entry.thread] === undefined ? entry.ancestors : [])))
  for (const { thread, inLine, waiting } of model.counts?.subagents ?? []) {
    if (below.get(thread) === 'active' || (active.length < maxActiveSubagents && !unread.has(thread))) continue
    if (inLine > 0) below.set(thread, 'active')
    else if (waiting > 0) below.set(thread, 'waiting')
  }

  return below
}

/** What stands below each thread, read once for a whole list. */
const belowOf = (model: SectionInput) => ({ working: workingBelowOf(model), waits: waitsBelowOf(model) })

/** The section of one row, by the rules `threads.counts` places every thread by, with the live state and the list's clock. */
const sectionIn = (
  model: SectionInput,
  below: ReturnType<typeof belowOf>,
  row: { readonly id: string; readonly archived: boolean; readonly facts: Facts | ReturnType<typeof unreadPlacement> },
): ThreadSection => {
  const state = stateOfModel(model, row.id)
  const facts = row.facts
  return ThreadSections.sectionOf({
    archived: row.archived,
    state,
    facts: facts !== undefined && 'state' in facts ? liveFacts(facts, state) : facts,
    workingBelow: below.working.get(row.id) ?? 0,
    waitsBelow: below.waits.get(row.id),
    ...waitClock(model),
  })
}

const sectionOfModel = (model: SectionInput, threadId: string): ThreadSection =>
  sectionIn(model, belowOf(model), { id: threadId, archived: false, facts: model.facts[threadId] })

const adjustCounts = (counts: Counts | null, from: ThreadSection, to: ThreadSection): Counts | null => {
  if (counts === null || from === to) return counts
  const move = (sections: Counts['sections'], section: ThreadSection, delta: number): Counts['sections'] =>
    section === 'archived' ? sections : { ...sections, [section]: Math.max(0, sections[section] + delta) }
  const sections = move(move(counts.sections, from, -1), to, 1)
  return {
    ...counts,
    sections,
    needsYou: ThreadSections.needsYouOf(sections),
    pinned: Math.max(0, counts.pinned + (to === 'pinned' ? 1 : 0) - (from === 'pinned' ? 1 : 0)),
    done: Math.max(0, counts.done + (to === 'done' ? 1 : 0) - (from === 'done' ? 1 : 0)),
  }
}

/**
 * A mark pressed anywhere, drawn before `threads.mark` answers (`MarkThread`, and a card dropped on Pinned or Earlier): the
 * row's facts and the counts one press moves. `null` when nothing was read for the row yet, so the caller only runs the
 * command.
 */
const markDrawn = (
  model: SectionInput & { readonly pendingMarks: Readonly<Record<string, PendingMark>> },
  input: { readonly threadId: string; readonly mark: RowMark },
): { readonly facts: Readonly<Record<string, Facts>>; readonly pendingMarks: Readonly<Record<string, PendingMark>>; readonly counts: Counts | null } | null => {
  const current = model.facts[input.threadId]
  if (current === undefined) return null
  const pending = pendingMark(input.mark, current, model.now)
  const facts = { ...model.facts, [input.threadId]: withPendingMark(current, pending) }
  return {
    facts,
    pendingMarks: { ...model.pendingMarks, [input.threadId]: pending },
    counts: adjustCounts(model.counts, sectionOfModel(model, input.threadId), sectionOfModel({ ...model, facts }, input.threadId)),
  }
}

/** What dropping `thread` on `to` does (`ThreadBoard.moveFor`): the board's rule, read from the row's own facts. */
const dropOf = (model: SectionInput, thread: Thread, to: StateGroup): BoardMove =>
  ThreadBoard.moveFor({
    from: ThreadBoard.groupOfSection(sectionOfModel(model, thread.id)),
    to,
    pinned: model.facts[thread.id]?.pinned === true,
    archived: thread.archivedAt !== null,
  })

export class MarkThread extends Command.Service<MarkThread>()('thread-list-island/MarkThread', {
  args: { threadId: Schema.String, mark: Schema.String, selection: Schema.optionalKey(Schema.Array(Schema.String)) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, mark, selection }) =>
        Effect.gen(function* () {
          const threads = selection ?? [threadId]
          const applied = yield* DoneCheck.mark(client, threads, mark)
          if (!applied) return ThreadListMessage.RemoteMarked()

          return selection === undefined ? ThreadListMessage.Marked({ threadId, mark }) : ThreadListMessage.FinishedSelection({ threads })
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
          const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
          yield* ThreadGuesses.during({
            guess: { _tag: 'ReadAll', project },
            write: client.invoke(contracts.threadsMarkAllRead, project === '' ? {} : { project: serverProject(project) }),
          })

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

export class ArchiveThread extends Command.Service<ArchiveThread>()('thread-list-island/ArchiveThread', {
  args: { threadId: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        ThreadGuesses.during({
          guess: { _tag: 'Archived', threadId },
          write: client.invoke(threadsArchive, { thread: threadId }),
          at: thread => thread.updatedAt,
        }).pipe(
          Effect.map(thread => ThreadListMessage.Archived({ threadId: thread.id, also: (thread.also ?? []).map(({ text }) => text) })),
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

type PurgeForks = NonNullable<typeof threadsPurge.output.Type.preview>[number]['forks']

/** What the purge question says about the forks: how many there are, by name and kind while the names stay readable. */
const forksText = (count: number, forks: PurgeForks): string => {
  // `side-chat` reads "side chat": the kind of link is its name, whichever plugin recorded it.
  const kindOf = (fork: PurgeForks[number]) => (fork.kind === null ? null : fork.kind.replaceAll('-', ' '))
  const shown = forks.slice(0, 3).map(fork => `“${fork.title}”${fork.kind === null ? '' : ` (${kindOf(fork)})`}`)
  const rest = count - shown.length
  const kinds = [...Map.groupBy(forks.slice(3), kindOf)].flatMap(([kind, of]) => (kind === null ? [] : [`${of.length} ${kind}${of.length === 1 ? '' : 's'}`]))
  const names = [...shown, ...(rest > 0 ? [`${rest} more${kinds.length === 0 ? '' : ` (${kinds.join(', ')})`}`] : [])].join(', ')
  return count === 1
    ? ` 1 thread was forked from it: ${names}. Kept, it goes on showing every message it shows now.`
    : ` ${count} threads were forked from it: ${names}. Kept, they go on showing every message they show now.`
}

/** The server's warning as its own paragraph of a dialog, which is plain text: a command stands in quotes, not in backticks. */
const warningText = (warning: string) => `${warning.charAt(0).toUpperCase()}${warning.slice(1)}`.replaceAll(/`([^`]+)`/gu, '“$1”')

/**
 * Asks the page dialog whether to purge the row: it names the row, says what goes with it and that there is no Undo,
 * and only a person answers it. A thread with forks is asked about with both ways: keep them, or delete them too. A
 * dialog already open answers as the list's error, naming the one to settle first.
 */
class AskPurge extends Command.Service<AskPurge>()('thread-list-island/AskPurge', {
  args: { threadId: Schema.String, title: Schema.String, rowKey: Schema.optionalKey(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog
      const client = yield* KernelClient

      return ({ threadId, title, rowKey }: { readonly threadId: string; readonly title: string; readonly rowKey?: string }) =>
        Effect.gen(function* () {
          const { preview, skipped, warning } = yield* client.invoke(threadsPurge, { threads: [threadId] })
          const found = preview?.[0]
          if (found === undefined) return ThreadListMessage.Purged({ threadId, purged: [], reason: skipped[0]?.reason ?? '', forksLeft: 0 })
          const forks = found.forks.map(fork => fork.thread)
          const keep = { id: 'confirm', label: found.forkCount === 0 ? 'Purge for good' : 'Purge, keep its forks', tone: 'danger' as const }
          const both = { id: 'with-forks', label: `Purge with ${forks.length === 1 ? '1 fork' : `${forks.length} forks`}`, tone: 'danger' as const }
          const decision = yield* dialogs.ask({
            plugin: 'threads',
            title: `Purge “${title.length > 80 ? `${title.slice(0, 79)}…` : title}” for good?`,
            body: `Its messages, search entries and lineage links are deleted with it. There is no Undo: this cannot be undone.${
              found.forkCount === 0 ? '' : forksText(found.forkCount, found.forks)
            }${found.moves.map(move => `\n\n${move}`).join('')}${warning === undefined ? '' : `\n\n${warningText(warning)}`}`,
            choices: forks.length === 0 ? [keep] : [keep, both],
            decidedBy: 'human',
          })
          if (decision._tag === 'Cancelled') return ThreadListMessage.CancelledPurge({ threadId, ...(rowKey === undefined ? {} : { rowKey }) })

          return ThreadListMessage.ConfirmedPurge({ threadId, forks: decision.choice === both.id ? forks : [] })
        }).pipe(
          Effect.catchTag('DialogBusy', busy => Effect.succeed(ThreadListMessage.Failed({ message: `${busy.message}: ${busy.hint}.` }))),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * Deletes one archived thread for good, with what it holds: the existing `threads.purge` for that one id, with the
 * `confirm: true` its contract demands. The answer is read as it is: a row the server skipped is never reported as
 * purged.
 */
class PurgeThread extends Command.Service<PurgeThread>()('thread-list-island/PurgeThread', {
  args: { threadId: Schema.String, forks: Schema.Array(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, forks }: { readonly threadId: string; readonly forks: ReadonlyArray<string> }) =>
        client.invoke(threadsPurge, { threads: [threadId], forks, confirm: true }).pipe(
          Effect.map(result =>
            ThreadListMessage.Purged({
              threadId,
              purged: result.purged,
              reason: result.skipped.find(skip => skip.thread === threadId)?.reason ?? '',
              forksLeft: result.skipped.filter(skip => skip.reason === 'held').length,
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

// A selection fits in one facts read (maxSelected <= factsBatch). A failed read leaves the unknown rows picked.
export class CheckSelection extends Command.Service<CheckSelection>()('thread-list-island/CheckSelection', {
  args: { action: Schema.Literals(['archive', 'done']), threadIds: Schema.Array(Schema.String), missing: Schema.Array(Schema.String) },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ action, threadIds, missing }) =>
        Effect.gen(function* () {
          const contracts = yield* pageCode(() => import('../facts-contracts.ts'))
          const { facts } = yield* client.invoke(contracts.threadsFacts, { threads: missing })

          return ThreadListMessage.CheckedSelection({ action, threadIds, facts })
        }).pipe(Effect.catch(() => Effect.succeed(ThreadListMessage.CheckedSelection({ action, threadIds, facts: [] }))))
    }),
  )
}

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

/**
 * Waits out the fold the rows a batch archived make into one stack: they leave, and the one notice goes up, when it
 * ends. `millis` is 0 under a Reduce Motion request, so the rows leave at once (`drag-select.ts`'s `foldMillis`).
 */
export class FoldRows extends Command.Service<FoldRows>()('thread-list-island/FoldRows', {
  args: { millis: Schema.Number },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ millis }: { readonly millis: number }) =>
      millis <= 0 ? Effect.succeed(ThreadListMessage.RowsFolded()) : Effect.sleep(Duration.millis(millis)).pipe(Effect.as(ThreadListMessage.RowsFolded())),
    ),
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
        pageCode(() => import('../projects-contracts.ts')).pipe(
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
        ThreadGuesses.during({
          guess: { _tag: 'Renamed', threadId, title },
          write: client.invoke(threadsRename, { thread: threadId, title }),
          at: thread => thread.updatedAt,
        }).pipe(
          Effect.map(thread => ThreadListMessage.Renamed({ threadId: thread.id, title: thread.title })),
          Effect.catch(error => Effect.succeed(ThreadListMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Asks the chosen title model for a new title from the thread as it is now, one call per thread at a time. */
export class GenerateTitle extends Command.Service<GenerateTitle>()('thread-list-island/GenerateTitle', {
  args: { threadId: Schema.String },
  success: ThreadListMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        generateThreadTitle({ client, threadId }).pipe(Effect.map(outcome => ThreadListMessage.TitleGenerationDone({ outcome })))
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

/** The event `page.thread.viewundo` sends (`PageEvent`): the page's toast Undo for a view this list removed. */
export const undoneViewEvent = 'notre:threads.viewundo'

/** What that event carries: the view as it was saved, and the place it held in the views kept. */
const UndoneViewDetail = Schema.Struct({ view: SavedView, index: Schema.Int })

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
const reachEnd = (edge: 'start' | 'end') => ReachEdge({ edge }).pipe(Mount.map(() => ThreadListMessage.ReachedEnd()))
/**
 * The sentinel of a page after the first: until the person scrolls, the next page is read only while the end of the list
 * is really in view, so folded rows that leave it in reach no longer read page after page by themselves; the first
 * scroll puts the two-screen read-ahead back (`ReachEdge` `untilScroll`).
 */
const reachEndInView = (edge: 'start' | 'end') => ReachEdge({ edge, untilScroll: true }).pipe(Mount.map(() => ThreadListMessage.ReachedEnd()))

/** Whether only the first page is loaded: the ids the last page read added are the first page's own, until another page appends rows. */
const firstPageOnly = (model: { readonly firstPage?: ReadonlyArray<string> | undefined; readonly lastPage: ReadonlyArray<string> }): boolean => {
  const first = model.firstPage ?? []
  return first.length === model.lastPage.length && first.every((id, at) => id === model.lastPage[at])
}

/** A rename field opens with the whole title selected, so typing replaces it (Finder, VS Code, Linear). */
export const SelectRenameTitle = Mount.make('ThreadRenameSelectAll', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    if (element instanceof HTMLInputElement) {
      element.focus()
      element.select()
    }
  }),
)
/**
 * What the list does for its rows once it is on the page: it starts the thread panel's chunks after the pointer or focus
 * rests on a row, so the first open comes from cache, and keeps the focus on a row that moves (`row-focus.ts`).
 */
const listenForRows = (node: Element) => {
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
  keepRowFocus(node)
  return () => {
    cancel()
    node.removeEventListener('pointerover', schedule)
    node.removeEventListener('focusin', schedule)
    node.removeEventListener('pointerout', leave)
    node.removeEventListener('focusout', leave)
  }
}

export const RowPrefetch = Mount.makeStream('ThreadRowPrefetch', { args: {} }, (node: Element) =>
  Stream.unwrap(
    Effect.map(
      Effect.acquireRelease(
        Effect.sync(() => listenForRows(node)),
        stop => Effect.sync(stop),
      ),
      () => listHands(node).pipe(Stream.map(held => ThreadListMessage.ListHeld({ held }))),
    ),
  ),
)
const selectAllMount = SelectRenameTitle({}).pipe(Mount.map(() => Component.noop))

const withTitle = (threads: ReadonlyArray<Thread>, threadId: string, title: string): ReadonlyArray<Thread> =>
  threads.map(thread => (thread.id === threadId ? { ...thread, title } : thread))

type GuessedRows = Pick<ActiveInput, 'threads' | 'activeThreads'> & {
  readonly childPages: Readonly<Record<string, typeof ChildPage.Type>>
  readonly hits: ReadonlyArray<typeof ThreadSearchHit.Type>
  readonly guesses: ReadonlyArray<PendingGuess>
}

/** The rows as the list draws them: the server's, with every rename and archive in flight over them. */
const withGuesses = <Model extends GuessedRows>(model: Model): Model => {
  if (model.guesses.length === 0) return model
  const drawn = (rows: ReadonlyArray<Thread>) => ThreadGuesses.drawn(rows, model.guesses)
  return {
    ...model,
    threads: drawn(model.threads),
    activeThreads: drawn(model.activeThreads),
    childPages: Record.map(model.childPages, page => ({ ...page, threads: drawn(page.threads) })),
    hits: model.hits.flatMap(hit => drawn([hit.thread]).map(thread => ({ ...hit, thread }))),
  }
}

const mergePage = (current: ReadonlyArray<Thread>, page: ReadonlyArray<Thread>): ReadonlyArray<Thread> => {
  const known = new Set(current.map(thread => thread.id))
  return [...current, ...page.filter(thread => !known.has(thread.id))]
}

/** What the Active section reads its subagents from: the counts that name them and the threads the list holds. */
type ActiveInput = {
  readonly sort: SortChoice
  readonly listSort: ThreadSort
  readonly creatorFaces: Readonly<Record<string, CreatorFace>>
  readonly now: number
  readonly counts: Counts | null
  readonly filter: string
  readonly group: ThreadGroup
  readonly expandedParents: ReadonlyArray<string>
  readonly threads: ReadonlyArray<Thread>
  readonly childPages: Readonly<Record<string, { readonly threads: ReadonlyArray<Thread>; readonly next: string | null; readonly shown: number }>>
  readonly activeThreads: ReadonlyArray<Thread>
  /** The active subagent ids the server answered not found for: read once, never asked again while the list is open. */
  readonly activeGone: ReadonlyArray<string>
  /** The ids the active subagents read in flight serves; `null` when none runs. */
  readonly activeReading: string | null
  /** The rows a facts read answered without: drawn as the counts name them, since no answer is on its way. */
  readonly factsMissed: ReadonlyArray<string>
  /** The subagent threads the item under each opened row said it draws. */
  readonly childrenDrawn: Readonly<Record<string, ReadonlyArray<string>>>
  readonly finishedShown: ReadonlyArray<string>
  readonly waitingShown: ReadonlyArray<string>
  readonly runningSubagentsOnly: boolean
  readonly subagentsShown: number
} & ChildFolds

/** Every thread the list holds: its pages, the opened rows' subagent pages and the active subagents read for Active. */
const knownThreads = (model: Pick<ActiveInput, 'threads' | 'childPages' | 'activeThreads'>): ReadonlyArray<Thread> => [
  ...model.threads,
  ...Object.values(model.childPages).flatMap(page => page.threads),
  ...model.activeThreads,
]

/**
 * Whether the item under some row (`thread.row.children`) draws the row `key`, so its elements are the item's. A nested
 * key belongs to the item when `childrenDrawn[<parent thread>]` names its thread; a plain key in a list about projects
 * belongs to the list; in any other list, today's rule.
 */
const itemDraws = (
  model: {
    readonly childrenDrawn: Readonly<Record<string, ReadonlyArray<string>>>
    readonly group: ThreadGroup
    readonly project: string
    readonly layoutProjects: ReadonlyArray<string> | null
  },
  key: string,
) => {
  const at = key.indexOf('@')
  if (at !== -1) {
    const thread = threadIdOfRowKey(key)
    const under = key.slice(at + 1)
    return (model.childrenDrawn[threadIdOfRowKey(under)] ?? []).includes(thread)
  }
  return !aboutProjects(model) && Object.values(model.childrenDrawn).some(ids => ids.includes(threadIdOfRowKey(key)))
}

/** What the pointed row of such an item said of itself, while the card is that row's. */
const hoveredChildOf = (model: { readonly hoveredChild: HoveredRow | null }, id: string) => (model.hoveredChild?.id === id ? model.hoveredChild : undefined)

/** The thread whose card is drawn, over the list or at the head of a finger's row menu: its usage is read. `''` for none. */
const cardThread = (model: { readonly hover: HoverIntent; readonly hoveredChild: HoveredRow | null; readonly canHover: boolean; readonly menu: string }) => {
  if (model.hover.open === '') return model.canHover ? '' : threadIdOfRowKey(model.menu)
  const child = hoveredChildOf(model, model.hover.open)
  if (child !== undefined) return child.thread ?? ''
  return threadIdOfRowKey(model.hover.open)
}

/** What an opened row's subagents are drawn from. */
type ChildRowsInput = Pick<
  ActiveInput,
  | 'sort'
  | 'listSort'
  | 'creatorFaces'
  | 'now'
  | 'counts'
  | 'threads'
  | 'childPages'
  | 'activeThreads'
  | 'factsMissed'
  | 'childrenDrawn'
  | 'finishedShown'
  | 'waitingShown'
  | 'runningSubagentsOnly'
  | 'subagentsShown'
> &
  ChildFolds

/**
 * Which subagents an opened row draws, and which it holds back: the one reading the view, the keyboard and the Active
 * section share. A busy subagent is drawn once (owner 2026-12-23: working ones were drawn nowhere): by the item under the
 * row (`thread.row.children`) when that item said so, else nested here, whatever page of the finished ones is shown.
 *
 * One that waits on its own (a wake, its background jobs, a spent quota) is behind "N waiting" (owner 2026-12-23:
 * "we went from not enough to too many", 11 at work among far more rows): it goes on by itself, so it asks for nobody.
 * One that works, asks for the person or failed is never behind that line, nor is a waiting one with such a one below it.
 */
const childRows = (model: ChildRowsInput) => {
  const named = new Map((model.counts?.activeSubagents ?? []).map(entry => [entry.thread, entry.ancestors.at(-1)]))
  const byParent = new Map<string, Map<string, Thread>>()
  const hold = (parent: string | null | undefined, thread: Thread) => {
    if (parent === null || parent === undefined) return
    const held = byParent.get(parent) ?? new Map<string, Thread>()
    if (!held.has(thread.id)) held.set(thread.id, thread)
    byParent.set(parent, held)
  }
  for (const thread of model.threads) if (thread.archivedAt === null) hold(model.facts[thread.id]?.parent ?? named.get(thread.id), thread)
  for (const [parent, page] of Object.entries(model.childPages)) for (const thread of page.threads) hold(parent, thread)
  // One past its parent's page (a fleet's lead has hundreds of finished ones) is known because the counts name it.
  for (const thread of model.activeThreads) if (thread.archivedAt === null) hold(model.facts[thread.id]?.parent ?? named.get(thread.id), thread)

  const hasItem = pageRegistry.of().hasItems('thread.row.children')
  const drawnByItem = (parent: string) => new Set(hasItem && opensChildren(model, parent) ? (model.childrenDrawn[parent] ?? []) : [])
  const childrenOf = (parent: string): ReadonlyArray<Thread> => [...(byParent.get(parent)?.values() ?? [])]
  /** Works or waits by its facts, or by the counts while its facts are not read yet. */
  const busy = (id: string) => {
    const state = stateOfModel(model, id)
    return state === 'working' || state === 'waiting' || (model.facts[id] === undefined && named.has(id))
  }
  /**
   * A subagent Only running subagents still draws: one that runs, waits or failed, or has one below it that works, which
   * is drawn under it. A failure stays beside its running
   * parent until it is marked done, as the Failed section keeps one (owner 2026-12-20: drawn even once marked done,
   * a failed subagent could not be dismissed).
   */
  const lingering = (id: string) => {
    const parent = model.facts[id]?.parent
    const state = stateOfModel(model, id)
    if (!parent || model.facts[id]?.done || state === 'failed' || (state === 'waiting' && !waitsByItself(model, id))) return false
    return (model.recent[id]?.until ?? 0) > model.now
  }
  const stillDrawn = (id: string) => busy(id) || aboveBusy.has(id) || lingering(id) || (stateOfModel(model, id) === 'failed' && model.facts[id]?.done !== true)
  const waitsAlone = new Set((model.counts?.activeSubagents ?? []).flatMap(entry => (waitsByItself(model, entry.thread) ? [entry.thread] : [])))
  /** Each thread above a subagent that works or asks for the person, by the counts: they name one whose parent's page is not read. */
  const aboveBusy = new Set((model.counts?.activeSubagents ?? []).flatMap(entry => (waitsAlone.has(entry.thread) ? [] : entry.ancestors)))
  /** Whether a subagent waits on its own with nothing below it that works, asks for the person or failed. */
  const rests = (id: string): boolean =>
    !lingering(id) && waitsByItself(model, id) && !aboveBusy.has(id) && childrenOf(id).every(child => !stillDrawn(child.id) || rests(child.id))
  /** The resting subagents an opened row's "N waiting" line stands for. */
  const restingOf = (parent: string) => {
    const item = drawnByItem(parent)
    return childrenOf(parent).filter(child => !item.has(child.id) && rests(child.id))
  }
  const isInLine = (id: string) => {
    const facts = model.facts[id]
    return facts !== undefined && standsInLine(facts)
  }
  const waitingOf = (parent: string) => {
    const resting = restingOf(parent)
    const inLine = resting.filter(child => isInLine(child.id)).length
    return { inLine, waiting: resting.length - inLine }
  }
  /** Whether each of them stands in line or has a wake set for a known time: a job, a run or a quota without one promises nothing. */
  const resumeByThemselves = (parent: string) => restingOf(parent).every(child => isInLine(child.id) || typeof model.facts[child.id]?.wake?.at === 'number')
  /**
   * Whether an opened row keeps its finished subagents behind "N finished": a row the person opened always (owner
   * 2026-12-19: an orchestrator opened to rows finished hours ago), a row open because it runs while Only running ones is on.
   */
  const narrows = (parent: string) => !opensByItself(model, parent) || model.runningSubagentsOnly
  /** A change of mark never reorders the visible siblings. Only the two folded groups come after them. */
  const rank = (id: string) => {
    if (rests(id)) return 2
    return stillDrawn(id) ? 0 : 3
  }
  /** One the counts name whose state is still to be read: drawn now, a waiting one flashed among the running ones. */
  const unread = (id: string) => named.has(id) && stateUnread(model, id)
  const sort = sortOrder(model.sort, model.listSort)
  const naming = creatorNamingOf(model)
  const visibleOf = (parent: string): ReadonlyArray<Thread> => {
    const item = drawnByItem(parent)
    const all = !narrows(parent) || model.finishedShown.includes(parent)
    const waiting = model.waitingShown.includes(parent)
    const visible = childrenOf(parent).filter(child => !item.has(child.id) && !unread(child.id) && (rests(child.id) ? waiting : all || stillDrawn(child.id)))
    return [...ThreadRow.orderActive(visible, sort, naming)].sort((left, right) => rank(left.id) - rank(right.id))
  }
  /** The page's size bounds the finished ones only: any other is never behind Show more. */
  const shownOf = (parent: string) => {
    const visible = visibleOf(parent)
    return visible.slice(0, Math.max(model.childPages[parent]?.shown ?? model.subagentsShown, visible.filter(child => stillDrawn(child.id)).length))
  }
  /** Every subagent a row's chevron opens to: its loaded threads, or as many as the server counts. */
  const countOf = (parent: string) => Math.max(childrenOf(parent).length, model.facts[parent]?.subagents ?? 0)
  /**
   * The subagents behind the "N finished" line. Past a page with more to read, the count names finished ones not loaded
   * yet. A whole page held every subagent when it was read: one the count adds since was just made, and its row comes
   * with its facts. Counted as finished, it drew the line under the running ones and lifted a phone list.
   */
  const finishedOf = (parent: string) => {
    const item = drawnByItem(parent)
    const all = model.childPages[parent]?.next === null ? childrenOf(parent).length : countOf(parent)
    return Math.max(0, all - childrenOf(parent).filter(child => item.has(child.id) || stillDrawn(child.id)).length)
  }

  /**
   * A subagent open only because it runs, with nothing but finished ones to show: it reads as closed, its count beside its
   * title, instead of an "N finished" line under each running subagent (owner 2026-12-26).
   */
  const onlyFinished = (id: string) =>
    (model.facts[id]?.parent ?? null) !== null &&
    model.branches[id] === undefined &&
    opensByItself(model, id) &&
    narrows(id) &&
    visibleOf(id).length === 0 &&
    restingOf(id).length === 0 &&
    drawnByItem(id).size === 0

  return {
    childrenOf,
    stillDrawn,
    lingering,
    rests,
    narrows,
    visibleOf,
    shownOf,
    countOf,
    finishedOf,
    waitingOf,
    resumeByThemselves,
    drawnByItem,
    onlyFinished,
  }
}

/**
 * Remember only branches already drawn, before a live update can take their space. A quiet child never earns another
 * interval just because a sibling updated. An auto-open branch lasts for this list only, unlike an explicit opening.
 */
const rememberRows = (source: ChildRowsInput & RunsInput & { readonly painted: boolean }) => {
  if (!source.painted) return { branches: source.branches, recent: source.recent }
  const model = { ...source, facts: countedFacts(source) }
  const { now, waitingAfter } = waitClock(model)
  const recent: Record<string, Recent> = {}
  for (const [id, entry] of Object.entries(model.recent)) {
    if (entry.until > now && !model.facts[id]?.done && stateOfModel(model, id) !== 'failed') recent[id] = entry
  }
  const running = new Set<string>()
  const keep = (id: string, ancestors: ReadonlyArray<string>) => {
    if (waitingAfter === 0 || stateOfModel(model, id) !== 'working' || model.facts[id]?.done) return
    running.add(id)
    recent[id] = { until: now + waitingAfter, ancestors }
  }
  for (const entry of model.counts?.activeSubagents ?? []) keep(entry.thread, entry.ancestors)
  const branches: Record<string, Branch> = {}
  const parents = openedParents(model)
  if (parents.length === 0) return { branches, recent }
  const rows = childRows(model)
  const working = workingBelowOf(model)
  for (const id of parents) {
    if (rows.onlyFinished(id)) continue
    const before = model.branches[id]
    for (const child of rows.shownOf(id)) if (!running.has(child.id)) keep(child.id, [id])
    const waiting = rows.waitingOf(id)
    branches[id] = {
      waiting: before?.waiting === true || waiting.inLine + waiting.waiting > 0,
      finished: before?.finished === true || (rows.narrows(id) && rows.finishedOf(id) > 0 && rows.childrenOf(id).length > 0),
      summary: before?.summary === true || (working.get(id) ?? 0) > 0,
    }
  }
  return { branches, recent }
}

/**
 * Whether the counts name this subagent and its state is still to be read. They name working and waiting ones alike: drawn
 * now, nine that wait were listed under Running for a moment after every page load. A turn seen running needs no read.
 */
const stateUnread = (model: Pick<ActiveInput, 'factsMissed'> & Pick<DrawnInput, 'activity' | 'facts'>, threadId: string): boolean =>
  model.facts[threadId] === undefined && !model.factsMissed.includes(threadId) && !model.activity.some(entry => entry.threadId === threadId)

/**
 * The threads the counts name for this list: the active subagents, and under the Running filter every running thread, so
 * its rows are the ones "N running" counts (orchestrator 2026-12-24): a subagent that stalled and a thread on a page not
 * loaded yet were counted and drawn nowhere.
 */
const namedThreads = (model: Pick<ActiveInput, 'counts' | 'filter'>): Counts['activeSubagents'] => {
  const active = model.counts?.activeSubagents ?? []
  if (model.counts === null || !ListScope.states(model.filter).includes('working')) return active
  const known = new Set(active.map(entry => entry.thread))
  return [...active, ...model.counts.runningThreads.filter(entry => !known.has(entry.thread))]
}

/**
 * The subagents a turn works on at any depth that the Active section draws, each with its ancestors root first (owner
 * 2026-12-20: running grandchildren drew nowhere): each one no drawn row draws under it already. A parent the filter or
 * a folded section leaves out, one behind "N finished", or a line of the item under a row (it nests nothing) draws
 * no subagent, so its subagents are here. A manual fold keeps work on the parent's line. Otherwise
 * `RunningGroup.draws` follows the display choice. One that asks for the
 * person is never folded away. One that rests is not: its parent's "N waiting" line stands for it. The sections are the state grouping's, under All and Running.
 * The Running filter also draws here, in any grouping, a running thread no loaded page holds, and Needs you a subagent
 * that asks for the person: its parent is idle, so that filter leaves out the one row that would draw it.
 */
const activeSubagentRows = (model: DrawnInput): ReadonlyArray<{ readonly thread: Thread; readonly ancestors: ReadonlyArray<string> }> => {
  const states = ListScope.states(model.filter)
  const running = states.includes('working')
  const picks = running || states.includes('needs-you')
  if (model.counts === null || (readGroup(model) !== 'state' && !picks) || (states.length > 0 && !picks)) return []
  // A loaded thread of its own is a row already, also under a folded section.
  const listed = new Set(model.threads.map(thread => thread.id))
  const known = new Map(knownThreads(model).map(thread => [thread.id, thread]))
  const rows = childRows(model)
  const covered = new Set<string>()
  const visited = new Set<string>()
  const folded = new Set<string>()
  const cover = (parent: string): void => {
    if (visited.has(parent)) return
    visited.add(parent)
    if (!opensChildren(model, parent)) {
      folded.add(parent)
      return
    }
    for (const id of rows.drawnByItem(parent)) covered.add(id)
    for (const child of rows.shownOf(parent)) {
      covered.add(child.id)
      cover(child.id)
    }
  }
  if (aboutProjects(model)) {
    // A list about projects can draw a working lead as a top row, folded section or not: it is that row, never also a
    // subagent line. Its children stay covered only by the drawn roots' own cover below.
    const { threads, placeOf } = placesOf(model)
    for (const thread of threads) if (placeOf(thread) === 'row') covered.add(thread.id)
  }
  for (const root of drawnRoots(model)) cover(root.id)
  const named = namedThreads(model)
  const active = new Set(named.map(entry => entry.thread))
  // Only All keeps a quiet row. The explicit Running filter still means working now.
  const between = running
    ? []
    : Object.entries(model.recent).flatMap(([thread, entry]) => (active.has(thread) || !rows.lingering(thread) ? [] : [{ thread, ancestors: entry.ancestors }]))
  return [...named, ...between]
    .toSorted((left, right) => left.ancestors.length - right.ancestors.length)
    .flatMap(entry => {
      const thread = known.get(entry.thread)
      if (entry.ancestors.length === 0 && listed.has(entry.thread)) return []
      if (
        thread === undefined ||
        thread.archivedAt !== null ||
        covered.has(thread.id) ||
        stateUnread(model, thread.id) ||
        rows.rests(thread.id) ||
        !inScope(model, thread)
      )
        return []
      const underFolded = entry.ancestors.some(ancestor => folded.has(ancestor))
      const manual = underFolded && entry.ancestors.some(id => folded.has(id) && model.foldedParents.includes(id))
      if (
        !RunningGroup.draws(manual ? 'parents' : model.runningShows, {
          working: stateOfModel(model, thread.id) === 'working' || rows.lingering(thread.id),
          underFolded,
        })
      )
        return []
      // Drawn here, it draws its own opened subagents under it.
      covered.add(thread.id)
      cover(thread.id)
      return [{ thread, ancestors: entry.ancestors }]
    })
}

type FoldersInput = {
  readonly group: ThreadGroup
  readonly layout: ThreadLayout
  readonly placements: ReadonlyArray<FolderPlacement>
}

type MissingInput = Pick<ActiveInput, 'counts' | 'filter' | 'threads' | 'childPages' | 'activeThreads' | 'activeGone' | 'facts'> & FoldersInput

/** The threads the drawn folders hold: none under another grouping, which draws only what its pages brought. */
const placedIn = (model: FoldersInput): ReadonlyArray<string> => (readGroup(model) === 'folder' ? FolderTree.placedThreads(model.placements) : [])

/**
 * The threads the list sorts into its groups: its pages, and by folder the ones a folder holds that no page brought yet,
 * so a folder shows all it holds however old.
 */
const listedThreads = (model: Pick<ActiveInput, 'threads' | 'activeThreads'> & FoldersInput): ReadonlyArray<Thread> => {
  const placed = new Set(placedIn(model))
  if (placed.size === 0) return model.threads
  const paged = new Set(model.threads.map(thread => thread.id))
  return [...model.threads, ...model.activeThreads.filter(thread => placed.has(thread.id) && !paged.has(thread.id))]
}

/**
 * The threads the list names but holds none of yet, sorted: the active subagents and their ancestors the Active section
 * draws, the parents a subagent group is named by (owner 2026-12-20: "Parent thread 48359446" named a raw id), and what
 * the drawn folders hold.
 */
const missingThreads = (model: MissingInput): string => {
  const known = new Set(knownThreads(model).map(thread => thread.id))
  const gone = new Set(model.activeGone)
  const parents = model.threads.flatMap(thread => Option.toArray(Option.fromNullishOr(model.facts[thread.id]?.parent)))
  const wanted = [...namedThreads(model).flatMap(entry => [entry.thread, ...entry.ancestors]), ...parents, ...placedIn(model)]
  return [...new Set(wanted)]
    .filter(id => !known.has(id) && !gone.has(id))
    .sort()
    .join(',')
}

/**
 * The ids the Active section asks for now: a read that runs holds the key, as the facts read beside it does, so a counts
 * push while it runs neither cancels it nor asks its ids again (each restart cancelled every `threads.get` of the last
 * one before it answered), and an id the server says is gone is not asked for again.
 */
const activeKey = (model: MissingInput & Pick<ActiveInput, 'activeReading'>): string => model.activeReading ?? missingThreads(model)

/** What decides which loaded rows the list draws: its presets, grouping, folds, opened rows and search. */
type DrawnInput = SettleInput &
  ActiveInput & {
    readonly firstPage?: ReadonlyArray<string> | undefined
    readonly lastPage?: ReadonlyArray<string>
    readonly layout: ThreadLayout
    readonly folders: ReadonlyArray<ThreadFolder>
    readonly placements: ReadonlyArray<FolderPlacement>
    readonly runningShows: RunningShows
    readonly project: string
    readonly layoutProjects: ReadonlyArray<string> | null
    readonly collapsed: ReadonlyArray<string>
    readonly empty: ReadonlyArray<string>
    readonly activeThreadId: string
    readonly openThreadIds: ReadonlyArray<string>
    readonly factsRead: boolean
    readonly painted: boolean
    readonly lastSections: LastSections
    readonly query: string
    readonly hits: ReadonlyArray<ThreadSearchHit>
    readonly quietHead?: boolean
    readonly compact?: boolean
  }

type StandingInput = Pick<DrawnInput, 'activity' | 'facts' | 'counts' | 'now' | 'group' | 'project' | 'layoutProjects' | 'painted' | 'lastSections'>

/**
 * Where a row stands before the first reads answered (`painted`), so a page never waits for them to draw its threads
 * (owner 2026-12-24: a minute of grey rows while one machine was slow). By its facts or its live turn once those say so,
 * else where it last stood on this device, else with the rest under Earlier. A row whose facts are not read says so by its
 * mark (`unchecked`), wherever it stands. `child` for a subagent, which its parent draws.
 */
const standingOf = (model: StandingInput, thread: Thread, below: ReturnType<typeof belowOf>): ThreadSection | 'child' => {
  const last = model.lastSections[thread.id]
  const facts = model.facts[thread.id]
  if (thread.archivedAt !== null) return 'archived'
  const parentElsewhere = aboutProjects(model) && facts?.parentElsewhere === true
  if (!parentElsewhere && ((facts?.parent ?? null) !== null || (model.counts?.activeSubagents ?? []).some(entry => entry.thread === thread.id))) return 'child'
  const live = model.activity.some(entry => entry.threadId === thread.id)
  if (facts === undefined && (!live || last === 'pinned' || last === 'child')) return last ?? 'idle'
  return sectionIn(model, below, { id: thread.id, archived: false, facts })
}

/** Where each row whose facts are read stands now, as JSON: what this device keeps for the next first paint. `''` before it. */
const sectionsToKeep = (model: DrawnInput): string => {
  if (!model.painted) return ''
  const below = belowOf(model)
  const facts = settledFacts(model)
  return JSON.stringify(
    Object.fromEntries(
      model.threads.flatMap(thread => {
        const read = facts[thread.id]
        if (read === undefined || thread.archivedAt !== null) return []
        const section = sectionIn(model, below, { id: thread.id, archived: false, facts: read })
        return [[thread.id, read.parent === null || (aboutProjects(model) && read.parentElsewhere === true) ? section : 'child']]
      }),
    ),
  )
}

/**
 * Whether a state section is folded: its state group's header folds it, and every group starts open. A fold is the list's
 * own control — the board has none — so a section folded there still draws its column's cards.
 */
const sectionFolded = (model: Pick<DrawnInput, 'collapsed' | 'quietHead' | 'compact' | 'layout'>, section: Section) => {
  if (model.layout === 'board') return false
  const group = stateGroups.find(each => each.sections.includes(section))
  // Under the quiet head a section without a heading cannot unfold, so it never stays folded.
  if (group !== undefined && model.quietHead === true && model.compact !== true && phoneScreen() && group.key !== 'pinned') return false
  return group !== undefined && model.collapsed.includes(`section:${group.key}`)
}

/** Where the list draws each loaded row by its facts as they read now: a row, a subagent's, a draft or an orphan. */
const placesOf = (model: DrawnInput) => {
  const facts = settledFacts(model)
  const read = { activity: model.activity, facts, counts: model.counts, now: model.now }
  const threads = listedThreads(model).filter(thread => inScope({ ...model, facts }, thread))
  return { read, facts, threads, placeOf: rowPlacement(model, facts) }
}

const rowPlacement = (model: DrawnInput, facts: DrawnInput['facts']) => {
  const loaded = new Set(model.threads.map(thread => thread.id))
  const open = openThreads(model)
  const children = new Set(model.counts?.activeSubagents.map(entry => entry.thread))
  const paged = new Set([...(model.firstPage ?? []), ...(model.lastPage ?? [])])
  return (thread: Thread) => {
    // A feed insertion carries no parent, nor does a page: one read again while a tree is at work can bring the subagent
    // made a moment ago, still empty, before its facts name its parent. Wait for that row's placement before adding a
    // root or an empty draft, whose folded line under every row lifts a list with its newest rows at the bottom.
    if (
      children.size > 0 &&
      model.factsRead &&
      (!paged.has(thread.id) || model.empty.includes(thread.id)) &&
      facts[thread.id] === undefined &&
      !model.factsMissed.includes(thread.id) &&
      !open.includes(thread.id) &&
      thread.archivedAt === null
    )
      return 'pending'
    // Counts can name a new child before its first facts read. Never draw it above its own tree.
    if (thread.archivedAt === null && children.has(thread.id) && !(aboutProjects(model) && facts[thread.id]?.parentElsewhere)) return 'child'
    return ThreadSections.placeOf({
      facts: facts[thread.id],
      listed: parent => loaded.has(parent),
      emptyMarked: model.empty.includes(thread.id),
      open: open.includes(thread.id),
      archived: thread.archivedAt !== null,
      byProject: aboutProjects(model),
    })
  }
}

/** The groups the list makes of its top rows, for whoever only asks which of them are folded. */
const foldableGroups = (model: DrawnInput, rows: ReadonlyArray<Thread>): ReadonlyArray<ThreadProjectGroup> => {
  switch (readGroup(model)) {
    case 'host':
      return ThreadRow.hostGroups(rows, model.collapsed)
    case 'creator':
      // Only the keys matter here: which creator's group is folded.
      return ThreadRow.creatorGroups(rows, model.collapsed, 'recent', ThreadRow.creatorNaming({ reader: viewer, names: {} }))
    case 'folder':
      return FolderTree.groups({ folders: model.folders, placements: model.placements, threads: rows, collapsed: model.collapsed, order: each => each })
    default:
      return ThreadRow.projectGroups(rows, model.collapsed)
  }
}

/** The top rows the list draws now: those of its open sections or groups. */
const drawnRoots = (model: DrawnInput): ReadonlyArray<Thread> => {
  const { read, facts, threads, placeOf } = placesOf(model)
  const rows = threads.filter(thread => placeOf(thread) === 'row')
  if (readGroup(model) === 'none') return rows
  if (readGroup(model) !== 'state') return foldableGroups(model, rows).flatMap(group => (group.collapsed ? [] : group.threads))
  const below = belowOf(read)
  return rows.filter(
    thread =>
      !sectionFolded(
        model,
        sectionIn(read, below, { id: thread.id, archived: thread.archivedAt !== null, facts: facts[thread.id] ?? unreadPlacement(model, thread) }),
      ),
  )
}

/**
 * The loaded rows the list draws now: the rows of its open sections or groups, the opened extra groups' rows, and the
 * subagents under each opened row that is drawn, either every loaded one (`'loaded'`, what the list asks the server
 * about) or only those on screen (`'shown'`, what a batch may touch). A folded Done thus costs nothing.
 */
const drawnRows = (source: DrawnInput & { readonly held?: Places | null }, nests: 'loaded' | 'shown' = 'loaded'): ReadonlySet<string> => {
  const model = source.held ? { ...source, ...source.held } : source
  if (model.query.trim() !== '') return new Set(model.hits.map(hit => hit.thread.id))
  // The first sections already offer checkboxes. Use their actual placement until the facts settle.
  if (readGroup(model) === 'state' && !model.painted && nests === 'shown') {
    const below = belowOf(model)
    const { threads, placeOf } = placesOf(model)
    return new Set(
      threads.flatMap(thread => {
        const section = standingOf(model, thread, below)
        return section !== 'child' && !sectionFolded(model, section) && placeOf(thread) === 'row' ? [thread.id] : []
      }),
    )
  }
  if (readGroup(model) === 'state' && !model.factsRead) return new Set()
  const { facts, threads, placeOf } = placesOf(model)
  const extras = threads.filter(thread => {
    const place = placeOf(thread)
    if (place === 'draft') return model.collapsed.includes('extra:drafts')
    return place === 'orphan' && model.collapsed.includes(`extra:parent:${facts[thread.id]?.parent ?? ''}`)
  })
  const { childrenOf, shownOf, drawnByItem } = childRows({ ...model, facts })
  const nested = (id: string): ReadonlyArray<string> =>
    nests === 'loaded' ? childrenOf(id).map(child => child.id) : [...shownOf(id).map(child => child.id), ...drawnByItem(id)]
  const withOpened = (level: ReadonlyArray<string>, drawn: ReadonlySet<string>): ReadonlySet<string> => {
    const children = level
      .filter(id => opensChildren(model, id))
      .flatMap(nested)
      .filter(id => !drawn.has(id))
    return children.length === 0 ? drawn : withOpened(children, new Set([...drawn, ...children]))
  }
  const active = readGroup(model) === 'state' && sectionFolded(model, 'active') ? [] : activeSubagentRows(model).map(entry => entry.thread)
  const top = [...drawnRoots(model), ...extras, ...active].map(thread => thread.id)
  return withOpened(top, new Set(top))
}

/**
 * The rows whose facts the list asks for, sorted: each row never read (its age only guesses its section: an old pinned
 * row or one waiting on an approval is not Done) and each drawn row, once per facts version. A row read under a folded
 * section is read again only once it is drawn.
 */
/**
 * The presence items Display's People turns off (owner 2026-12-20): who is on a row now, and Here now under the list.
 * Named by id, since presence is another plugin; a page without it lists neither, and its switches stay away.
 */
const presenceOnRows = 'presence.row-avatars'
const hereNowSection = 'presence.here-now'

/**
 * The creators of every loaded row of this installation, sorted and comma-joined: what `row-creator.ts` asks faces for,
 * while Display's Who started it is on. A paired server's row is that machine's own participant, which its chip already
 * names. An agent is asked too (M35): a server that answers its `agent` draws its square face on the row.
 */
const creatorIds = (
  model: Pick<ActiveInput, 'threads' | 'childPages' | 'activeThreads'> & {
    readonly creators: boolean
    readonly listDisplayLoaded: boolean
    readonly by: string
    readonly sort: SortChoice
    readonly listSort: ThreadSort
    readonly group: ThreadGroup
    readonly layout: ThreadLayout
  },
): string =>
  // Started by, the creator order and its groups name the creators too, whether the rows draw faces or not.
  (model.creators && model.listDisplayLoaded) || model.by !== '' || sortOrder(model.sort, model.listSort) === 'creator' || readGroup(model) === 'creator'
    ? [...new Set(knownThreads(model).flatMap(thread => (ThreadRow.hostOf(thread.id) === '' ? [thread.createdBy.id] : [])))].sort().join(',')
    : ''

const wantedFacts = (model: DrawnInput & { readonly factsVersion: number; readonly factsAt: Readonly<Record<string, number>> }) => {
  const drawn = drawnRows(model)
  const loaded = knownThreads(model).map(thread => thread.id)
  return [...new Set(loaded)]
    .filter(id => (model.facts[id] === undefined || drawn.has(id)) && model.factsAt[id] !== model.factsVersion)
    .sort()
    .join(',')
}

/** Whether a row counts more subagents than the pages loaded: what its own subagent page brings is not drawn yet. */
const countsUnloadedChildren = (model: Pick<DrawnInput, 'threads' | 'facts'>, parent: string) =>
  (model.facts[parent]?.subagents ?? 0) > model.threads.filter(thread => model.facts[thread.id]?.parent === parent).length

type PaintInput = DrawnInput & {
  readonly countsReading: boolean
  readonly threadsAsked: string
  readonly listDisplayLoaded: boolean
}

/**
 * Whether a first read the state sections draw from has not answered: the rows' facts, the counts (Running's subagents),
 * the threads those name and their states, and each drawn opened row's subagent page. Drawn before them, the sections re-arranged for
 * seconds after a reload as each landed (owner 2026-12-20, :7340).
 */
const firstPaintPending = (model: PaintInput) => {
  const missing = missingThreads(model)
  const known = new Set(knownThreads(model).map(thread => thread.id))
  const drawn = drawnRows(model)
  return (
    !model.factsRead ||
    !model.listDisplayLoaded ||
    (model.counts === null && model.countsReading) ||
    (missing !== '' && missing !== model.threadsAsked) ||
    namedThreads(model).some(entry => known.has(entry.thread) && stateUnread(model, entry.thread)) ||
    openedParents(model).some(parent => model.childPages[parent] === undefined && drawn.has(parent) && countsUnloadedChildren(model, parent))
  )
}

/** The `painted` an update leaves: once drawn, the sections never go back to the skeleton. */
const paintedAfter = (model: PaintInput) => model.painted || !firstPaintPending(model)

/** An archived row is read-only, so a batch never takes one: the Archived view offers no selection at all. */
const selectableThreads = (model: DrawnInput): ReadonlySet<string> => {
  const drawn = drawnRows(model, 'shown')
  return new Set(
    knownThreads(model)
      .filter(thread => thread.archivedAt === null && drawn.has(thread.id))
      .map(thread => thread.id),
  )
}

/** What the list does with one step of a mouse's band (`drag-select.ts`): one message per tag, and nothing else. */
const bandMessage = (step: BandStep) =>
  Match.valueTags(step, {
    Began: ({ row }) => ThreadListMessage.BeganBand({ row }),
    Passed: ({ rows, add }) => ThreadListMessage.PassedRow({ rows, add }),
    Ended: () => ThreadListMessage.EndedBand(),
    Cancelled: () => ThreadListMessage.CancelledBand(),
  })

/** What of the batch stays drawn: a row that leaves the screen leaves the batch with it. */
const selectionLeft = (model: DrawnInput & { readonly held?: Places | null; readonly selected: ReadonlyArray<string> }) => {
  const drawn = selectableThreads(model)
  return model.selected.filter(id => drawn.has(id))
}

// Freeze the ids on submit. A late answer may narrow the selection but never add a row.
const selectionAction = (
  model: DrawnInput & { readonly selected: ReadonlyArray<string> },
  action: 'archive' | 'done',
  checked?: { readonly threadIds: ReadonlyArray<string>; readonly facts: ReadonlyArray<Facts> },
) => {
  const threadIds = selectionLeft(model).filter(id => checked === undefined || checked.threadIds.includes(id))
  const read = new Map(checked?.facts.map(row => [row.thread, row]))
  const missing = threadIds.filter(id => model.facts[id] === undefined && !read.has(id))
  if (checked === undefined && missing.length > 0) return { command: CheckSelection.make({ action, threadIds, missing }), error: '' }
  // A selected child may be loaded only under its parent or in the active set.
  const rows = knownThreads(model)
  const busy: Array<string> = []
  const selection = threadIds.filter(id => {
    if (missing.includes(id)) return false
    const state = stateOfModel(model, id)
    const answer = read.get(id)?.state
    if (state !== 'working' && state !== 'waiting' && answer !== 'working' && answer !== 'waiting') return true
    const reason = state === 'waiting' || answer === 'waiting' ? 'waiting' : 'working'
    busy.push(`${titleOf(rows, id)} is ${reason}.`)
    return false
  })
  const names = missing.map(id => titleOf(rows, id))
  const error = [
    busy.join(' '),
    names.length > 0 ? `Could not check status for ${names.join(', ')}.` : '',
    busy.length + names.length > 0 ? 'Left selected. Try again later.' : '',
  ]
    .filter(Boolean)
    .join(' ')
  const first = selection[0]
  if (first === undefined) return { command: undefined, error }
  const command = action === 'archive' ? ArchiveSelected.make({ threadIds: selection }) : MarkThread.make({ threadId: first, mark: 'done', selection })
  return { command, error }
}

/** A change nobody pressed for keeps the rows it leaves on screen selected; nothing selected does no work. */
const selectionAfter = (model: DrawnInput & { readonly selected: ReadonlyArray<string> }, next: Partial<DrawnInput>): ReadonlyArray<string> =>
  model.selected.length === 0 ? model.selected : selectionLeft({ ...model, ...next })

/** The title the notice names a row by; the row is still drawn unless it was archived, so the id is the last resort. */
const titleOf = (threads: ReadonlyArray<Thread>, threadId: string): string => threads.find(thread => thread.id === threadId)?.title ?? threadId

/** The receipt a purge leaves: the row that went, and that it is not coming back. */
const purgeToastText = (title: string, forks: { readonly gone: number; readonly left: number }): string => {
  const counted = (count: number) => (count === 1 ? '1 fork' : `${count} forks`)
  const left = forks.left === 0 ? '' : ` ${counted(forks.left)} with unfinished work stayed.`

  return `Purged “${title}”${forks.gone === 0 ? '' : ` and ${counted(forks.gone)}`} for good.${left}`
}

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
  phone: { minHeight: 'tap' },
} as const

/** The open row's wash puts `fg-subtle` under 4.5:1 (4.21 light, 4.22 dark): its quiet text steps up to `fg-muted`. */
const onActiveRow = { '[data-active="true"] &': { color: 'fg-muted' } } as const

const modelSlotBase = { display: 'inline-flex', alignItems: 'center', gap: 0.75, flex: 'none' } as const

const ageBase = { minWidth: '26px', color: 'fg-muted', fontSize: 'xs', textAlign: 'right', ...onActiveRow, fontVariantNumeric: 'tabular-nums' } as const

const listBase = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  overflowY: 'auto',
  paddingTop: 0,
  paddingInline: 1,
  // The Archived foot sits right under the rows with its own edge and padding: room here drew a gap above it.
  paddingBottom: 0,
  // A phone: iOS's 16 px margins, room under the last row for the round New button, and one mark for a waiting row
  // (its dot), not the dot and the inbox's count (visual council round 5).
  phone: {
    paddingInline: 2,
    '&::after': { content: '""', flex: 'none', height: '72px' },
    '& [id$="section-rows-needs-you"] [data-part="unread"]': { display: 'none' },
  },
} as const

/** Under the quiet head everything starts on one edge, 16 px in: the title, the order, the sections and the rows. */
const quietListBase = {
  ...listBase,
  // No foot under the quiet head, so the last row keeps its room above the panel's edge.
  paddingBottom: 1,
  // The rows and the bar bleed to the list's edges by its own 8 px, not the 16 px of a plain list.
  phone: { ...listBase.phone, paddingInline: 1, '& [data-list-rows], & [data-list-bar]': { marginInline: -1, paddingInline: 1 } },
  '& [data-section] > button': { paddingInline: 1 },
  '& [data-project] > div > button:first-child, & [data-host] > div > button, & [data-started-by] > div > button': { paddingInline: 1 },
  // The needs-you rows sit on one band that bleeds past the list's gutter to both edges, their text still 16 px in.
  '& [data-section="needs-you"]': {
    backgroundColor: 'bg-sidebar',
    borderRadius: 0,
    borderWidth: 0,
    marginBlock: 0,
    marginInline: -1,
    paddingInline: 1,
  },
  '& [data-thread]': { paddingBlock: 0 },
  '& [data-thread] > div > button:first-of-type': { minHeight: '64px', paddingInline: 1 },
  '& [data-part="row-title"]': { fontSize: 'base', fontWeight: 'medium' },
  '& [data-part="row-state"], & [data-part="row-detail"]': { fontSize: 'sm' },
  '& [data-part="row-age"]': { fontSize: 'sm', color: 'fg-muted' },
  '& [data-extra-group] > div': { paddingInline: 0, color: 'fg-muted' },
  '& [data-extra-group] > div > button:first-child': { paddingInline: 1, color: 'fg-muted', fontSize: 'base', fontWeight: 'normal' },
  '& [data-extra-group] > div > button:first-child > span:first-child': { flex: '0 1 auto', minWidth: 0 },
  '& [data-extra-group] > div > button:first-child > span:last-child': { marginInlineStart: 'auto' },
} as const

/** The width the `phone:` styles take, for a control a wider page would offer for nothing. */
const phoneScreen = (): boolean => globalThis.matchMedia?.('(max-width: 767px)').matches ?? false

/** The states a phone's filter row always offers (the View menu keeps the rest), and how many projects follow them. */
const rowStates: ReadonlyArray<ThreadFilter> = ['needs-you', 'working', 'waiting', 'unread', 'settled']
const rowProjects = 6

/** The palette's shortcut as this keyboard writes it (`Mod+K` in the shell's grammar). */
const paletteKey = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '') ? '⌘K' : 'Ctrl K'

/** The hover card's words wrap and stop after a few lines; each says how many. */
const cardLines = { minWidth: 0, display: '-webkit-box', WebkitBoxOrient: 'vertical', overflowWrap: 'anywhere' } as const
const fourLines = { overflow: 'hidden', WebkitLineClamp: '4' } as const
const threeLines = { overflow: 'hidden', WebkitLineClamp: '3' } as const

const styles = {
  /** The panel's body: the list fills it, the other plugins' sections sit under it. */
  host: css.class({
    display: 'flex',
    flex: 1,
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    minWidth: 0,
    // A band over the rows is a gesture, not a selection of their text (`drag-select.ts` marks the island while it draws).
    '&[data-banding]': { userSelect: 'none' },
    '&[data-banding] *': { userSelect: 'none' },
  }),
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
  /** A phone, for one hand: the list itself holds still between its head and its bar, and only `rows` scrolls. */
  held: css.class({ phone: { flex: '1 1 0', overflow: 'hidden', paddingBottom: 0, '&::after': { display: 'none' } } }),
  /**
   * Nothing of its own on a wide page. On a phone it scrolls; with Newest at the bottom (`data-bottom`) it starts at the bar
   * and the first thread is the lowest one.
   */
  rows: css.class({
    display: 'contents',
    phone: {
      display: 'flex',
      flexDirection: 'column',
      '&[data-bottom]': { flexDirection: 'column-reverse' },
      flex: '1 1 0',
      minHeight: 0,
      $raw: { marginInline: '-16px' },
      paddingInline: 2,
      overflowX: 'hidden',
      overflowY: 'auto',
      overscrollBehaviorY: 'contain',
      scrollPaddingTop: '44px',
      '& > *': { flex: 'none' },
      '& > [data-thread-list-empty], & > [id$="threads-empty-block"]': { marginBlock: 'auto' },
    },
  }),
  /** The controls a thumb reaches for, under the rows on a phone: notices, filters, then the search. */
  bar: css.class({
    display: 'contents',
    phone: {
      order: 1,
      display: 'flex',
      flexDirection: 'column',
      flex: 'none',
      minWidth: 0,
      $raw: { marginInline: '-16px' },
      paddingInline: 2,
    },
  }),
  barDrawn: css.class({ phone: { marginTop: 1, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', paddingTop: 0.5 } }),
  /**
   * A phone's blocks grow up from the bar with Newest at the bottom: each `li` says its place (`--at`), so a thread keeps its
   * subagents under it and a group its heading over its rows, which a reversed column would turn round. The heading of the
   * rows in view stays, in either order.
   */
  risen: css.class({
    phone: {
      '[data-bottom] &': { '& > li': { $raw: { order: 'calc(-1 * var(--at, 0))' } } },
      '& > li[data-section] > button, & > li:is([data-project], [data-host], [data-started-by], [data-extra-group]) > div': {
        position: 'sticky',
        top: 0,
        zIndex: 2,
        backgroundColor: 'bg',
      },
    },
  }),
  searchBox: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 2,
    flex: 'none',
    marginBottom: 1,
    color: 'fg-subtle',
    '[data-threads-panel] &': { phone: { order: 1, marginBottom: 0.5 } },
    // New floats over the bar's end when the phone's bar does not hold it.
    'body:has(#phone-nav:not([data-phone-dock]) #phone-nav-new:not([data-phone-nav-item])) [data-list-bar] &': {
      phone: { $raw: { marginInlineEnd: '64px' } },
    },
  }),
  whole: css.class({ display: 'contents' }),
  searchKey: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: '6px',
    marginBlock: 'auto',
    height: '18px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    lineHeight: 'none',
    display: 'flex',
    alignItems: 'center',
    pointerEvents: 'none',
    touch: { display: 'none' },
    phone: { display: 'none' },
  }),
  searchIcon: css.class({ position: 'absolute', top: 0, bottom: 0, left: '10px', display: 'flex', alignItems: 'center', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '30px',
    paddingBlock: 0,
    paddingLeft: 4,
    // Room for the palette key drawn at the right edge.
    $raw: { paddingRight: '52px' },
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
    phone: { height: 'tap' },
  }),
  empty: css.class({ marginBlock: 1, marginInline: 1.25, color: 'fg-subtle', fontSize: 'sm' }),
  groups: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0, listStyle: 'none' }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0 }),
  groupHeader: classes(
    phoneLookHooks.groupHead,
    css.class({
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
      // A phone's section heads are muted labels no larger than the rows, under the list's 18 px title (toolbar council
      // round 6, 2026-12-18; the settings nav's headings follow the same rule).
      phone: { minHeight: 'tap', fontSize: 'sm', fontWeight: 'semibold' },
    }),
  ),
  groupLabel: css.class({ flex: 1, minWidth: 0 }),
  /**
   * A phone's one-tap filters (Telegram's folders over the chats): one row that scrolls sideways past both edges, so it
   * costs the list 44 px however many projects there are. None on a wide page, whose View menu is one press away.
   */
  filterRow: css.class({
    display: 'none',
    phone: {
      display: 'flex',
      flex: 'none',
      // The last chips fade out at the edge, which says that more follow; the end padding keeps the very last clear of it.
      paddingLeft: 2,
      paddingRight: 3,
      $raw: { marginInline: '-16px' },
      maskImage: 'linear-gradient(to right, black calc(100% - 24px), transparent)',
      overflowX: 'auto',
      overscrollBehaviorX: 'contain',
      scrollbarWidth: 'none',
    },
    // New floats over the bar's end when the phone's bar does not hold it: the chips end where the search ends.
    'body:has(#phone-nav:not([data-phone-dock]) #phone-nav-new:not([data-phone-nav-item])) [data-list-bar] &': {
      phone: { $raw: { marginInlineEnd: '64px' } },
    },
  }),
  /** The 44 px thumb target around a 32 px chip; the padding is the gap, so no press falls between two chips. */
  filterChip: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: 'none',
    minHeight: '44px',
    minWidth: '44px',
    paddingInline: 0.5,
    paddingBlock: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    userSelect: 'none',
    touchAction: 'manipulation',
    '&:first-child': { paddingInlineStart: 0 },
    '&[aria-pressed="true"]': { color: 'accent-ink', fontWeight: 'medium' },
    '& > span': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 0.5,
      width: '100%',
      height: '32px',
      paddingInline: 1,
      borderWidth: '1px',
      borderStyle: 'solid',
      // Only a chosen chip has an edge: several can be chosen at once, and they stand out of a quiet row.
      borderColor: 'transparent',
      borderRadius: 'sm',
      backgroundColor: 'bg-muted',
    },
    '&[aria-pressed="true"] > span': { borderColor: 'accent', backgroundColor: 'accent-subtle' },
    '&:active > span': { backgroundColor: 'bg-active' },
  }),
  /** Between the states and the projects: two kinds of filter, which combine. */
  filterRowRule: css.class({ flex: 'none', alignSelf: 'center', width: '1px', height: '20px', marginInline: 0.5, backgroundColor: 'border' }),
  /** A phone's summary cards: none on a wide page, whose sections sit in a sidebar already in view. */
  summary: css.class({
    display: 'none',
    phone: {
      display: 'grid',
      gridAutoFlow: 'column',
      gridAutoColumns: 'minmax(0, 1fr)',
      gap: 1,
      marginBlock: 1,
      // A card already counts its section: the section's heading does not count it again (visual council round 9).
      '& ~ * :is([id$="section-needs-you"], [id$="section-running"], [id$="section-earlier"]) > [data-part="section-count"]': { display: 'none' },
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
  // A group's count beside its title: a quiet number, never a pill.
  groupCount: css.class({ flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  /** A state group's title (Needs you, Running, Earlier): sentence case like every label, DESIGN.md "Principles" 3. */
  sectionTitle: css.class({ flex: 'none', minWidth: 0, maxWidth: '80%', fontWeight: 'semibold' }),
  /** A group's fold mark: shown while the pointer is on the header, and always once the group is folded. */
  foldChevron: css.class({
    flex: 'none',
    marginLeft: 'auto',
    opacity: 0,
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    _groupHover: { opacity: 1 },
    '[aria-expanded="false"] > &': { opacity: 1 },
    touch: { opacity: 1 },
  }),
  groupIcon: css.class({ flex: 'none', color: 'fg-subtle' }),
  threads: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    borderRadius: 'lg',
    _hover: { '&:not([data-active="true"]):not([data-open="true"])': { backgroundColor: 'bg-hover' } },
    '&:not([data-active="true"]):not([data-open="true"]):focus-within': { backgroundColor: 'bg-hover' },
    // The open thread is a filled card with a hairline edge, as the Doop sidebar draws it (owner 2026-12-17).
    '&[data-active="true"]': { backgroundColor: 'bg-active', outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'border-strong', outlineOffset: '-1px' },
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
  /** The row's own block holds the title's stretched press area (`select::after`): it ends here, so the subagent lines a
   * plugin draws under it (`thread.row.children`) take their own clicks instead of opening this row. */
  rowMain: css.class({ position: 'relative', display: 'flex', alignItems: 'flex-start', minWidth: 0 }),
  rowRegular: css.class({ paddingBlock: 0.25 }),
  /** The two-line row beside its 36 px project picture: no frame round it, time at the right. */
  rowLarge: css.class({ paddingBlock: 0 }),
  rowMainLarge: css.class({ alignItems: 'center' }),
  largeSelect: css.class(selectBase, {
    alignItems: 'center',
    gap: 1.5,
    minHeight: '64px',
    paddingBlock: 1,
    paddingInline: 1.5,
    phone: { minHeight: '64px' },
  }),
  largePicture: css.class({ flex: 'none', display: 'inline-flex' }),
  largeBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: 1, minWidth: 0 }),
  largeTitle: css.class({ fontSize: 'base', fontWeight: 'medium', lineHeight: 'snug' }),
  largeState: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg-subtle', fontSize: 'sm' }),
  largeStateText: css.class({ minWidth: 0 }),
  largeStateFailed: css.class({ color: 'danger-ink' }),
  largeAge: css.class({ flex: 'none', alignSelf: 'center' }),
  /** The logo and the age, on the title's line: the quick actions take their place while the row is pointed at. */
  trail: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    justifyContent: 'flex-end',
    // Never narrower than the hover tools drawn over it, so they never cover the subagent count beside it.
    boxSizing: 'border-box',
    minWidth: '60px',
    height: '32px',
    paddingRight: 1.25,
    pointerEvents: 'none',
    wide: { _groupHover: { visibility: 'hidden' }, _groupFocusWithin: { visibility: 'hidden' } },
    // A finger's row keeps its tools in the flow, after the trail: nothing to make room for.
    touch: { minWidth: 0 },
    phone: { height: 'tap', minWidth: 0 },
  }),
  rowTools: css.class({
    position: 'absolute',
    top: 0,
    right: '4px',
    zIndex: 2,
    display: 'flex',
    alignItems: 'center',
    height: '32px',
    opacity: 0,
    pointerEvents: 'none',
    _groupHover: { opacity: 1, pointerEvents: 'auto' },
    _groupFocusWithin: { opacity: 1, pointerEvents: 'auto' },
    // A finger has no hover: the actions stay in the row's flow, after its age.
    touch: { position: 'static', opacity: 1, pointerEvents: 'auto' },
    // A phone opens a row's actions with a long press and runs Done with a swipe (the shell's `row-press.ts`; visual
    // council rounds 4–7: a ⋯ on every row is noise). The buttons stay, unseen: a screen reader and a keyboard keep them.
    phone: {
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      opacity: 0,
      pointerEvents: 'none',
      // Done goes; the ⋯ keeps its button (focus comes back to it from the menu) and loses only its mark.
      '& > :not([data-row-actions]), & > [data-row-actions] > span': { visibility: 'hidden' },
      _focusWithin: {
        position: 'static',
        width: 'auto',
        height: 'tap',
        overflow: 'visible',
        opacity: 1,
        '& > :not([data-row-actions]), & > [data-row-actions] > span': { visibility: 'visible' },
      },
    },
  }),
  /** A parent's `⌄ 5`: above the title's press area, so it folds the subagents instead of opening the row. */
  childToggle: css.class({
    position: 'relative',
    zIndex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 0.25,
    flex: 'none',
    height: '32px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { height: 'tap', minWidth: 'tap', justifyContent: 'center' },
  }),
  /** The maker's logo keeps its column whether or not the row has a model, so the ages line up. */
  /** At least one logo wide, and as wide as a route's two logos (provider, maker) so the second never covers the age. */
  modelSlot: css.class({ ...modelSlotBase, minWidth: '16px' }),
  /**
   * With names on: the name, cut past 88px, then the logo at the column's edge beside the age, so logos line up down the
   * list and a short name takes only its own room (owner 2026-12-20). Its own class rather than an override of
   * `modelSlot`'s width: two atomic widths on one element resolve by sheet order. Its left margin keeps a subagent count
   * from reading as part of the name.
   */
  modelNamed: css.class({ ...modelSlotBase, maxWidth: '88px', minWidth: 0, marginLeft: 1.5 }),
  modelName: css.class({ minWidth: 0, color: 'fg-subtle', fontSize: 'xs', ...onActiveRow }),
  /** Regular density's second line, under the title: what the run does, or what it asks in the attention colour. */
  detail: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, paddingBottom: 0.75, $raw: { marginTop: '-4px' } }),
  detailText: css.class({ flex: 1, minWidth: 0, color: 'fg-subtle', fontSize: 'sm', ...onActiveRow }),
  // Beside its parents' names what a row waits for is read whole: the names give way first.
  detailParents: css.class({ flex: '0 9999 auto', minWidth: '40px' }),
  detailBeside: css.class({ flex: '0 1 auto' }),
  glyphSpacer: css.class({ visibility: 'hidden' }),
  detailAsks: css.class({ color: 'warning-ink' }),
  /** Compact density's words beside the title: never more than two fifths of the line, so the title keeps its room. */
  rowNote: css.class({ flex: '0 1 auto', minWidth: 0, maxWidth: '40%', fontSize: 'sm' }),
  // Only a parent name yields space to the task. Keep requests and job status readable.
  parentNote: css.class({ flex: '0 9999 auto', minWidth: '40px', maxWidth: '40%', fontSize: 'sm' }),
  rowNoteQuiet: css.class({ color: 'fg-subtle', ...onActiveRow }),
  /** The row hover card: hidden on a touch or phone surface, and it fades in as the context column's peek does. */
  rowCard: css.class({
    width: 'max-content',
    minWidth: '200px',
    maxWidth: '300px',
    animation: 'enter 120ms ease-out both',
    touch: { display: 'none' },
    phone: { display: 'none' },
  }),
  /** The whole title, which the row may cut, on up to four lines. */
  cardHead: css.class({ alignItems: 'flex-start' }),
  cardTitle: css.class(cardLines, fourLines),
  cardTask: css.class(cardLines, threeLines),
  // The title's button covers the whole row (its `::after`): a press on the logo or the age opens the row too, while the
  // chevron and the quick actions sit above it.
  select: css.class(selectBase, {
    alignItems: 'flex-start',
    paddingBlock: 0,
    paddingRight: 0.5,
    '&::after': { content: '""', position: 'absolute', inset: 0, borderRadius: 'lg' },
  }),
  hitSelect: css.class(selectBase, {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 'px',
    overflow: 'hidden',
    $raw: { paddingBlock: '7px', paddingRight: '44px' },
  }),
  title: css.class({ flex: 1, minWidth: 0, '&:has(+ [data-parent-name])': { flex: '1 1 auto' } }),
  // A finished thread's title steps back, as DSH's does; its check says why.
  titleDone: css.class({ color: 'fg-muted' }),
  // Marked done or settled: a step quieter than a finished turn's title, so Earlier tells the two apart (owner 2026-12-21).
  titlePutAway: css.class({ color: 'fg-subtle' }),
  // A row that asks for the person steps forward: the eye finds it without reading the glyphs.
  titleAttention: css.class({ fontWeight: 'semibold' }),
  snippet: css.class({ display: 'block', width: '100%', color: 'fg-subtle', fontSize: 'xs', ...onActiveRow }),
  age: css.class(ageBase),
  creator: css.class({ flex: 'none', maxWidth: '7rem', color: 'fg-subtle', fontSize: 'xs', ...onActiveRow }),
  /** Beside the title of a thread another installation shared: a quiet word, not a colour or a pill. */
  remote: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', ...onActiveRow }),
  glyph: ThreadGlyph.style,
  /** The row's lines: the title's, then (regular density) what the run does or asks. */
  lines: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, lineHeight: 'snug', phone: { fontSize: 'field' } }),
  line: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    phone: { minHeight: 'tap' },
    // Let only visible badges take a flex gap. Each island keeps its host even when its badge is hidden.
    '& > [data-slot-item]': { display: 'contents' },
  }),
  /** The room the creator's face (`row-creator.ts`) takes on the title's line, its 16 px less the 4 px it tucks under the glyph's gap: a detail line under a faced row still starts at the title. */
  faceSpacer: css.class({ flex: 'none', width: '12px' }),
  // A project's colour dot (views-and-projects VP12), the tone its bubble wears in the rail.
  rowProjectIcon: css.class({ flex: 'none', display: 'inline-flex' }),
  projectIconRoom: css.class({ flex: 'none', width: '16px' }),
  projectDot: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'full' }),
  // A row whose machine did not answer: its last-known state, quieter, and the chip says offline in words.
  rowOffline: css.class({ color: 'fg-muted', '& [data-part="row-title"]': { color: 'fg-muted' } }),
  hostOffline: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs' }),
  hostDot: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'full' }),
  hostDotUp: css.class({ backgroundColor: 'success' }),
  hostDotDown: css.class({ backgroundColor: 'fg-subtle' }),
  // A line under an opened row (a subagent's row, "N finished", Show more), on a tree line from the parent's glyph.
  // It sits 30 px in per level: `--tree-depth`, 1 under a top row.
  nested: css.class({ position: 'relative', $raw: { marginLeft: 'calc(var(--tree-depth) * 30px)' } }),
  // The design's elbow: a rounded corner runs from the line above into the middle of the block it is on. A row's is its
  // `rowMain`: its item also holds the subagents a plugin draws under it.
  elbow: css.class({
    '&::before': {
      content: '""',
      position: 'absolute',
      left: '-8px',
      width: '14px',
      borderLeftWidth: '1px',
      borderBottomWidth: '1px',
      borderLeftStyle: 'solid',
      borderBottomStyle: 'solid',
      borderColor: 'border-strong',
      pointerEvents: 'none',
      top: '-17px',
      bottom: '50%',
      borderBottomLeftRadius: 'lg',
    },
    // A phone's row is 44 px high: the line starts from the middle of the one above there too.
    phone: { '&::before': { top: '-23px' } },
  }),
  // The line of a level (`--tree-level`) that goes on below this one, at that level's elbow and across the list's 1 px gap.
  treeLine: css.class({
    position: 'absolute',
    top: 0,
    bottom: '-1px',
    left: 'calc((var(--tree-level) - var(--tree-depth)) * 30px - 8px)',
    width: '1px',
    backgroundColor: 'border-strong',
    pointerEvents: 'none',
  }),
  chevronDown: css.class({ transform: 'rotate(90deg)' }),
  // `row-subagents`' pager, under the last subagent an opened row draws.
  childrenMore: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    marginLeft: 1,
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    phone: { fontSize: 'base' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  /** The subagents an opened row is still reading: a line the height of its child rows, with its words or a skeleton bar. */
  // The inner div of each placeholder line fills its flex row: a bare percentage bar had no width to take a part of.
  childLoading: css.class({ flex: 1, minWidth: 0, paddingInlineStart: '10px' }),
  childLoadingWords: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  /** A failed subagent read under its row: what failed is said in words and Try again reads it once more. */
  childFailed: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    color: 'fg-muted',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
  }),
  childFailedWords: css.class({ flex: 1, minWidth: 0 }),
  // A group the sections do not hold (orphaned subagents, empty drafts): its title, its count and Archive all.
  extraGroup: css.class({ display: 'flex', alignItems: 'center', gap: 1, paddingInline: 1.25, marginTop: 1, color: 'fg-subtle', fontSize: 'xs' }),
  extraTitle: css.class({ flex: 1, minWidth: 0 }),
  /**
   * The head (owner, 2026-12-19): a quiet New on the left; Add project, Display and Select as icons; the view's name
   * last, at the edge its menu opens past. Its own width decides when New drops its word (`@container`).
   */
  toolbar: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    marginBottom: 1,
    containerType: 'inline-size',
    // A slot item keeps its control's width: a shrunk box lets the next icon draw over it.
    '& > [data-slot-item]': { flex: 'none' },
    phone: { gap: 0 },
  }),
  quietList: css.class(quietListBase, { flex: 1 }),
  quietListShrinks: css.class(quietListBase, { flex: '0 1 auto' }),
  /** The quiet head: the title and the toolbar's slot items on one 52 px row. */
  quietToolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    minHeight: '52px',
    paddingInline: 1,
    '& > [data-slot-item]': { flex: 'none' },
  }),
  quietTitleControl: css.class({ display: 'flex', flex: 1, minWidth: 0 }),
  quietTitle: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: 1,
    minWidth: 0,
    height: '52px',
    paddingInline: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontWeight: 'semibold',
    textAlign: 'left',
    cursor: 'pointer',
    $raw: { fontSize: '20px' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  /** Row 2 of the quiet head: the sort icon, the order in words and the active count, opening Display. */
  quietSortControl: css.class({ display: 'flex', flex: 'none', minWidth: 0 }),
  quietSortButton: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    flex: 1,
    minWidth: 0,
    minHeight: '44px',
    paddingInline: 1,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  sortIcon: css.class({
    display: 'inline-flex',
    flex: 'none',
    width: '16px',
    height: '16px',
    backgroundColor: 'currentColor',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 7h16'/%3E%3Cpath d='M7 12h10'/%3E%3Cpath d='M10 17h4'/%3E%3C/svg%3E")`,
  }),
  quietSortWords: css.class({ flex: 1, minWidth: 0 }),
  quietActiveCount: css.class({ flex: 'none', color: 'fg-muted', paddingInline: 0.5, fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),

  /** The phone's bar floats its own New (`#phone-nav-new`) over the list: the head's would be a second one. */
  newThread: css.class({
    flex: 'none',
    marginInlineEnd: 'auto',
    gap: 0.5,
    paddingInline: 1,
    // Without its word the plus is one more icon of the row: the free room goes before the view's name, not after the plus.
    '@container (inline-size < 22rem)': { marginInlineEnd: 0 },
    '@container (inline-size < 24rem)': { '[id$="thread-list-toolbar"]:has([data-slot-item] button) &': { marginInlineEnd: 0 } },
    phone: { display: 'none' },
  }),
  /**
   * New's word: a narrow head keeps the plus alone, its name in the tip and for a screen reader. Under 22rem the head's
   * icons (Add project, the layout button, Display, Select) and the "All threads" title need its room: at the sidebar's
   * default 320 px width the toolbar is 304 px, and the title was cut by the layout button's 32 px while New's word stayed.
   * A head with a slot item gives the word's room sooner, under 24rem: the slot item's control takes that room.
   */
  newWord: css.class({
    '@container (inline-size < 22rem)': { display: 'none' },
    '@container (inline-size < 24rem)': { '[id$="thread-list-toolbar"]:has([data-slot-item] button) &': { display: 'none' } },
  }),
  /**
   * The View menu's control: the head's end, beside the menu it opens; the first to give way when the head is narrow. A
   * phone opens the menu as a bottom sheet, so its name leads as the screen's title, the icons at the other end.
   */
  viewControl: css.class({
    display: 'flex',
    flex: '0 2 auto',
    minWidth: '72px',
    marginInlineStart: 'auto',
    // A narrow desktop head gives the view's name the room its icons leave: its title is truncated, not the toolbar overflowed.
    '@container (inline-size < 22rem)': { minWidth: '32px' },
    phone: { order: -1, marginInlineStart: 0, marginInlineEnd: 'auto', minWidth: 0 },
  }),
  /** The view's name as the head's title: no box, the fill on hover hugs the name and its chevron. */
  viewTrigger: css.class({
    borderColor: 'transparent',
    fontWeight: 'medium',
    paddingInline: 1,
    gap: 0.5,
    minWidth: 0,
    // A phone's list title outranks its rows and its section heads (toolbar councils 4-5, 2026-12-18).
    phone: { fontSize: 'lg', fontWeight: 'semibold', paddingInline: 0.5 },
  }),
  viewChevron: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-muted' }),
  /** Display and Select: icons with no box, the pressed one tinted. */
  headGhost: css.class({ borderColor: 'transparent', color: 'fg-muted', _hover: { color: 'fg' }, phone: { color: 'fg' } }),
  headControl: css.class({ display: 'flex', flex: 'none', minWidth: 0 }),
  headButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    maxWidth: '100%',
    height: '28px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { backgroundColor: 'accent-subtle', borderColor: 'accent', color: 'accent-ink' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { height: 'tap' },
  }),
  /** An icon-only head button (Display, Select threads): square, its name in the tip and for a screen reader. */
  headIcon: css.class({ justifyContent: 'center', width: '28px', paddingInline: 0, flex: 'none', phone: { width: 'tap' } }),
  /** A switch that only matters with the one above it on (Only running under Expand subagents). */
  menuIndent: css.class({ paddingInlineStart: '26px' }),
  filtersPopup: css.class({
    minWidth: '240px',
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
      $raw: { paddingBottom: 'max(12px, env(safe-area-inset-bottom))' },
      // While a view's name is typed the sheet is only its head and the field, short enough to sit above the keyboard
      // (visual council 2026-12-18: the whole menu, inert, filled the screen behind it).
      '&[data-renaming] > :not([data-sheet-head], [data-view-name-row])': { display: 'none' },
    },
  }),
  subPopup: css.class({ minWidth: '200px', maxHeight: 'min(420px, var(--available-height))', overflowY: 'auto' }),
  /** More states holds four short words: a narrow card, not one as wide as the projects (visual council 2). */
  // The attribute raises it over the card's own 220 px, which a plain class tie loses to.
  statesPopup: css.class({ '&[id]': { minWidth: '150px' } }),
  /** A picked option keeps a tint while the pointer is elsewhere, so a combined filter reads at a glance (visual council 2). */
  // The accent tint, not the hover grey: a picked row and the row under the pointer read apart (visual council 3).
  menuPick: css.class({
    '&[data-checked]': { backgroundColor: 'accent-subtle' },
    '&[data-checked][data-highlighted]': { backgroundColor: 'accent-subtle', $raw: { boxShadow: 'inset 0 0 0 1px var(--notre-color-accent)' } },
  }),
  /** Sort's row: the order to pick, then the arrow that reverses it. */
  sortRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, '& > :first-child': { flex: 1, minWidth: 0 } }),
  // A bordered button, not a bare arrow beside Sort's chevron (visual council 3); Group's row keeps the same gap so both
  // values end on one edge.
  // The attribute lifts it over the row's own padding, which a plain class tie loses to.
  sortFlip: css.class({
    '&[data-list-option]': {
      flex: 'none',
      justifyContent: 'center',
      boxSizing: 'border-box',
      width: '28px',
      minHeight: '28px',
      paddingInline: 0,
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border',
      color: 'fg-muted',
      phone: { width: 'tap', minHeight: '40px' },
    },
  }),
  sortSpacer: css.class({ flex: 'none', width: '28px', phone: { width: 'tap' } }),
  sortArrow: css.class({ transition: 'transform 120ms ease', '[data-ascending="true"] > &': { transform: 'rotate(180deg)' } }),
  sheetHead: css.class({
    display: 'none',
    phone: {
      display: 'grid',
      gridTemplateColumns: '1fr auto 1fr',
      alignItems: 'center',
      position: 'relative',
      paddingTop: 2,
      paddingBottom: 1,
      paddingInline: 1.25,
    },
  }),
  sheetGrab: css.class({
    position: 'absolute',
    top: '6px',
    left: '50%',
    width: '36px',
    height: '4px',
    transform: 'translateX(-50%)',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
  }),
  sheetCancel: css.class({
    gridColumn: '1',
    gridRow: '1',
    justifySelf: 'start',
    minHeight: '44px',
    paddingInline: 1,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
  }),
  sheetTitle: css.class({ gridColumn: '2', gridRow: '1', fontSize: 'md', fontWeight: 'semibold' }),
  sheetDone: css.class({
    gridColumn: '3',
    justifySelf: 'end',
    minHeight: '44px',
    paddingInline: 1,
    border: 0,
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'md',
    fontWeight: 'medium',
    cursor: 'pointer',
  }),
  menuValue: css.class({ flex: 'none', maxWidth: '45%', color: 'fg-subtle', fontSize: 'sm' }),
  menuChevron: css.class({ flex: 'none', color: 'fg-subtle' }),
  menuReset: css.class({
    border: 0,
    padding: 0,
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'normal',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '&[data-waiting]': { visibility: 'hidden' },
  }),
  /** The foot: Archived and its count, one press into the Archived view. */
  footer: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: 'none',
    paddingInline: 1,
    paddingBlock: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // A phone's search and filters stand right over it, under one edge.
    phone: { paddingTop: 0, paddingInline: 2, borderTopWidth: 0 },
  }),
  footerButton: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: '1 1 auto',
    minHeight: '28px',
    paddingInline: 1.25,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { color: 'fg' },
    phone: { minHeight: 'tap' },
  }),
  /** Beside Archived while the facts are out, unseen for the first 300 ms: a quick answer flashes nothing. */
  footerChecking: css.class({
    flex: 'none',
    animation: 'fade 120ms ease-out 300ms both',
    paddingInline: 1.25,
    color: 'fg-subtle',
    fontSize: 'sm',
  }),
  menuHead: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingInline: 1.25,
    paddingTop: 0.75,
    paddingBottom: 0.25,
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  /** A menu action that is not a pick (Save this view): quieter than the options around it. */
  menuMuted: css.class({ color: 'fg-muted', '&[data-disabled]': { opacity: 0.55, cursor: 'default' } }),
  /** A saved view's row while it is renamed: the field where the name was, a hint and any problem under it. */
  /** A saved view's row: the pick, then its `⋯`. */
  viewRow: css.class({
    display: 'flex',
    alignItems: 'center',
    borderRadius: 'sm',
    // The row its `⋯` acts on stays marked while the actions are open (toolbar council 2026-12-18).
    '&:has([data-view-more][data-popup-open])': { backgroundColor: 'bg-hover' },
    '&:focus-within [data-view-more], & [data-view-more][data-highlighted], & [data-view-more][data-popup-open]': {
      opacity: 1,
    },
    // Only a pointer that hovers: a tap on a phone fires :hover and would leave the `⋯` stuck on.
    hoverable: { '&:hover [data-view-more]': { opacity: 1 } },
  }),
  viewPick: css.class({ flex: 1, minWidth: 0 }),
  /** Beside the name of the view the scope came from, once changed: Save to it sits below. */
  viewEdited: css.class({ flex: 'none', marginInlineStart: 'auto', paddingInlineStart: '8px', color: 'fg-subtle', fontSize: 'xs' }),
  viewMoreWrap: css.class({ display: 'flex', flex: 'none' }),
  /** Unseen until the row is hovered or reached, so ten views are not ten more marks; a finger has no hover. */
  viewMore: css.class({
    justifyContent: 'center',
    width: '28px',
    paddingInline: 0,
    color: 'fg-muted',
    opacity: 0,
    touch: { opacity: 1 },
    phone: { width: 'tap', opacity: 1 },
  }),
  viewActionsPopup: css.class({ '&[id]': { minWidth: '140px' } }),
  /**
   * A phone dims and blurs what is under any open popover (`preset.ts`); the actions open over the filter sheet, which
   * stays readable so the row they act on is seen (toolbar council 2026-12-18).
   */
  viewActionsPositioner: css.class({
    // One class heavier than the global rule, so this one outranks it.
    '&:is(:root[data-phone-nav] *)[popover]:popover-open::backdrop': { backgroundColor: 'transparent', backdropFilter: 'none' },
  }),
  /** Remove is the action that loses something (its toast undoes it): after a line, in the danger ink. */
  viewRemove: css.class({ color: 'danger-ink' }),
  // A phone's field lines up with the sheet's row text.
  viewNameRow: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, paddingInline: 0.5, paddingBlock: 0.5, phone: { paddingInline: 1.25 } }),
  viewNameInput: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '30px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    outline: 'none',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent-subtle' },
    '&[aria-invalid="true"]': { borderColor: 'danger' },
    phone: { minHeight: 'tap', fontSize: 'field' },
  }),
  viewNameHint: css.class({
    display: 'flex',
    gap: 1,
    minHeight: '16px',
    paddingInline: 0.75,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  /** The keys say nothing on a phone, whose keyboard reads "done" and whose sheet has Cancel and Done. */
  viewNameKeys: css.class({ flex: 1, phone: { display: 'none' } }),
  // The hint's size and line, so the reason takes its place without moving the menu (visual council round 3).
  viewNameError: css.class({ minHeight: '16px', paddingInline: 0.75, color: 'danger-ink', fontSize: 'xs' }),
  /** Why a greyed action is greyed, under it on a phone, where its tip cannot be reached (visual council 3). */
  menuNote: css.class({ display: 'none', phone: { display: 'block', paddingInline: 1.25, paddingBottom: 1, color: 'fg-muted', fontSize: 'sm' } }),
  menuHeading: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  menuCount: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  menuCheck: css.class({ display: 'grid', placeItems: 'center', flex: 'none', width: '16px' }),
  /** Display's on/off settings: a track and a knob, the accent when on. */
  menuSwitch: css.class({
    position: 'relative',
    flex: 'none',
    width: '26px',
    height: '16px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    transition: 'background-color 120ms ease',
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '2px',
      left: '2px',
      width: '12px',
      height: '12px',
      borderRadius: 'full',
      backgroundColor: 'bg-raised',
      transition: 'transform 120ms ease',
    },
    '&[data-on="true"]': { backgroundColor: 'accent' },
    '&[data-on="true"]::after': { transform: 'translateX(10px)' },
  }),
  /** A zero count steps back: the states with threads in them are the ones to read. */
  menuCountZero: css.class({ opacity: 0.5 }),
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
    // A row that waits (while a view's name is typed) looks it, so a press that does nothing is not a surprise.
    '&[data-disabled]': { opacity: 0.6, cursor: 'default' },
    // Keyboard focus is a ring, apart from a picked row's tint: after a rename it shows where the keys carry on.
    '&:focus-visible': { $raw: { boxShadow: 'inset 0 0 0 2px var(--notre-color-accent)' } },
    // Phone rows read at 15 px, not desktop's 13 (visual council 3).
    phone: { minHeight: 'tap', $raw: { fontSize: '15px' } },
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
    phone: { display: 'none' },
  }),
  /** The row's card over its actions, for a finger: as wide as the actions, a hairline under it. */
  menuCard: css.class({
    maxWidth: '300px',
    marginBottom: 0.5,
    paddingBlock: 0.5,
    phone: { maxWidth: 'none' },
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  menuSeparator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  rowIcon: css.class({
    display: 'grid',
    placeItems: 'center',
    minWidth: '26px',
    minHeight: '26px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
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
  sectionHeader: css.class({
    color: 'fg-muted',
    fontWeight: 'semibold',
    lineHeight: 'none',
    $raw: { minHeight: 'auto', paddingTop: '14px', paddingBottom: '6px' },
    phone: { $raw: { minHeight: 'var(--notre-size-tap)', paddingTop: 0, paddingBottom: 0 } },
  }),
  hitTitleRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, width: '100%', minWidth: 0 }),
  // A project header: the toggle takes the row, its actions sit at the end (the toggle never holds a button).
  projectHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    marginTop: 1,
    '& > button:first-child': { flex: 1, minWidth: 0, color: 'fg-muted', fontSize: 'sm', fontWeight: 'semibold' },
  }),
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
  /** A folder's header and rows, a step in per level: narrow, so a name four folders deep still reads on a phone. */
  folderIndent: css.class({ $raw: { paddingInlineStart: 'calc(var(--folder-depth, 0) * 14px)' } }),
  /** A folder's header takes what is dropped on it: it washes as a board column does, and the others stand back. */
  folderHead: css.class({ borderRadius: 'sm', '&[data-drop="true"]': { backgroundColor: 'bg-hover' }, '&[data-drop="false"]': { opacity: 0.5 } }),
  folderField: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 1,
    minWidth: 0,
    minHeight: '24px',
    paddingInline: 1.25,
    paddingBlock: 0.25,
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
  }),
  newFolder: css.class({ marginTop: 1, color: 'fg-subtle', _hover: { color: 'fg' } }),
  /** The row while it is renamed: the same box, glyph and padding as the row, so nothing moves (Finder, VS Code). */
  renaming: css.class(selectBase, { boxSizing: 'border-box', paddingBlock: 0, paddingRight: 0.5, cursor: 'text' }),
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
  /** The batch bar sits above the rows, in the flow: a mode, not an overlay, so the rows keep their place. */
  selectionBar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0,
    marginBottom: 1,
    paddingInline: 0.5,
    $raw: { marginInline: '-6px' },
    minHeight: '32px',
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    color: 'fg-subtle',
    fontSize: 'sm',
    phone: { minHeight: 'tap', gap: 1, paddingInline: 1.25, marginInline: 0 },
  }),
  selectionCount: css.class({ flex: 1, minWidth: 0, fontSize: 'xs', phone: { fontSize: 'sm' } }),
  /** The label a thumb hits to pick a row: the checkbox inside stays a checkbox, the target around it is 44 px. */
  pickTarget: css.class({
    flex: 'none',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    minHeight: '32px',
    cursor: 'pointer',
    phone: { width: 'tap', minHeight: 'tap' },
  }),
  // Above the title's stretched press area (`select::after`), so a tap ticks the box instead of opening the row.
  pick: css.class({
    position: 'relative',
    zIndex: 1,
    flex: 'none',
    width: '18px',
    height: '18px',
    margin: 0,
    cursor: 'pointer',
    phone: { width: '22px', height: '22px' },
  }),
  /**
   * A row a finished archive folds into one stack (`drag-select.ts`, Apple Mail): it rises by its own height, once per
   * place it holds in the pile, onto the first row's line and thins out. Under a Reduce Motion request there is no fold
   * at all: the rows leave at once, which `foldMillis` already decided before this ever shows.
   */
  rowFolding: css.class({
    pointerEvents: 'none',
    animation: 'fold 200ms var(--notre-ease-out) both',
    '@media (prefers-reduced-motion: reduce)': { display: 'none' },
  }),
}

/**
 * The row's `⋯` control. A menu that closes hands focus back to it (`returnFocus`), so a keyboard user who closed the
 * menu with Escape keeps their place in the list instead of starting again at the top of the page.
 */
const rowActionsRef = (threadId: string) => Html.ref(`thread-row-actions-${threadId}`, 'button')
const searchFieldRef = Html.ref('thread-list-search-field', 'input')
/** Puts the caret back on the row's own control; a row that left the list answers `found: false` and nothing moves. */
const returnFocus = (threadId: string) => HtmlCommand.Focus.make({ ref: rowActionsRef(threadId) }).pipe(Command.asNoop)

const folderHeaderRef = (folder: string) => Html.ref(`thread-folder-${folder}`, 'button')
/** Puts the focus back on a folder's header once its name is kept or left. */
const focusFolder = (folder: string) => HtmlCommand.Focus.make({ ref: folderHeaderRef(folder) }).pipe(Command.asNoop)

/** Groups the list by `next`: its URL says so, the board makes way for the list, and a grouping that pages otherwise reads its page. */
const groupedBy = (
  model: Parameters<typeof crossesPage>[0] & { readonly layout: ThreadLayout; readonly feed: ThreadFeedState },
  next: ThreadGroup,
  /** One project's own list keeps no address: nothing is written. */
  pinned: boolean,
) => {
  if (!pinned) {
    ListUrl.write({ group: next }, 'push')
    ListViews.remember()
  }
  // The board is the state grouping, its columns being what a run does: another grouping draws the list again.
  const leavesBoard = next !== 'state' && model.layout === 'board'
  return {
    layout: leavesBoard ? ('list' as const) : model.layout,
    commands: [
      ...(leavesBoard ? [layoutUrl.save({ layout: 'list' })] : []),
      ...(crossesPage(model, { ...model, group: next })
        ? [LoadThreadsPage.make(pageRequest({ filter: model.filter, by: model.by, group: next, feed: model.feed }, model.project, model.layoutProjects))]
        : []),
    ],
  }
}

/** The placements once `thread` is in `folder` (`null`: at the top level): what the list draws before the server answers. */
const withPlacement = (
  model: Pick<ActiveInput, 'threads' | 'childPages' | 'activeThreads'> & { readonly placements: ReadonlyArray<FolderPlacement> },
  threadId: string,
  folder: string | null,
): ReadonlyArray<FolderPlacement> => {
  const others = model.placements.filter(each => each.thread !== threadId)
  const archived = (knownThreads(model).find(thread => thread.id === threadId)?.archivedAt ?? null) !== null
  return folder === null ? others : [...others, { thread: threadId, folder, archived }]
}

/** The row's own button: the list's one Tab stop, which J/K and the arrows move from row to row. */
/** A saved view's row in the View menu, where focus lands when its name is kept. */
const viewNameMax = 40
/** The count shows from here, so the cap is seen before it stops a key. */
const viewNameCountFrom = 30
const viewRowRef = (name: string) => Html.ref(`thread-view-row-${name}`, 'div')
const focusViewRow = (name: string) => HtmlCommand.Focus.make({ ref: viewRowRef(name) }).pipe(Command.asNoop)
const sectionRef = (section: string) => Html.ref(`thread-section-rows-${section}`, 'li')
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

/** What a board card carries while it is dragged (the Backlog board's own type is its own: the two never mix). */
const dragType = 'application/x-notrecode-thread'

/** What a folder's header carries: its own type, so a board column never takes a folder. */
const folderDragType = 'application/x-notrecode-thread-folder'

/** The operations the folder grouping and its menus need: without them the list offers no folders at all. */
const folderOperations = ['threads.folders.list', 'threads.folders.create', 'threads.folders.place']
const offersFolders = () => pageOperations.serves(folderOperations)

/** A Move to folder entry's value: the folder's id, or none for the top level. */
const moveValue = (folder: string | null) => `folder:${folder ?? ''}`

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

/**
 * DSH's row menu for one thread: Pin, Done and Snooze › with their keys (P, E, H), Rename, Show in thread panel, Copy
 * thread link, then More › (Mark unread U, Fork, Archive or Restore, Purge on an archived row). An archived row has no
 * marks: its way back is Restore.
 */
const rowMenuPlan = (thread: Thread, facts: Facts | undefined) => {
  const archived = thread.archivedAt !== null
  const generateTitle = !archived && pageOperations.serves(['threads.generateTitle'])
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
      ...(generateTitle ? [{ value: 'generate-title', label: 'Generate title', icon: 'bolt', key: 'G' } satisfies RowMenuEntry] : []),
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
      { value: 'fork', label: 'Fork', icon: 'fork' },
      ...(archived ? [] : [{ value: 'archive', label: 'Archive', icon: 'archive' } satisfies RowMenuEntry]),
    ] satisfies ReadonlyArray<RowMenuEntry>,
  }
}

const rowMarks: ReadonlyArray<string> = ['pin', 'unpin', 'done', 'undone', 'snooze-hour', 'snooze-tomorrow', 'wake', 'unread']
const isRowMark = (value: string): value is RowMark => rowMarks.includes(value)

/**
 * What a row-menu entry (or its key) sends: the same message each of these always sent. `rowKey` names the row copy
 * where a thread is drawn twice (rename edits that row, and focus after purge returns to it); the thread actions keep
 * the thread id.
 */
const rowAction = (thread: Thread, value: string, rowKey = thread.id): ThreadListMessage | undefined => {
  if (isRowMark(value)) return ThreadListMessage.MarkThread({ threadId: thread.id, mark: value })
  if (value.startsWith('folder:')) return ThreadListMessage.MovedThreadTo({ threadId: thread.id, folder: value.slice('folder:'.length) || null })
  switch (value) {
    case 'new-folder':
      return ThreadListMessage.AskedFolder({ parent: null, threadId: thread.id })
    case 'rename':
      return ThreadListMessage.BeganRename({ threadId: rowKey, title: thread.title })
    case 'generate-title':
      return ThreadListMessage.GenerateTitle({ threadId: thread.id })
    case 'side':
      return ThreadListMessage.Selected({ threadId: thread.id, title: thread.title, newTab: true, ...(rowKey === thread.id ? {} : { rowKey }) })
    case 'copy-link':
      return ThreadListMessage.CopyLink({ threadId: thread.id })
    case 'fork':
      return ThreadListMessage.ForkThread({ threadId: thread.id })
    case 'archive':
      return ThreadListMessage.ArchiveThread({ threadId: thread.id })
    case 'restore':
      return ThreadListMessage.RestoreThread({ threadId: thread.id })
    case 'purge':
      return ThreadListMessage.BeganPurge({ threadId: thread.id, title: thread.title, ...(rowKey === thread.id ? {} : { rowKey }) })
    default:
      return undefined
  }
}

/** The keys a focused row answers (DSH's): P pins, E marks done, H snoozes an hour, U marks unread, G generates a title. */
const rowShortcut = (thread: Thread, facts: Facts | undefined, key: string): ThreadListMessage | undefined => {
  if (thread.archivedAt !== null) return undefined
  if (key.toLowerCase() === 'g') return pageOperations.serves(['threads.generateTitle']) ? ThreadListMessage.GenerateTitle({ threadId: thread.id }) : undefined
  const value = { p: facts?.pinned === true ? 'unpin' : 'pin', e: facts?.done === true ? 'undone' : 'done', h: 'snooze-hour', u: 'unread' }[key.toLowerCase()]
  return value === undefined ? undefined : rowAction(thread, value)
}

/** The list's sections (`thread-sections.ts`); Done and Archived start folded. */
type Section = ThreadSection

/** The state groups, their titles and their sections (`thread-board.ts`): the rows' grouping, and the board's columns. */
const stateGroups: ReadonlyArray<{ readonly key: StateGroup; readonly title: string; readonly sections: ReadonlyArray<Section> }> = ThreadBoard.stateGroups

/** Each row state's mark and the words a screen reader says for it. */
const glyphs = ThreadGlyph.marks

/** Immutable references from the last paint, taken only while someone is using this list. */
const Places = Schema.Struct({
  threads: Schema.Array(Thread),
  childPages: Schema.Record(Schema.String, ChildPage),
  activeThreads: Schema.Array(Thread),
  facts: Schema.Record(Schema.String, Facts),
  factsMissed: Schema.Array(Schema.String),
  activity: Schema.Array(ThreadActivity),
  counts: Schema.NullOr(Counts),
  childrenDrawn: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  branches: Schema.Record(Schema.String, Branch),
  recent: Schema.Record(Schema.String, Recent),
  empty: Schema.Array(Schema.String),
  now: Schema.Number,
})
type Places = typeof Places.Type

const placesAtRest = (model: Places & RunsInput): Places => ({
  threads: model.threads,
  childPages: model.childPages,
  activeThreads: model.activeThreads,
  facts: settledFacts({ ...model, facts: countedFacts(model) }),
  factsMissed: model.factsMissed,
  activity: model.activity,
  counts: model.counts,
  childrenDrawn: model.childrenDrawn,
  branches: model.branches,
  recent: model.recent,
  empty: model.empty,
  now: model.now,
})

/** After a deliberate action the next background update holds the new layout, not the one before the action. */
const holdBeforeChange = (model: Places & RunsInput & { readonly painted: boolean; readonly hands: boolean; readonly held: Places | null }) =>
  model.hands && model.painted ? (model.held ?? placesAtRest(model)) : null

const ThreadListDef = Html.component({
  name: 'ThreadList',
  props: Schema.Struct({}),
  model: Schema.Struct({
    compact: Schema.Boolean,
    /** A phone with Newest at the bottom: the rows read from the thumb up, the newest the lowest. */
    bottom: Schema.Boolean,
    hands: Schema.Boolean,
    held: Schema.NullOr(Places),
    /** False for an invitation's guest, read once: no New thread, project `+` or Add project it would be refused. */
    startsThreads: Schema.Boolean,
    threads: Schema.Array(Thread),
    /** The ids of the first page as it was last read: what a background refresh replaces, so its rows are never kept. */
    firstPage: Schema.optionalKey(Schema.Array(Schema.String)),
    next: Schema.NullOr(Schema.String),
    /** The ids the last page read added: the end loads the next page by itself only while one of them is drawn. */
    lastPage: Schema.Array(Schema.String),
    /** Where the rows stand in the `threads.watch` history: a duplicate or overtaken change or page row is dropped. */
    feed: ThreadFeedState,
    /** The first page is asked for and nothing answered yet. */
    awaitingPage: Schema.Boolean,
    /** The feed's first snapshot came: only that one can say what the first page already holds. */
    heardSnapshot: Schema.Boolean,
    /** The cursor of a first snapshot that came before the page: the page is compared with it once, `''` for one without. */
    snapshotBefore: Schema.NullOr(Schema.String),
    /**
     * The rows on the page nothing was ever sent in (`threads.list`): DSH's Empty drafts group. The page carries it so
     * the row is drawn in its final group on its first draw instead of moving once `threads.facts` says it is empty.
     */
    empty: Schema.Array(Schema.String),
    query: Schema.String,
    /** The quiet head's search field is open (it stays while a query is on). */
    searchOpen: Schema.Boolean,
    /** The order the address names (`SortChoice`): `''` for none, which draws the configured order (`listSort`). */
    sort: SortChoice,
    /** `threads.listSort`, read once: the order the list draws with when the address names none. */
    listSort: ThreadSort,
    /** Whether `listSort` arrived: until then the drawn order is the provisional default, so a pick of it is kept. */
    listSortLoaded: Schema.Boolean,
    /** The Show states ticked (`ListScope.states`), `|`-separated; `''` for every unarchived thread. */
    filter: Schema.String,
    group: ThreadGroup,
    /** How the rows are drawn (`Display › Layout`): down the list, or as the state groups' board (`thread-board.ts`). */
    layout: ThreadLayout,
    project: Schema.String,
    /** Started by's picks (`ListScope.creators`), `|`-separated; `''` for every creator's threads (multiplayer M77). */
    by: Schema.String,
    /**
     * The creators of the rows read so far, by key (`ThreadRow.creatorKey`), with their participant kind: what Started by
     * offers, from the pages and the feed alone. A thread another installation hosts is left out, as its creator's frame is
     * that owner's.
     */
    creatorsSeen: Schema.Record(Schema.String, Schema.String),
    /** The views saved on this device (`ListViews`), offered at the top of the View menu. */
    views: Schema.Array(SavedView),
    /** The saved view being renamed in the field over the search, and the name typed so far. */
    // `tried`: Enter or a press elsewhere came once; an empty name says so only then, as emptying is part of typing.
    viewName: Schema.NullOr(Schema.Struct({ view: SavedView, name: Schema.String, tried: Schema.Boolean })),
    /** The name of the saved view picked or saved last, which a changed scope can be saved over; `''` when none. */
    viewBase: Schema.String,
    /** The open submenu: More states, Project or a saved view's `⋯` (`view-<index>`) in the View menu, Sort or Group in Display; `''` when none. */
    viewSubmenu: Schema.String,
    /** The projects last picked on this device, newest first (`ListViews.recentProjects`). */
    recentProjects: Schema.Array(Schema.String),
    displayOpen: Schema.Boolean,
    /** What this device chose in the Display menu, field by field (`list-display.ts`): an absent field follows the installation's default. */
    displayChoice: DisplayChoice,
    /** Whether `threads.listDisplay` arrived: until then the rows keep the list's loading state, so no row swaps its lead. */
    listDisplayLoaded: Schema.Boolean,
    /** The thread a drag carries on the board (`''` when none): each column says what it would do with it. */
    dragging: Schema.String,
    /** One line per row (the default) or a second line with what the run does or asks (`list-display.ts`). */
    dense: Schema.Boolean,
    /** The maker's logo of the model a row last ran. */
    modelLogos: Schema.Boolean,
    /** The model's name beside its maker's logo. */
    modelNames: Schema.Boolean,
    /** A running or waiting parent draws its subagents under it until folded (`foldedParents`). */
    expandSubagents: Schema.Boolean,
    /** A parent open only because it runs draws its running subagents alone; one the person opened draws them all. */
    runningSubagentsOnly: Schema.Boolean,
    /** What Running shows of a folded parent's working subagents (`running-group.ts`). */
    runningShows: RunningShows,
    /** Who started a row, beside its title, when it was not you or an agent (`mcp:claude-code`, a teammate). */
    creators: Schema.Boolean,
    /** Who is on a row now (`presence.row-avatars`): off, the row leaves that item out. */
    presence: Schema.Boolean,
    /** Here now under the list (`presence.here-now`): off, the list's dock leaves it out. */
    hereNow: Schema.Boolean,
    /** The project's mark between a row's state glyph and its title. */
    projectIcon: Schema.Boolean,
    /** A line under a row with its project's mark and name. */
    projectName: Schema.Boolean,
    /** A phone's row of one-tap filters between the search and the list. */
    filterRow: Schema.Boolean,
    /** The 36 px project picture beside a two-line row, with the state on the second line. */
    largeIcon: Schema.Boolean,
    /** On a phone, the calm head: the title, the sort row and the toolbar's slot items, everything else in the view menu. */
    quietHead: Schema.Boolean,
    /** Whether the installation offers the board (`threads.listDisplay.board`): off, the list never draws as one. */
    boardOffered: Schema.Boolean,
    /** Each project's picture by path (`projects.list`'s `image`): absent while unread, `null` when it has none. */
    icons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    /**
     * The project this list is pinned to (`project.tabs`'s `Threads` tab): `''` for the page's sidebar or before the
     * tab's island param is read. A pinned list follows no page scope and writes no shared URL state.
     */
    pinned: Schema.String,
    /**
     * The page's project scope (`ScopedProject`): `null` while it is off and the View menu chooses `project`; else the
     * scoped project, `''` for All, which `project` follows and the View menu's projects hide for.
     */
    scoped: Schema.NullOr(Schema.String),
    /**
     * The layout's bubble projects (the page's `data-layout-projects`, VP12, VP18): `null` when it names none. On All the
     * list reads only their threads, groups only them, and its View menu offers only them.
     */
    layoutProjects: Schema.NullOr(Schema.Array(Schema.String)),
    /** Every project a page of every project showed: what the picker offers once one project narrows the list. */
    projects: Schema.Array(Schema.String),
    /** The folders threads run in (`projects.list`): grouped by project, one with no thread yet still has its header. */
    known: Schema.Array(Schema.String),
    /** When each of them was last used (`lastUsedAt`), by path: what orders the projects whose rows are not all loaded. */
    projectsUsedAt: Schema.Record(Schema.String, Schema.Finite),
    /** Bumped when a project is added or removed: `projects.list` is read again. */
    knownVersion: Schema.Number,
    /** The person's folders in tree order and what is in them (`threads.folders.list`): read once something draws or offers them. */
    folders: Schema.Array(ThreadFolder),
    placements: Schema.Array(FolderPlacement),
    foldersRead: Schema.Boolean,
    /** Bumped when a folder changed: `threads.folders.list` is read again. */
    foldersVersion: Schema.Number,
    /** The folder a drag carries, the folder whose menu is open, and whether its Move to › is (`''` when none). */
    draggingFolder: Schema.String,
    folderMenu: Schema.String,
    folderSubmenu: Schema.Boolean,
    /** The folder being renamed in place, and the name typed so far. */
    renamingFolder: Schema.NullOr(Schema.Struct({ folder: Schema.String, name: Schema.String })),
    /** Every thread's counts per preset and section; `null` until `threads.countsWatch` sent them. */
    counts: Schema.NullOr(Counts),
    /** Each paired server's link by name, while a row of one is on the page; `{}` otherwise. */
    hosts: Schema.Record(Schema.String, HostLink),
    /** The faces of the rows' creators by participant (`row-creator.ts`), and their pictures as `data:` URLs by hash. */
    creatorFaces: Schema.Record(Schema.String, CreatorFace),
    creatorPictures: Schema.Record(Schema.String, Schema.String),
    /** Whether this device has a hovering fine pointer: a phone or touch-only screen gets no row card. */
    canHover: Schema.Boolean,
    /** The row the pointer or keyboard focus rests on, and the row whose hover card is open. */
    hover: HoverIntent,
    /** What the last pointed row of a `thread.row.children` item says of itself: its card needs no thread the list read. */
    hoveredChild: Schema.NullOr(HoveredRow),
    /** Each row's usage, read once its card opened; absent while reading, `null` unknown. */
    rowUsage: Schema.Record(Schema.String, Schema.NullOr(RowUsage)),
    filtersOpen: Schema.Boolean,
    /** The rows the person opened with their chevron: drawn with every subagent, running or not. */
    expandedParents: Schema.Array(Schema.String),
    branches: Schema.Record(Schema.String, Branch),
    recent: Schema.Record(Schema.String, Recent),
    /** The running rows the person folded while Expand subagents opens them. */
    foldedParents: Schema.Array(Schema.String),
    /** Each opened row's subagent page; dropped when the row folds, so it holds the opened rows only. */
    childPages: Schema.Record(Schema.String, ChildPage),
    /** Each row's first subagent read while it runs, or why it failed: what the row draws until its page lands. */
    childReads: Schema.Record(Schema.String, ChildRead),
    /** The row whose chevron the pointer or focus is on: its first subagent page is read ahead (`AheadChildren`). */
    childAhead: Schema.String,
    /** The threads `missingThreads` named that were read: the Active section's subagents, a subagent group's parent. */
    activeThreads: Schema.Array(Thread),
    /** The ids the active subagents read in flight serves; `null` when none runs. */
    activeReading: Schema.NullOr(Schema.String),
    /** The active subagent ids the server answered not found for: read once, never asked again while the list is open. */
    activeGone: Schema.Array(Schema.String),
    /** The ids the last `missingThreads` read asked for: one that found nothing is not waited on again. */
    threadsAsked: Schema.String,
    /** The opened rows that draw their finished subagents too; folding the row hides them again. */
    finishedShown: Schema.Array(Schema.String),
    /** The opened rows that draw the subagents waiting on their own too; folding the row hides them again. */
    waitingShown: Schema.Array(Schema.String),
    /** By opened row, the subagent threads its `thread.row.children` item said it draws; the list nests every other one. */
    childrenDrawn: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    linkedWork: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
    subagentsShown: Schema.Number,
    subagentsMore: Schema.Number,
    /** The rows' facts by thread id; a row without any is drawn from its thread alone. */
    facts: Schema.Record(Schema.String, Facts),
    /** Marks waiting for `threads.mark`: their optimistic patch stays over a facts read until the server answers. */
    pendingMarks: Schema.Record(Schema.String, PendingMark),
    /** Renames and archives whose write is in flight: the view draws them over the rows, which stay the server's. */
    guesses: Schema.Array(PendingGuess),
    /** Bumped when a turn moves: the facts are read again. */
    factsVersion: Schema.Number,
    /** The facts version each row's facts were last read at: a row is asked about once per version. */
    factsAt: Schema.Record(Schema.String, Schema.Number),
    /** The rows and version the `threads.facts` read in flight serves; `null` when none runs. */
    factsReading: Schema.NullOr(FactsRead),
    /** Reads whose own rows moved meanwhile and are all wanted again: part of the next key, or the same rows would start no read. */
    factsRepeats: Schema.Number,
    /** The wanted rows a facts read answered without (it failed, or the server knows no such row). */
    factsMissed: Schema.Array(Schema.String),
    /**
     * `threads.facts` answered once (or failed) for the rows a page loaded: until then a row's state is unknown, and the
     * state sections wait rather than draw a run waiting on the person under Idle.
     */
    factsRead: Schema.Boolean,
    countsReading: Schema.Boolean,
    /** The state sections drew once every first read answered (`firstPaintPending`); later reads move rows in place. */
    painted: Schema.Boolean,
    /** Where this device last drew each thread, read once: what places a row until its facts are read (`standingOf`). */
    lastSections: LastSections,
    /** The archived threads this device last counted, read once: the foot's line until the counts answer. */
    lastArchived: Schema.NullOr(Schema.Int),
    hits: Schema.Array(ThreadSearchHit),
    /** What the last search left out, in words: said under its hits. */
    notSearched: Schema.Array(Schema.String),
    /** Why the last search was slow, kept while the next one runs: it is what explains that wait. */
    searchNote: Schema.String,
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
    generatingTitles: Schema.Array(Schema.String),
    opened: Schema.String,
    menu: Schema.String,
    /** Where a right click opened the row menu (client px), for the thread it names; `null`, or another thread, under the row's `⋯`. */
    menuPoint: Schema.NullOr(Schema.Struct({ threadId: Schema.String, x: Schema.Number, y: Schema.Number })),
    /** The row menu's open submenu, `''` when none. */
    submenu: Schema.Literals(['', 'snooze', 'folder', 'more']),
    renaming: Schema.NullOr(Schema.Struct({ threadId: Schema.String, title: Schema.String })),
    collapsed: Schema.Array(Schema.String),
    activeThreadId: Schema.String,
    openThreadIds: Schema.Array(Schema.String),
    /** The row the keyboard last moved to or picked (`''` none): it holds the list's one Tab stop while it is drawn. */
    cursor: Schema.String,
    /** Selection mode: the toggle is on, and the rows a batch would touch, in the order they were picked. */
    selecting: Schema.Boolean,
    selectionError: Schema.String,
    selected: Schema.Array(Schema.String),
    /**
     * The band a mouse drag draws, while it draws it: the row it began on, and the selection it puts back when the drag is
     * cancelled. Gone with the release.
     */
    band: Schema.NullOr(Schema.Struct({ from: Schema.String, base: Schema.Array(Schema.String) })),
    /** The rows a finished archive folds into one stack before they leave the list. `null` while nothing folds. */
    folding: Schema.NullOr(Schema.Struct({ ids: Schema.Array(Schema.String) })),
  }),
  message: ThreadListMessage,
  events: IslandEvents,
})

/**
 * The project and grouping the list draws under the page's project scope (`scope`: `null` off, `''` All, else a path):
 * off, the list's own URL state; on a project, that project; on All, every project grouped by project (VP12), or by the
 * person's folders, which reach over projects.
 */
const scoped = (url: Pick<ListUrlState, 'project' | 'group'>, scope: string | null) => ({
  scoped: scope,
  project: scope ?? url.project,
  group: scope === '' && url.group !== 'folder' ? ('project' as const) : url.group,
})

/** A layout's bubble projects as one comparable value (`null`: it names none). */
const layoutKey = (projects: ReadonlyArray<string> | null) => (projects === null ? '\u0000' : projects.join('\n'))

/**
 * `compact` is the phone's landing (the shell's `shell.phone-landing` region): the threads to resume above the composer,
 * with the search and the rows but without the dock's sort and filter. `options.pinned` builds the project page's
 * Threads tab: the same list fixed to the `project` island param, following no page scope or shared URL and writing
 * none. `domId` keeps both lists' element ids apart while they are on the page together (the sidebar keeps its ids).
 */
const makeThreadList = (compact: boolean, options?: { readonly pinned?: boolean }) => {
  const pinnedMode = options?.pinned === true
  const domId = (id: string) => (pinnedMode ? `project-${id}` : id)
  return ThreadListDef.make({
    init: $ => {
      // The dock's list opened with no scope in its address starts on the last one picked here (owner 2026-12-18). The
      // phone's landing has no View menu to leave a remembered Archived or project by, so it lists what the address says.
      // The pinned tab keeps its own scope: it neither reads nor changes the shared list URL or remembered scope.
      if (!compact && !pinnedMode) ListViews.restore()
      const opening = pinnedMode
        ? { scoped: '', project: '', group: 'state' as const, view: null }
        : { ...scoped(ListUrl.read(), scopedProject.current() ?? null), view: pageScope.layoutProjects() ?? null }
      const url = pinnedMode ? { q: '', sort: '' as const, filter: '', by: '' } : ListUrl.read()
      const displayChoice = readDisplayChoice()
      const display = resolveListDisplay({}, displayChoice, phoneScreen())
      const seeded = $.set({
        compact,
        bottom: phoneScreen(),
        hands: false,
        held: null,
        startsThreads: !viewer.guest(),
        threads: [],
        next: null,
        lastPage: [],
        feed: ThreadFeed.empty,
        awaitingPage: true,
        heardSnapshot: false,
        snapshotBefore: null,
        empty: [],
        query: url.q,
        searchOpen: false,
        sort: url.sort,
        listSort: 'recent',
        listSortLoaded: false,
        filter: url.filter,
        group: opening.group,
        project: opening.project,
        by: url.by,
        creatorsSeen: {},
        pinned: '',
        scoped: opening.scoped,
        layoutProjects: opening.view,
        views: pinnedMode ? [] : ListViews.read(),
        viewName: null,
        viewBase: pinnedMode ? '' : (ListViews.read().find(view => ListViews.same(view, ListUrl.read()))?.name ?? ''),
        viewSubmenu: '',
        recentProjects: pinnedMode ? [] : ListViews.recentProjects(),
        displayOpen: false,
        displayChoice,
        listDisplayLoaded: false,
        layout: pinnedMode ? 'list' : layoutUrl.readShared().layout,
        dragging: '',
        dense: display.dense,
        modelLogos: display.modelLogos,
        modelNames: display.modelNames,
        expandSubagents: display.expandSubagents,
        runningSubagentsOnly: display.runningSubagentsOnly,
        runningShows: display.runningShows,
        creators: display.creators,
        presence: display.presence,
        hereNow: display.hereNow,
        projectIcon: display.projectIcon,
        projectName: display.projectName,
        filterRow: display.filterRow,
        largeIcon: display.largeIcon,
        quietHead: display.quietHead,
        boardOffered: true,
        icons: {},
        projects: pinnedMode ? [] : [...ListScope.projects(opening.project)].sort(),
        known: [],
        projectsUsedAt: {},
        knownVersion: 0,
        folders: [],
        placements: [],
        foldersRead: false,
        foldersVersion: 0,
        draggingFolder: '',
        folderMenu: '',
        folderSubmenu: false,
        renamingFolder: null,
        counts: null,
        hosts: {},
        creatorFaces: {},
        creatorPictures: {},
        canHover: false,
        hover: hoverIntent.idle,
        hoveredChild: null,
        rowUsage: {},
        filtersOpen: false,
        expandedParents: readListFolds().expandedParents,
        foldedParents: readListFolds().foldedParents,
        branches: {},
        recent: {},
        childPages: {},
        childReads: {},
        childAhead: '',
        activeThreads: [],
        activeReading: null,
        activeGone: [],
        threadsAsked: '',
        finishedShown: [],
        waitingShown: [],
        childrenDrawn: {},
        linkedWork: {},
        subagentsShown: defaultSubagentsShown,
        subagentsMore: defaultSubagentsMore,
        facts: {},
        pendingMarks: {},
        guesses: [],
        factsVersion: 0,
        factsAt: {},
        factsReading: null,
        factsRepeats: 0,
        factsMissed: [],
        factsRead: false,
        countsReading: false,
        painted: false,
        lastSections: readLastSections(),
        lastArchived: LastArchived.read(),
        hits: [],
        notSearched: [],
        searchNote: '',
        searching: url.q !== '',
        loadingMore: false,
        slowMore: false,
        now: 0,
        error: '',
        registry: pageSlots.version(),
        activity: [],
        generatingTitles: generatingTitleIds(),
        opened: '',
        menu: '',
        menuPoint: null,
        submenu: '',
        renaming: null,
        collapsed: readListFolds().collapsed,
        activeThreadId: shellChannel.current().activeThreadId,
        openThreadIds: shellChannel.current().openThreadIds,
        cursor: '',
        selecting: false,
        selectionError: '',
        selected: [],
        band: null,
        folding: null,
      })
      if (pinnedMode) return seeded.run(ReadPinnedProject.make())
      return (
        seeded
          // The tab's own title as the list mounts: a head that named it (`threads.list-head`) and is gone leaves no stale name.
          .emit(IslandEvents.TitleChanged({ title: '' }))
          .run(
            LoadThreadsPage.make(pageRequest({ ...ListUrl.read(), group: opening.group, feed: ThreadFeed.empty }, opening.project, opening.view)),
            ReadClock.make(),
            ...(ListUrl.read().q.trim() === '' ? [] : [searchOf(ListUrl.read().q, ListUrl.read().by, ThreadFeed.empty)]),
          )
      )
    },
    subscriptions: $ => [
      ...(pinnedMode
        ? []
        : [
            Subscription.make('url', ListUrl.changes.pipe(Stream.map(() => ThreadListMessage.UrlState(ListUrl.read())))),
            Subscription.make('layout', layoutChanges.pipe(Stream.map(layout => ThreadListMessage.LayoutOpened({ layout })))),
            // The page's project scope (VP7): while it is on, the bubbles choose the project instead of the picker.
            Subscription.make(
              'scoped-project',
              scopedProject.changes.pipe(Stream.map(project => ThreadListMessage.ScopedProject({ project: project ?? null }))),
            ),
            // The layout's bubble projects (VP12, VP18): All reads only theirs, whether the bubbles or the picker chose All.
            Subscription.make(
              'layout-projects',
              pageScope.layoutProjectsChanges.pipe(Stream.map(projects => ThreadListMessage.LayoutProjects({ projects: projects ?? null }))),
            ),
          ]),
      Subscription.make('known-projects', $.model.knownVersion, readKnownProjects),
      // Folders are read once something shows them: the grouping, or a menu that offers to move a row into one.
      ...(offersFolders() && (readGroup($.model) === 'folder' || $.model.menu !== '')
        ? [Subscription.make('folders', $.model.foldersVersion, FolderCommands.read)]
        : []),
      ...(offersFolders() && readGroup($.model) === 'folder'
        ? [
            Subscription.make(
              'folder-changes',
              Stream.unwrap(
                KernelClient.use(client =>
                  Effect.succeed(
                    changeSignals({ watch: ['threads.folders.changes'], reloads: true }).pipe(
                      Stream.provideService(KernelClient, client),
                      Stream.map(() => ThreadListMessage.FoldersMoved()),
                      Stream.catch(() => Stream.empty),
                    ),
                  ),
                ),
              ),
            ),
          ]
        : []),
      Subscription.make('list-sort', readListSort),
      Subscription.make('list-display', readListDisplayConfig),
      ...($.model.quietHead && !$.model.compact && phoneScreen()
        ? [
            HtmlSubscription.onDocument('keydown', ({ key, editable, ctrl, meta, alt }) =>
              key === '/' && !editable && !ctrl && !meta && !alt ? ThreadListMessage.ChoseListAction({ value: 'search' }) : undefined,
            ),
          ]
        : []),
      Subscription.make('subagent-window', subagentWindow),
      Subscription.make('phoneListOrder', phoneListOrder.pipe(Stream.map(bottom => ThreadListMessage.ListOrder({ bottom })))),
      // An opened row reads its first subagent page once it is drawn: also a row the last visit left opened, and, while
      // Expand subagents is on, every row with a subagent it has not folded; never one under a folded section or group.
      // A row's chevron the pointer or focus rests on reads its first page ahead, and that read is cancelled when it leaves.
      ...(() => {
        const opened = openedParents($.model).filter(parent => $.model.childPages[parent] === undefined && drawnRows($.model).has(parent))
        const ahead = $.model.childAhead === '' || $.model.childPages[$.model.childAhead] !== undefined ? [] : [$.model.childAhead]
        const limit = childPageLimit($.model)
        // Not in the key: a removal while the page is read must not start the read again.
        const asked = askedAt($.model.feed)
        return [...new Set([...opened, ...ahead])]
          .filter(parent => ($.model.childReads[parent]?.error ?? '') === '')
          .map(parent => Subscription.make(`children:${parent}`, [parent, limit], () => Stream.fromEffect(readChildPage({ parent, limit, ...asked }))))
      })(),
      // A read that runs holds this key, so a counts push during it neither cancels it nor asks its ids again: each
      // restart cancelled every `threads.get` it had sent before any answered. An id the server says is gone leaves the
      // key for good (`activeGone`), so a later counts push that still names it asks nothing.
      ...[activeKey($.model)]
        .filter(ids => ids !== '')
        .map(ids => {
          // Not in the key, as for the opened rows' pages above.
          const { asked } = askedAt($.model.feed)
          return Subscription.make('active-subagents', ids, () => readActiveSubagents(ids, asked))
        }),
      // The server counts after each burst and pushes: a read per turn step cost 30 reads in 5 idle minutes (scratch
      // 2026-12-20), each the same input, and a restart on every step cancelled them (owner 2026-12-19, :7340).
      // The pinned tab waits for its project param before it reads anything about the list.
      ...(pinnedMode && $.model.pinned === ''
        ? []
        : [Subscription.make('counts', [soleProject($.model.project), openThreads($.model).join(','), creatorsKey($.model.by)] as const, watchCounts)]),
      // Sorted ids: a message moves a thread to the top of the list, and the facts of the same rows are the same facts.
      // A change while a read runs waits for its answer, then reads what is still wanted: a restart on every turn step
      // cancelled 12 of 14 reads on :7340 (owner 2026-12-19), each asking for more rows than the last.
      Subscription.make(
        'facts',
        [
          $.model.factsReading?.wanted ?? wantedFacts($.model),
          $.model.factsReading?.version ?? $.model.factsVersion,
          ...($.model.factsRepeats === 0 ? [] : [$.model.factsRepeats]),
        ] as const,
        ([wanted, version]) => readFacts([wanted, version], !$.model.painted),
      ),
      Subscription.make('last-sections', sectionsToKeep($.model), rememberLastSections),
      // One project's count says nothing of the whole list's foot.
      Subscription.make('last-archived', $.model.scoped === null ? ($.model.counts?.archived ?? null) : null, LastArchived.remember),
      Subscription.make('thread-guesses', ThreadGuesses.changes.pipe(Stream.map(event => ThreadListMessage.Guessed({ event })))),
      // A mark a composer command made (`/settle`): the counts push says nothing of a row's marks, and the list made no
      // pick of its own to apply at once, so every drawn row's facts are read again (the plan chip follows `/plan` so).
      Subscription.make(
        'composer-marks',
        composerRequests.pipe(
          Stream.filter(request => request._tag === 'Ran' && request.operation === 'threads.mark'),
          Stream.map(() => ThreadListMessage.RemoteMarked()),
        ),
      ),
      Subscription.make(
        'generating-titles',
        generatingTitleChanges.pipe(Stream.map(threads => ThreadListMessage.TitleGeneratingChanged({ threads: [...threads] }))),
      ),
      Subscription.make(
        'hosts',
        [[...new Set($.model.threads.map(thread => ThreadRow.hostOf(thread.id)).filter(host => host !== ''))].join(','), $.model.factsVersion] as const,
        readHosts,
      ),
      // The creators of this installation's rows, sorted: a new row by someone already named asks nothing.
      Subscription.make('creatorFaces', creatorIds($.model), ids =>
        readCreators(ids).pipe(
          Stream.map(read =>
            read._tag === 'faces'
              ? ThreadListMessage.ResolvedCreators({ faces: read.faces })
              : ThreadListMessage.LoadedCreatorPicture({ hash: read.hash, url: read.url }),
          ),
        ),
      ),
      $.model.compact ? false : Subscription.make('hover-capable', hoverCapable),
      ...hoverIntent.subscriptions({
        key: 'row',
        state: $.model.hover,
        card: '[data-row-card]',
        rested: thread => ThreadListMessage.RestedOnRow({ thread }),
        closed: () => ThreadListMessage.ClosedRowCard(),
        off: { item: thread => `[data-row-hover="${CSS.escape(thread)}"]`, left: thread => ThreadListMessage.LeftRow({ thread, at: null }) },
      }),
      cardThread($.model) !== '' && ThreadRow.hostOf(cardThread($.model)) === ''
        ? Subscription.make(
            'row-usage',
            [cardThread($.model), `${$.model.factsVersion}:${runStateOf($.model.activity, cardThread($.model))}`] as const,
            readRowUsage,
          )
        : false,
      // The server's own feed: a thread created anywhere (another client, a phone) is `Upserted` as it is made. A
      // snapshot is the feed starting, or starting over after a reconnect (a takeover's new server), and what changed
      // while the page was away is only in it: `Watched` says when it is the page already read. Upserts and removals apply
      // to the rows in place: a message in any thread updates its row without re-reading the page (`threads.list` stays quiet).
      ...(pinnedMode && $.model.pinned === ''
        ? []
        : [
            Subscription.make(
              'threads',
              Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(threadsWatch, { limit: 0 })))).pipe(
                Stream.map(event => ThreadListMessage.Watched({ event })),
                Stream.catch(error => Stream.make(ThreadListMessage.Failed({ message: describeError(error) }))),
              ),
            ),
          ]),
      // Every step of a turn moves its row's chip and place; the row's age arrives on `threads.watch`, never by a page read.
      Subscription.make(
        'turns',
        pageTurns.steps.pipe(
          Stream.map(step => ThreadListMessage.TurnProgress({ step })),
          Stream.catch(error => Stream.make(ThreadListMessage.Failed({ message: describeError(error) }))),
        ),
      ),
      // A review opens or is decided anywhere: the drawn rows read their facts again, so the row moves in or out of
      // Needs you with no reload. `changeSignals` also signals a reconnect and a plugin generation change.
      Subscription.make(
        'reviews',
        Stream.unwrap(
          KernelClient.use(client =>
            Effect.succeed(
              changeSignals({ watch: ['threads.factsChanges'], reloads: true }).pipe(
                Stream.provideService(KernelClient, client),
                Stream.map(() => ThreadListMessage.ReviewsMoved()),
                Stream.catch(() => Stream.empty),
              ),
            ),
          ),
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
      // The page's toast Undo for a view this list removed (`page.thread.viewundo`, a `PageEvent`): the page's own toast
      // offers it with the view it kept, and the list hears it while it is drawn. Saved views are the sidebar's.
      ...(pinnedMode
        ? []
        : [
            Subscription.make(
              'undone-view',
              Stream.callback<ThreadListMessage>(queue =>
                Effect.gen(function* () {
                  const onUndone = (event: Event) => {
                    if (!(event instanceof CustomEvent)) return
                    const detail = Option.getOrUndefined(Schema.decodeUnknownOption(UndoneViewDetail)(event.detail))
                    if (detail !== undefined) Queue.offerUnsafe(queue, ThreadListMessage.UndoneView(detail))
                  }
                  yield* Effect.acquireRelease(
                    Effect.sync(() => document.addEventListener(undoneViewEvent, onUndone)),
                    () => Effect.sync(() => document.removeEventListener(undoneViewEvent, onUndone)),
                  )
                  return yield* Effect.never
                }),
              ),
            ),
          ]),
      // The band a mouse draws over the rows (`drag-select.ts`): only while the list offers its selection mode, which is
      // the one place a press and a drag on a row means nothing yet — outside it the same press drags the row into the
      // layout. A phone's landing draws none of it, and a finger's pointer never starts one. `drag-select.ts` finds its rows
      // by the sidebar's ids, so a pinned list has no band.
      Subscription.make('band', !pinnedMode && $.model.selecting && !$.model.compact, on => (on ? DragBand.steps.pipe(Stream.map(bandMessage)) : Stream.empty)),
    ],
    update: {
      ReceivedShell: ($, { snapshot }) => $.evolve({ activeThreadId: snapshot.activeThreadId, openThreadIds: snapshot.openThreadIds }),
      PinnedProject: ($, { project }) => {
        if (!pinnedMode) return $.evolve({})
        if (project === '') return $.evolve({ awaitingPage: false, error: 'This tab has no project folder. Open the Projects page and pick a project.' })
        const scope = { filter: $.model.filter, by: $.model.by, group: $.model.group, feed: $.model.feed }
        return $.evolve({ pinned: project, scoped: project, project, awaitingPage: true, error: '' }).run(
          LoadThreadsPage.make(pageRequest(scope, project, null)),
          ReadClock.make(),
        )
      },
      Selected: ($, { threadId, rowKey, title, newTab, background, beside, focus, preview, message }) => {
        if (!pinnedMode) {
          searchWriter.cancel()
          ListUrl.write({ q: '' })
        }
        return $.evolve({
          query: '',
          searchOpen: false,
          hits: [],
          searching: false,
          opened: rowKey ?? makeRowKey(threadId),
          menu: '',
          renaming: null,
          cursor: rowKey ?? threadId,
        }).emit(opened({ threadId, title, newTab, background, beside, focus, preview, message }))
      },
      MovedCursor: ($, { threadId }) => $.evolve({ cursor: threadId }).run(...KeyboardList.focusRow(rowSelectRef(threadId))),
      RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
      ResolvedCreators: ($, { faces }) => $.evolve({ creatorFaces: { ...$.model.creatorFaces, ...faces } }),
      LoadedCreatorPicture: ($, { hash, url }) => $.evolve({ creatorPictures: { ...$.model.creatorPictures, [hash]: url } }),
      PressedRow: ($, { threadId, title, x, y }) => $.emit(IslandEvents.PressedSource({ kind: 'thread', params: { threadId }, title, x, y })),
      StartedNew: $ => {
        if (!pinnedMode) {
          searchWriter.cancel()
          ListUrl.write({ q: '' })
        }
        const project = pinnedMode ? $.model.pinned : ''
        return $.evolve({ held: null, query: '', searchOpen: false, hits: [], opened: '', menu: '', renaming: null }).emit(
          IslandEvents.RunCommand({ command: 'thread.new', input: project === '' ? {} : { project } }),
        )
      },
      StartedIn: ($, { project }) =>
        $.evolve({ held: null, query: '', searchOpen: false, opened: '', menu: '', renaming: null }).emit(
          IslandEvents.RunCommand({ command: 'thread.new', input: { project } }),
        ),
      ReceivedKnownProjects: ($, { paths, icons, usedAt }) =>
        $.evolve({
          known: paths,
          projects: [...new Set([...$.model.projects, ...paths])].sort(),
          ...(icons === undefined ? {} : { icons }),
          ...(usedAt === undefined ? {} : { projectsUsedAt: usedAt }),
        }),
      // A folder just added shows under its own header: the list groups by project, as t3code's sidebar does.
      AskedProject: $ => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', add: 'project' } })),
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
      Archived: ($, { threadId, also }) => {
        const title =
          [...$.model.threads, ...Object.values($.model.childPages).flatMap(page => page.threads)].find(thread => thread.id === threadId)?.title ?? threadId
        // The page's own toast, wherever the page is (`shell-toast.ts`), with the Undo it declares: the page runs
        // `page.thread.unarchive`, so it still works with the list unmounted (a phone's drawer put away).
        toasts.show({
          message: ThreadRow.archiveToast(title, also),
          action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: [threadId] } },
        })
        clearGeneratingTitle(threadId)
        return $.evolve({
          // The person asked for it: the row leaves at once, also with the pointer still on the list.
          held: null,
          feed: ThreadFeed.archivedHere($.model.feed, [threadId]),
          threads: $.model.threads.filter(thread => thread.id !== threadId),
          ...withoutApart($.model, new Set([threadId])),
          generatingTitles: $.model.generatingTitles.filter(id => id !== threadId),
        })
      },
      RestoreThread: ($, { threadId }) => $.evolve({ menu: '' }).run(UnarchiveThread.make({ threadId })),
      // The restored thread comes back through `threads.watch`; reading the page again keeps the age and order honest.
      Unarchived: $ => $.evolve({}).run(LoadThreadsPage.make(pageRequest($.model, $.model.project, $.model.layoutProjects))),
      // The archived row's own Purge: it opens a question about that row, and closes the menu that asked it.
      BeganPurge: ($, { threadId, title, rowKey }) =>
        $.evolve({ menu: '', renaming: null }).run(AskPurge.make({ threadId, title, ...(rowKey === undefined ? {} : { rowKey }) })),
      CancelledPurge: ($, { threadId, rowKey }) => $.evolve({}).run(returnFocus(rowKey ?? threadId)),
      // One question, one run: the confirmation goes with the answer, so a second click has nothing left to press.
      ConfirmedPurge: ($, { threadId, forks }) => $.evolve({}).run(PurgeThread.make({ threadId, forks })),
      Purged: ($, { threadId, purged, reason, forksLeft }) => {
        const title = titleOf($.model.threads, threadId)
        const gone = new Set(purged)
        toasts.show({ message: gone.has(threadId) ? purgeToastText(title, { gone: gone.size - 1, left: forksLeft }) : purgeSkipText(title, reason) })
        for (const id of gone) clearGeneratingTitle(id)
        const feed = purged.reduce((left, id) => ThreadFeed.purgedHere(left, id), $.model.feed)
        // Only the server's own `purged` list takes a row off the page: a skipped thread is still there, and the list
        // reads the page again to show it where it now belongs.
        const next = $.evolve({
          held: null,
          feed,
          threads: $.model.threads.filter(thread => !gone.has(thread.id)),
          ...withoutApart($.model, gone),
          generatingTitles: $.model.generatingTitles.filter(id => !gone.has(id)),
        })
        return next.run(LoadThreadsPage.make(pageRequest({ ...$.model, feed }, $.model.project, $.model.layoutProjects)))
      },
      ToggledSelecting: $ => $.evolve({ held: null, selecting: !$.model.selecting, selectionError: '', selected: [] }),
      ToggledSelection: ($, { threadId }) => {
        // Only a row the list draws now, and only one that can be archived: a fold, a filter or a search takes a row
        // out of reach as surely as it takes it off the screen.
        if (!selectableThreads($.model).has(threadId)) return $.evolve({})
        if ($.model.selected.includes(threadId)) return $.evolve({ selectionError: '', selected: $.model.selected.filter(id => id !== threadId) })
        if ($.model.selected.length >= maxSelected) return $.evolve({})
        return $.evolve({ selectionError: '', selected: [...$.model.selected, threadId] })
      },
      // Frozen at the human's submit: a page that arrives mid-batch cannot widen what the batch touches.
      ArchiveSelected: $ => {
        const { command, error } = selectionAction($.model, 'archive')
        const next = $.evolve({ band: null, selectionError: error })
        return command === undefined ? next : next.run(command)
      },
      CheckedSelection: ($, checked) => {
        const { command, error } = selectionAction($.model, checked.action, checked)
        const next = $.evolve({ selectionError: error })
        return command === undefined ? next : next.run(command)
      },
      ArchivedSelected: ($, { archived, refusedThreadId, refusedReason }) => {
        const done = new Set(archived)
        const remaining = $.model.selected.filter(threadId => !done.has(threadId))
        // The one notice goes up with the answer, not with the fold: a list closed during those 200 ms would otherwise
        // swallow it, though the threads are archived, and its Undo with it.
        toasts.show({
          message:
            $.model.selectionError !== '' && archived.length === 1 && refusedThreadId === null
              ? `Archived ${titleOf($.model.threads, archived[0] ?? '')}`
              : DragBand.notice({
                  count: archived.length,
                  refusal: refusedThreadId === null ? null : { title: titleOf($.model.threads, refusedThreadId), reason: refusedReason },
                }),
          ...(archived.length === 0 ? {} : { action: { label: 'Undo', command: 'thread.unarchive', input: { threadIds: archived } } }),
        })
        const feed = ThreadFeed.archivedHere($.model.feed, archived)
        // A row leaves only on its own confirmation: the refused one is still there, and still picked. Only the rows wait
        // for the fold (`FoldRows`: 200 ms, none under a Reduce Motion request).
        const next = $.evolve({
          feed,
          selected: remaining,
          selecting: remaining.length > 0,
          band: null,
          folding: archived.length === 0 ? null : { ids: archived },
        })
        return archived.length === 0 ? next : next.run(FoldRows.make({ millis: DragBand.foldMillis() }))
      },
      // The stack is gone: the rows leave the list and its pages are read again. The notice is already up.
      RowsFolded: $ => {
        const folding = $.model.folding
        if (folding === null) return $.evolve({})
        const gone = new Set(folding.ids)
        const next = $.evolve({
          held: null,
          folding: null,
          threads: $.model.threads.filter(thread => !gone.has(thread.id)),
          ...withoutApart($.model, gone),
        })
        return next.run(LoadThreadsPage.make(pageRequest($.model, $.model.project, $.model.layoutProjects)))
      },
      // The band's rows come from `drag-select.ts`, which reads them off the drawn list: this keeps them to rows the list
      // still offers to a batch, and unions them with what the press found when Shift or Cmd adds.
      BeganBand: ($, { row }) => $.evolve({ band: { from: row, base: $.model.selected } }),
      PassedRow: ($, { rows, add }) => {
        const band = $.model.band
        if (band === null) return $.evolve({})
        const drawn = selectableThreads($.model)
        const kept = rows.filter(threadId => drawn.has(threadId))
        if (kept.length === 0) return $.evolve({})
        return $.evolve({ selected: DragBand.selection({ base: band.base.filter(threadId => drawn.has(threadId)), band: kept, add, cap: maxSelected }) })
      },
      EndedBand: $ => ($.model.band === null ? $.evolve({}) : $.evolve({ band: null })),
      // Escape during the band: the selection goes back to what the press found.
      CancelledBand: $ => ($.model.band === null ? $.evolve({}) : $.evolve({ band: null, selected: $.model.band.base })),
      Refresh: $ => $.evolve({}).run(LoadThreadsPage.make(refreshRequest($.model, $.model.project, $.model.layoutProjects))),
      ReceivedPage: ($, { threads: read, next, append, empty, refresh, since, asked }) => {
        const page = ThreadFeed.page($.model.feed, { threads: read, since, asked }, $.model.threads)
        // A thread made while the page was on its way is in no page: the rows the page replaces keep it.
        const missed = append ? [] : ThreadFeed.missedByPage(page.feed, { threads: read, since }, $.model.threads)
        const threads = [...missed.filter(thread => joinsList(thread, $.model)), ...page.threads]
        // A re-read of the first page under pages already loaded keeps them and their cursor.
        const keeps = refresh === true && !append && $.model.threads.length > threads.length
        // A row this page re-read that now has messages leaves Empty drafts: keep the older rows' empties only.
        const pageIds = new Set(threads.map(thread => thread.id))
        const keptEmpty = append || keeps ? $.model.empty.filter(id => !pageIds.has(id) || empty.includes(id)) : []
        const nextCursor = keeps ? $.model.next : next
        // `LoadThreadsPage` is a `switch` group: this read, issued while a next page loaded, cut that page's run, which
        // delivers nothing. Ask for it again, or the list stays at "Loading…" with its later pages never read.
        const cutMore = !append && $.model.loadingMore
        const rows = append
          ? mergePage($.model.threads, threads)
          : keeps
            ? refreshedRows({ current: $.model.threads, page: threads, firstPage: $.model.firstPage ?? [], full: read.length >= pageSize })
            : threads
        // An empty list has no facts to wait for, also when the read started before it landed already answered.
        const factsRead = $.model.factsRead || (rows.length === 0 && $.model.factsReading === null)
        // Only a page that replaces every row holds every change up to its cursor.
        const feed = append || keeps ? page.feed : ThreadFeed.relisted(page.feed, since)
        // The feed's first snapshot came before this page, and is of a later moment than it: read again, once.
        const overtaken = $.model.snapshotBefore !== null && !ThreadFeed.holds(feed, $.model.snapshotBefore)
        const landed = $.evolve({
          held: append || !keeps ? null : holdBeforeChange($.model),
          awaitingPage: false,
          snapshotBefore: null,
          threads: rows,
          factsRead,
          painted: paintedAfter({ ...$.model, threads: rows, factsRead }),
          firstPage: append ? ($.model.firstPage ?? []) : threads.map(thread => thread.id),
          // The page's own empties, kept with the rows it answers: a fresh page replaces the set, an appended one adds to it.
          empty: [...new Set([...keptEmpty, ...empty])],
          next: nextCursor,
          lastPage: keeps ? $.model.lastPage : threads.map(thread => thread.id),
          feed,
          loadingMore: cutMore && nextCursor !== null,
          slowMore: false,
          error: '',
          projects: [...new Set([...$.model.projects, ...threads.flatMap(thread => (thread.project === null ? [] : [thread.project]))])].sort(),
          creatorsSeen: seenCreators($.model.creatorsSeen, threads),
        })
        if (overtaken) return landed.run(ReadClock.make(), LoadThreadsPage.make(pageRequest($.model, $.model.project, $.model.layoutProjects)))
        return cutMore && nextCursor !== null
          ? landed.run(
              ReadClock.make(),
              LoadThreadsPage.make(moreRequest($.model, nextCursor, $.model.project, $.model.layoutProjects)),
              WaitSlowMore.make({ cursor: nextCursor }),
            )
          : landed.run(ReadClock.make())
      },
      SlowMore: ($, { cursor }) => ($.model.loadingMore && $.model.next === cursor ? $.evolve({ slowMore: true }) : $.evolve({})),
      OpenedViewSubmenu: ($, { submenu }) => $.evolve({ viewSubmenu: submenu }),
      ToggledDisplay: ($, { option }) => {
        const value = !$.model[option]
        const choice: DisplayChoice = { ...$.model.displayChoice, [option]: value }
        const display = {
          dense: $.model.dense,
          modelLogos: $.model.modelLogos,
          modelNames: $.model.modelNames,
          expandSubagents: $.model.expandSubagents,
          runningSubagentsOnly: $.model.runningSubagentsOnly,
          creators: $.model.creators,
          presence: $.model.presence,
          hereNow: $.model.hereNow,
          projectIcon: $.model.projectIcon,
          projectName: $.model.projectName,
          filterRow: $.model.filterRow,
          largeIcon: $.model.largeIcon,
          quietHead: $.model.quietHead,
          [option]: value,
        }
        // A new default for every parent: the rows opened or folded against the old one follow it again.
        const resets = option === 'expandSubagents'
        const expandedParents = resets ? [] : $.model.expandedParents
        const foldedParents = resets ? [] : $.model.foldedParents
        const branches = resets ? {} : $.model.branches
        const selected = selectionLeft({ ...$.model, held: null, ...display, expandedParents, foldedParents, branches })
        return $.evolve({ held: null, ...display, displayChoice: choice, expandedParents, foldedParents, branches, selected }).run(
          RememberListDisplay.make({ display: choice }),
          ...(resets ? [RememberListFolds.make({ folds: { collapsed: $.model.collapsed, expandedParents, foldedParents } })] : []),
        )
      },
      ChoseRunningShows: ($, { shows }) => {
        const display = { ...$.model.displayChoice, runningShows: shows }
        return $.evolve({
          held: null,
          displayChoice: display,
          runningShows: shows,
          selected: selectionLeft({ ...$.model, held: null, runningShows: shows }),
        }).run(RememberListDisplay.make({ display }))
      },
      ChoseProject: ($, { project }) => {
        if (pinnedMode) return $.evolve({})
        ListUrl.pick({ project })
        ListViews.remember()
        const recentProjects = project === '' || project === noProject ? $.model.recentProjects : ListViews.usedProject(project)
        const next = $.evolve({ held: null, project, recentProjects, filtersOpen: false, viewSubmenu: '', selected: [] })
        return crossesPage($.model, { ...$.model, project }) ? next.run(LoadThreadsPage.make(pageRequest($.model, project, $.model.layoutProjects))) : next
      },
      PickedProject: ($, { project: path }) => {
        if (pinnedMode) return $.evolve({})
        const project = ListScope.toggleProject($.model.project, path)
        ListUrl.pick({ project })
        ListViews.remember()
        const picked = path !== noProject && ListScope.projects(project).includes(path)
        const next = $.evolve({ held: null, project, recentProjects: picked ? ListViews.usedProject(path) : $.model.recentProjects, selected: [] })
        return crossesPage($.model, { ...$.model, project }) ? next.run(LoadThreadsPage.make(pageRequest($.model, project, $.model.layoutProjects))) : next
      },
      PickedCreator: ($, { key }) => {
        const by = ListScope.toggleCreator($.model.by, key)
        if (!pinnedMode) {
          ListUrl.pick({ by })
          ListViews.remember()
        }
        // `threads.list` and `threads.search` narrow to the creators picked, so every other pick reads its own first page.
        const again = searchAgain($.model, by)
        return $.evolve({ held: null, by, selected: [], ...again.fields }).run(
          LoadThreadsPage.make(
            pageRequest({ filter: $.model.filter, by, group: readGroup($.model), feed: $.model.feed }, $.model.project, $.model.layoutProjects),
          ),
          ...again.search,
        )
      },
      ChoseAnyCreator: $ => {
        if ($.model.by === '') return $.evolve({ filtersOpen: false, viewSubmenu: '' })
        if (!pinnedMode) {
          ListUrl.pick({ by: '' })
          ListViews.remember()
        }
        const again = searchAgain($.model, '')
        return $.evolve({ by: '', filtersOpen: false, viewSubmenu: '', selected: [], ...again.fields }).run(
          LoadThreadsPage.make(
            pageRequest({ filter: $.model.filter, by: '', group: readGroup($.model), feed: $.model.feed }, $.model.project, $.model.layoutProjects),
          ),
          ...again.search,
        )
      },
      PickedView: ($, { index }) => {
        const view = $.model.views[index]
        if (view === undefined) return $.evolve({})
        // The view drawn now: picking it again only closes the menu, with no history entry and the picks kept.
        if (ListViews.same(view, $.model)) return $.evolve({ filtersOpen: false, viewSubmenu: '', viewBase: view.name })
        // A view kept before Started by names no creator: it lists every creator's threads, whatever was picked before.
        const scope = { ...ListViews.scopeOf(view), project: pinnedMode ? $.model.project : ListViews.scopeOf(view).project, by: view.by ?? '' }
        if (!pinnedMode) {
          ListUrl.pick(scope)
          ListViews.remember()
        }
        const again = searchAgain($.model, scope.by)
        const next = $.evolve({
          ...scope,
          held: null,
          viewBase: view.name,
          filtersOpen: false,
          viewSubmenu: '',
          selected: [],
          selecting: ListScope.onlyArchived(scope.filter) ? false : $.model.selecting,
          ...again.fields,
        })
        return crossesPage($.model, { ...scope, layoutProjects: $.model.layoutProjects })
          ? next.run(LoadThreadsPage.make(pageRequest({ ...scope, feed: $.model.feed }, scope.project, $.model.layoutProjects)), ...again.search)
          : next.run(...again.search)
      },
      SavedCurrentView: $ => {
        if (pinnedMode) return $.evolve({})
        // From the views kept now, not the ones this list read: another tab or list may have saved one since.
        const kept = ListViews.read()
        const views = ListViews.saved(kept, $.model, scopeName($.model))
        if (views === kept) return $.evolve({ views })
        // The new row opens as a field with its generated name selected: Enter keeps it, typing names it (council,
        // 2026-12-18), so a view is named when it is made, not in a rename later.
        const added = views.find(view => ListViews.same(view, $.model))
        return $.evolve({ views, viewName: added === undefined ? null : { view: added, name: added.name, tried: false } }).run(
          RememberListViews.make({ views }),
        )
      },
      UpdatedView: $ => {
        if (pinnedMode) return $.evolve({})
        // From the views kept now, by name: another tab may have saved, moved or removed one since.
        const kept = ListViews.read()
        const views = ListViews.updated(kept, $.model.viewBase, $.model)
        return views === kept ? $.evolve({ views }) : $.evolve({ views }).run(RememberListViews.make({ views }))
      },
      RemovedView: ($, { index }) => {
        if (pinnedMode) return $.evolve({})
        const kept = ListViews.read()
        const view = $.model.views[index]
        // From the views kept now, by scope: another tab may have saved or removed one since, moving the index.
        const views = view === undefined ? kept : ListViews.removed(kept, view)
        if (view === undefined || views.length === kept.length) return $.evolve({ views, viewSubmenu: '' })
        // One press takes it, with no question: the toast's Undo puts it back where it was (owner, 2026-12-18).
        const at = kept.findIndex(each => ListViews.same(each, view))
        // The page's toast offers the Undo, as the command `page.thread.viewundo` tells this list with the view it kept
        // (`UndoneView`): a list that is drawn puts it back where it was.
        toasts.show({
          message: `Removed “${view.name}”`,
          action: { label: 'Undo', command: 'thread.viewundo', input: { view: kept[at] ?? view, index: at } },
        })
        return $.evolve({ views, viewSubmenu: '' }).run(RememberListViews.make({ views }))
      },
      UndoneView: ($, { view, index }) => {
        if (pinnedMode) return $.evolve({})
        const kept = ListViews.read()
        const views = ListViews.restored(kept, view, index)
        return views.length === kept.length ? $.evolve({ views }) : $.evolve({ views }).run(RememberListViews.make({ views }))
      },
      BeganViewRename: ($, { index }) => {
        if (pinnedMode) return $.evolve({})
        // Any view, not only the one drawn: renaming never applies it.
        const view = $.model.views[index]
        // The menu stays open: the view's row turns into the field, beside the views it must not share a name with.
        return view === undefined ? $.evolve({}) : $.evolve({ viewSubmenu: '', viewName: { view, name: view.name, tried: false } })
      },
      TypedViewName: ($, { value }) => ($.model.viewName === null ? $.evolve({}) : $.evolve({ viewName: { ...$.model.viewName, name: value } })),
      CommittedViewName: $ => {
        if (pinnedMode) return $.evolve({})
        const editing = $.model.viewName
        if (editing === null) return $.evolve({})
        const name = editing.name.trim()
        // From the views kept now: another tab or list may have saved or removed one since.
        const kept = ListViews.read()
        // An empty or taken name saves nothing: the field stays open and says why.
        if (viewNameProblem(kept, editing.view, name) !== '') return $.evolve({ views: kept, viewName: { ...editing, tried: true } })
        const views = ListViews.renamed(kept, editing.view, name)
        const viewBase = $.model.viewBase === editing.view.name ? name : $.model.viewBase
        // Focus goes back to the view's row, so the keys carry on in the menu that stayed open.
        return name === editing.view.name
          ? $.evolve({ viewName: null, views: kept }).run(focusViewRow(name))
          : $.evolve({ viewName: null, views, viewBase }).run(RememberListViews.make({ views }), focusViewRow(name))
      },
      // Focus goes back to the view's row, as after Enter, so the keys carry on in the menu.
      CancelledViewName: $ => ($.model.viewName === null ? $.evolve({}) : $.evolve({ viewName: null }).run(focusViewRow($.model.viewName.view.name))),
      LeftViewName: $ => {
        if (pinnedMode) return $.evolve({})
        const editing = $.model.viewName
        if (editing === null) return $.evolve({})
        const kept = ListViews.read()
        const name = editing.name.trim()
        const views = ListViews.renamed(kept, editing.view, name)
        // A name that cannot be kept stays in the field with its reason, never dropped unseen (visual council, 2026-12-18).
        if (viewNameProblem(kept, editing.view, name) !== '') return $.evolve({ views: kept, viewName: { ...editing, tried: true } })
        const viewBase = $.model.viewBase === editing.view.name ? name : $.model.viewBase
        return name === editing.view.name ? $.evolve({ viewName: null }) : $.evolve({ viewName: null, views, viewBase }).run(RememberListViews.make({ views }))
      },
      TypedQuery: ($, { value }) => {
        if (!pinnedMode) searchWriter.schedule(value)
        return $.evolve({ held: null, query: value, hits: [], searching: value.trim() !== '', error: '', selected: [] }).run(
          value.trim() === '' ? ReadClock.make() : searchOf(value, $.model.by, $.model.feed),
        )
      },
      ClearedQuery: $ => {
        if (!pinnedMode) {
          searchWriter.cancel()
          ListUrl.write({ q: '' })
        }
        return $.evolve({ query: '', hits: [], searching: false, error: '', selected: [] })
      },
      SearchLeft: $ => ($.model.query.trim() === '' && $.model.searchOpen ? $.evolve({ searchOpen: false }) : $.evolve({})),
      ChoseListAction: ($, { value }) => {
        if (value === 'search')
          return $.evolve({ filtersOpen: false, viewSubmenu: '', searchOpen: true }).run(HtmlCommand.Focus.make({ ref: searchFieldRef }).pipe(Command.asNoop))
        if (value === 'add-project')
          return $.evolve({ filtersOpen: false, viewSubmenu: '' }).emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', add: 'project' } }))
        if (value === 'select')
          return $.evolve({ held: null, filtersOpen: false, viewSubmenu: '', selecting: !$.model.selecting, selectionError: '', selected: [] })
        const filter = ListScope.onlyArchived($.model.filter) ? '' : 'archived'
        if (!pinnedMode) {
          ListUrl.pick({ filter })
          ListViews.remember()
        }
        const next = $.evolve({
          filter,
          filtersOpen: false,
          viewSubmenu: '',
          selected: [],
          selecting: ListScope.onlyArchived(filter) ? false : $.model.selecting,
        })
        return crossesPage($.model, { ...$.model, filter })
          ? next.run(
              LoadThreadsPage.make(pageRequest({ filter, by: $.model.by, group: $.model.group, feed: $.model.feed }, $.model.project, $.model.layoutProjects)),
            )
          : next
      },
      ScopedProject: ($, { project }) => {
        if (pinnedMode) return $.evolve({})
        // The value at subscription comes too: the one the list mounted on changes nothing.
        if (project === $.model.scoped) return $.evolve({})
        const next = scoped(ListUrl.read(), project)
        const evolved = $.evolve({ ...next, selected: [] })
        const scope = { filter: $.model.filter, by: $.model.by, group: next.group, feed: $.model.feed }
        return next.project === $.model.project && !crossesPage($.model, { ...scope, project: next.project, layoutProjects: $.model.layoutProjects })
          ? evolved
          : evolved.run(LoadThreadsPage.make(pageRequest(scope, next.project, $.model.layoutProjects)))
      },
      LayoutProjects: ($, { projects }) => {
        if (pinnedMode) return $.evolve({})
        // The value at subscription comes too: the list the view mounted on changes nothing.
        if (layoutKey(projects) === layoutKey($.model.layoutProjects)) return $.evolve({})
        const next = $.evolve({
          held: null,
          layoutProjects: projects,
          hits: $.model.project === '' ? $.model.hits.filter(hit => inListProject(hit.thread, '', projects)) : $.model.hits,
          selected: [],
        })
        // A chosen project is unaffected; All reads the new bubbles' projects, and the search runs again over them.
        if ($.model.project !== '') return next
        const reloaded = next.run(LoadThreadsPage.make(pageRequest($.model, '', projects)))
        return $.model.query.trim() === '' ? reloaded : reloaded.run(searchOf($.model.query, $.model.by, $.model.feed))
      },
      UrlState: ($, { q, sort, filter, by, ...url }) => {
        if (pinnedMode) return $.evolve({})
        searchWriter.cancel()
        // While the page's project scope is on, the bubbles choose the project, whatever the address bar's names.
        const { group, project } = scoped(url, $.model.scoped)
        // Back and Forward land on a scope the person chose: a list opened later starts on it, not on the one left.
        ListViews.remember()
        const next = $.evolve({
          held: null,
          query: q,
          searchOpen: false,
          sort,
          filter,
          group,
          project,
          by,
          hits: [],
          searching: q.trim() !== '',
          selected: [],
          selecting: ListScope.onlyArchived(filter) ? false : $.model.selecting,
        })
        // Back and Forward cross the same boundary the filter's own control does.
        const reloaded = crossesPage($.model, { filter, project, by, group, layoutProjects: $.model.layoutProjects })
          ? next.run(LoadThreadsPage.make(pageRequest({ filter, by, group, feed: $.model.feed }, project, $.model.layoutProjects)))
          : next
        return q.trim() === '' ? reloaded : reloaded.run(searchOf(q, by, $.model.feed))
      },
      ToggledFilters: ($, { open }) => {
        // Closing with a name being typed keeps it when it can be kept, as a field left by a press elsewhere does; one
        // that cannot is dropped with the menu.
        const editing = $.model.viewName
        if (!open && editing !== null) {
          const kept = ListViews.read()
          const name = editing.name.trim()
          const views = ListViews.renamed(kept, editing.view, name)
          const closed = { filtersOpen: false, viewSubmenu: '' as const, viewName: null }
          return viewNameProblem(kept, editing.view, name) !== '' || name === editing.view.name
            ? $.evolve(closed)
            : $.evolve({ ...closed, views }).run(RememberListViews.make({ views }))
        }
        // Opening reads the saved views again: another tab or list may have saved or removed one.
        return $.evolve({
          filtersOpen: open,
          viewSubmenu: open ? $.model.viewSubmenu : '',
          ...(open
            ? {
                views: pinnedMode ? $.model.views : ListViews.read(),
                recentProjects: pinnedMode ? $.model.recentProjects : ListViews.recentProjects(),
                displayOpen: false,
              }
            : {}),
        })
      },
      ToggledDisplayMenu: ($, { open }) => $.evolve({ displayOpen: open, viewSubmenu: '', ...(open ? { filtersOpen: false } : {}) }),
      ToggledChildren: ($, { threadId }) => {
        // A fold keeps a running row folded and an opening shows every subagent, also the settled ones.
        const placed = $.model.held === null ? $.model : { ...$.model, ...$.model.held }
        const open = opensChildren(placed, threadId) && !childRows(placed).onlyFinished(threadId)
        const others = (ids: ReadonlyArray<string>) => ids.filter(id => id !== threadId)
        const expandedParents = open ? others($.model.expandedParents) : [...others($.model.expandedParents), threadId].slice(-maxOpenedParents)
        const foldedParents = open ? [...others($.model.foldedParents), threadId].slice(-maxOpenedParents) : others($.model.foldedParents)
        // A fold only hides the row's page (owner 2026-12-20: dropped, its subagents left Running and came back seconds
        // later); an opening draws it at once and reads it again behind, so what changed while it was folded shows.
        const finishedShown = $.model.finishedShown.filter(id => id !== threadId)
        const waitingShown = $.model.waitingShown.filter(id => id !== threadId)
        const remember = RememberListFolds.make({ folds: { collapsed: $.model.collapsed, expandedParents, foldedParents } })
        // The item under the row says again what it draws once it is mounted again.
        const childrenDrawn = Record.remove($.model.childrenDrawn, threadId)
        // An opening with no page yet draws placeholder lines at once; a fold clears the read's note until next time.
        const childReads = open
          ? Record.remove($.model.childReads, threadId)
          : $.model.childPages[threadId] === undefined
            ? { ...$.model.childReads, [threadId]: { loading: true, error: '' } }
            : Record.remove($.model.childReads, threadId)
        const selected = selectionLeft({ ...$.model, held: null, expandedParents, foldedParents, finishedShown, waitingShown, childrenDrawn })
        const folded = $.evolve({
          held: null,
          expandedParents,
          foldedParents,
          finishedShown,
          waitingShown,
          branches: Record.remove($.model.branches, threadId),
          childrenDrawn,
          linkedWork: Record.remove($.model.linkedWork, threadId),
          childReads,
          selected,
          ...(open ? { childAhead: $.model.childAhead === threadId ? '' : $.model.childAhead } : {}),
        })
        if (open || $.model.childPages[threadId] === undefined) return folded.run(remember)
        return folded.run(remember, LoadChildren.make({ parent: threadId, limit: childPageLimit($.model), ...askedAt($.model.feed) }))
      },
      AheadChildren: ($, { threadId }) => {
        const read = $.model.childReads[threadId]
        const cleared = read === undefined || read.error === '' ? $.model.childReads : { ...$.model.childReads, [threadId]: { loading: true, error: '' } }
        return $.evolve({ childAhead: threadId, childReads: cleared })
      },
      UnaheadChildren: ($, { threadId }) => ($.model.childAhead === threadId ? $.evolve({ childAhead: '' }) : $.evolve({})),
      RetriedChildren: ($, { threadId }) => {
        // A failed Show more asks its own page again, with the cursor and limit it was asked with.
        const again = repeatedPageRead($.model, threadId)
        if (again !== undefined) {
          return $.evolve({ childReads: again.childReads, childPages: again.childPages }).run(
            LoadChildren.make({ parent: threadId, limit: again.limit, cursor: again.cursor, ...askedAt($.model.feed) }),
          )
        }
        const loading = $.evolve({ childReads: { ...$.model.childReads, [threadId]: { loading: true, error: '' } } })
        return $.model.childPages[threadId] === undefined
          ? loading
          : loading.run(LoadChildren.make({ parent: threadId, limit: childPageLimit($.model), ...askedAt($.model.feed) }))
      },
      ToggledFinishedChildren: ($, { threadId }) => {
        const finishedShown = $.model.finishedShown.includes(threadId)
          ? $.model.finishedShown.filter(id => id !== threadId)
          : [...$.model.finishedShown, threadId]
        return $.evolve({ held: null, finishedShown, selected: selectionLeft({ ...$.model, held: null, finishedShown }) })
      },
      ToggledWaitingChildren: ($, { threadId }) => {
        const waitingShown = $.model.waitingShown.includes(threadId) ? $.model.waitingShown.filter(id => id !== threadId) : [...$.model.waitingShown, threadId]
        return $.evolve({ held: null, waitingShown, selected: selectionLeft({ ...$.model, held: null, waitingShown }) })
      },
      ShowMoreChildren: ($, { threadId }) => {
        const page = $.model.childPages[threadId]
        const read = $.model.childReads[threadId]
        // A Show more that failed is tried again as Try again does it: the page was shown more when it was first pressed.
        const again = read !== undefined && read.error !== '' ? repeatedPageRead($.model, threadId) : undefined
        if (again !== undefined) {
          return $.evolve({ childReads: again.childReads, childPages: again.childPages }).run(
            LoadChildren.make({ parent: threadId, limit: again.limit, cursor: again.cursor, ...askedAt($.model.feed) }),
          )
        }
        if (page === undefined || page.loading) return $.evolve({})
        const shown = page.shown + $.model.subagentsMore
        const reads = page.next !== null && page.threads.length < shown
        const opened = $.evolve({ held: null, childPages: { ...$.model.childPages, [threadId]: { ...page, shown, loading: reads } } })
        return reads && page.next !== null
          ? opened.run(LoadChildren.make({ parent: threadId, limit: shown - page.threads.length, cursor: page.next, ...askedAt($.model.feed) }))
          : opened
      },
      ReceivedChildren: ($, { parent, threads: read, next, facts = [], failed = [], asked }) => {
        if (!opensChildren($.model, parent) && $.model.childAhead !== parent) return $.evolve({})
        const threads = ThreadFeed.withoutRemoved($.model.feed, read, asked)
        // The failed subagents are active threads, not page rows: Show more counts the page's, and childRows nests these
        // under their parent by its facts, the same as the threads of the counts.
        const failedThreads = ThreadFeed.withoutRemoved($.model.feed, failed, asked)
        const failedIds = new Set(failedThreads.map(thread => thread.id))
        const page = $.model.childPages[parent]
        // The page's facts count as this facts version's read, so the list's own read does not ask for them again.
        const fresh = facts.filter(fact => $.model.factsAt[fact.thread] !== factsStale)
        const landed = {
          ...rememberRows($.model),
          childPages: {
            ...$.model.childPages,
            [parent]: { threads: mergePage(page?.threads ?? [], threads), next, shown: page?.shown ?? $.model.subagentsShown, loading: false },
          },
          activeThreads: [...$.model.activeThreads.filter(thread => !failedIds.has(thread.id)), ...failedThreads],
          childReads: Record.remove($.model.childReads, parent),
          facts: { ...$.model.facts, ...Object.fromEntries(fresh.map(fact => [fact.thread, withPendingMark(fact, $.model.pendingMarks[fact.thread])])) },
          factsAt: { ...$.model.factsAt, ...Object.fromEntries(fresh.map(fact => [fact.thread, $.model.factsVersion])) },
        }
        const askedByPerson = $.model.expandedParents.includes(parent) && (page === undefined || page.loading)
        return $.evolve({ ...landed, held: askedByPerson ? null : holdBeforeChange($.model), painted: paintedAfter({ ...$.model, ...landed }) })
      },
      ReadingActiveSubagents: ($, { ids }) => $.evolve({ activeReading: ids }),
      LoadedActiveSubagents: ($, { threads: answered, gone, asked }) => {
        const threads = ThreadFeed.withoutRemoved($.model.feed, answered, asked)
        const read = new Set(threads.map(thread => thread.id))
        const loaded = {
          held: holdBeforeChange($.model),
          activeThreads: [...$.model.activeThreads.filter(thread => !read.has(thread.id)), ...threads],
          activeGone: [...new Set([...$.model.activeGone, ...gone])],
          activeReading: null,
          threadsAsked: $.model.activeReading ?? $.model.threadsAsked,
        }
        return $.evolve({ ...loaded, painted: paintedAfter({ ...$.model, ...loaded }) })
      },
      ChildrenFailed: ($, { parent, message, cursor, limit }) => {
        const failedPage = $.model.childPages[parent]
        // A failed Show more is no longer loading (its button is not busy); a failed first page leaves a Show more that runs alone.
        return $.evolve({
          childReads: {
            ...$.model.childReads,
            [parent]: { loading: false, error: message, ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) },
          },
          ...(cursor === undefined || failedPage === undefined ? {} : { childPages: { ...$.model.childPages, [parent]: { ...failedPage, loading: false } } }),
          painted: paintedAfter($.model),
        })
      },
      SubagentWindow: ($, { shown, more }) => $.evolve({ subagentsShown: shown, subagentsMore: more }),
      ArchiveGroup: ($, { threadIds }) => {
        const picked = [...new Set(threadIds)].slice(0, maxSelected)
        return picked.length === 0 ? $.evolve({}) : $.evolve({ selected: picked }).run(ArchiveSelected.make({ threadIds: picked }))
      },
      ReadingCounts: $ => $.evolve({ countsReading: true }),
      LoadedCounts: ($, { counts }) => {
        const read = { counts, countsReading: false, held: holdBeforeChange($.model), ...rememberRows($.model) }
        // How an unheard turn ended (failed, waiting) is only in the row's facts: they are read again, for those rows alone.
        const ended = endedUnheard({ ...$.model, ...read })
        const factsAt = ended.length === 0 ? $.model.factsAt : { ...$.model.factsAt, ...Object.fromEntries(ended.map(facts => [facts.thread, factsStale])) }
        return $.evolve({ ...read, factsAt, selected: selectionAfter($.model, read), painted: paintedAfter({ ...$.model, ...read }) })
      },
      LoadedHosts: ($, { hosts }) => $.evolve({ hosts }),
      HoverCapable: ($, { yes }) => $.evolve({ canHover: yes }),
      PointedRow: ($, { thread }) => (!$.model.canHover || $.model.compact ? $.evolve({}) : $.evolve({ hover: hoverIntent.pointed($.model.hover, thread) })),
      HoveredChild: ($, { phase, row, at }) => {
        if (!$.model.canHover || $.model.compact) return $.evolve({})
        if (phase === 'off') return $.evolve({ hover: hoverIntent.left($.model.hover, row.id, at) })
        return $.evolve({ hoveredChild: row, ...(phase === 'on' ? { hover: hoverIntent.pointed($.model.hover, row.id) } : {}) })
      },
      LeftRow: ($, { thread, at }) => $.evolve({ hover: hoverIntent.left($.model.hover, thread, at) }),
      RestedOnRow: ($, { thread }) => $.evolve({ hover: hoverIntent.rested($.model.hover, thread) }),
      ClosedRowCard: $ => $.evolve({ hover: hoverIntent.closed() }),
      LoadedRowUsage: ($, { thread, usage }) => $.evolve({ rowUsage: { ...$.model.rowUsage, [thread]: usage } }),
      ResetList: $ => {
        // Clear filters puts back what is shown, every thread of every project; the order and grouping are Display's.
        // A pinned list stays on its project and writes no shared URL state.
        if (!pinnedMode) {
          ListUrl.write({ filter: '', project: '', by: '' }, 'push')
          ListViews.remember()
        }
        const project = pinnedMode ? $.model.project : ''
        const again = searchAgain($.model, '')
        const next = $.evolve({ held: null, filter: '', project, by: '', filtersOpen: false, viewSubmenu: '', selected: [], ...again.fields })
        const cleared = { filter: '', project, by: '', group: $.model.group, layoutProjects: $.model.layoutProjects }
        return crossesPage($.model, cleared)
          ? next.run(LoadThreadsPage.make(pageRequest({ ...cleared, feed: $.model.feed }, project, $.model.layoutProjects)), ...again.search)
          : next.run(...again.search)
      },
      ChoseGroup: ($, { group }) => {
        // Picking the grouping already on unselects it: one flat list (`none`), as the other lists' grouping toggles do.
        const next = group === $.model.group && group !== 'none' ? 'none' : group
        if (next === $.model.group) return $.evolve({})
        const { layout, commands } = groupedBy($.model, next, pinnedMode)
        return $.evolve({ held: null, group: next, layout }).run(...commands)
      },
      ChoseLayout: ($, { layout }) =>
        layout === 'board' && !$.model.boardOffered ? $ : $.evolve({ layout, displayOpen: false }).run(layoutUrl.save({ layout })),
      LayoutOpened: ($, { layout }) => $.evolve({ layout: $.model.boardOffered ? layout : 'list' }),
      Dragged: ($, { threadId }) => $.evolve({ dragging: threadId }),
      Dropped: $ => $.evolve({ dragging: '', draggingFolder: '' }),
      /**
       * A card dropped on a column runs the message the card's own menu and keys already send (`MarkThread`,
       * `ArchiveThread`, `RestoreThread`): a drag can do nothing a keyboard and a menu cannot, and a column that no command
       * sets (`Running`, `Waiting`, `Needs you`) takes no card at all.
       */
      DroppedOn: ($, { threadId, to }) => {
        const thread = knownThreads($.model).find(each => each.id === threadId)
        const move = thread === undefined ? undefined : dropOf($.model, thread, to)
        if (move === undefined || move._tag === 'Refused') return $.evolve({ dragging: '' })
        if (move.command === 'archive') return $.evolve({ held: null, dragging: '', menu: '' }).run(ArchiveThread.make({ threadId }))
        if (move.command === 'unarchive') return $.evolve({ held: null, dragging: '', menu: '' }).run(UnarchiveThread.make({ threadId }))
        // The pointer that dropped the card is still on the list: its rows let go, so the card lands at once.
        const mark: RowMark = move.command === 'pin' ? 'pin' : 'unpin'
        const drawn = markDrawn($.model, { threadId, mark })
        return (drawn === null ? $.evolve({ dragging: '' }) : $.evolve({ held: null, dragging: '', ...drawn })).run(MarkThread.make({ threadId, mark }))
      },
      DoneSelected: $ => {
        const { command, error } = selectionAction($.model, 'done')
        const next = $.evolve({ selectionError: error })
        return command === undefined ? next : next.run(command)
      },
      FinishedSelection: ($, { threads }) => {
        const selected = $.model.selected.filter(id => !threads.includes(id))
        return $.evolve({ selected, selecting: selected.length > 0, factsVersion: $.model.factsVersion + 1 })
      },
      MarkThread: ($, { threadId, mark }) => {
        const current = $.model.facts[threadId]
        if (mark === 'done' || current === undefined) return $.evolve({ menu: '' }).run(MarkThread.make({ threadId, mark }))
        // Optimistic: the row takes the mark and its section at once, while `threads.mark` is in flight.
        const drawn = markDrawn($.model, { threadId, mark })
        return (drawn === null ? $.evolve({ menu: '' }) : $.evolve({ held: null, menu: '', ...drawn })).run(MarkThread.make({ threadId, mark }))
      },
      // The marks moved a row between sections: read the facts again to reconcile the server's answer.
      Marked: ($, { threadId, mark }) => {
        const pending = $.model.pendingMarks[threadId]
        // Done can wait on a dialog. Only show its mark once the write has succeeded.
        const current = $.model.facts[threadId]
        if (mark === 'done' && pending === undefined && current !== undefined) {
          return $.evolve({ held: null, facts: { ...$.model.facts, [threadId]: { ...current, done: true } }, factsVersion: $.model.factsVersion + 1 })
        }
        if (pending === undefined || (mark !== undefined && pending.mark !== mark)) return $.evolve({ factsVersion: $.model.factsVersion + 1 })
        const { [threadId]: _reconciled, ...pendingMarks } = $.model.pendingMarks
        return $.evolve({ pendingMarks, factsVersion: $.model.factsVersion + 1 })
      },
      MarkFailed: ($, { threadId, mark, message }) => {
        const pending = $.model.pendingMarks[threadId]
        if (pending === undefined || pending.mark !== mark) return $.evolve({ factsVersion: $.model.factsVersion + 1, error: message })
        const facts = { ...$.model.facts, [threadId]: pending.before }
        const from = sectionOfModel($.model, threadId)
        const to = sectionOfModel({ ...$.model, facts }, threadId)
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
      Guessed: ($, { event }) => {
        const { id, guess, step, at } = event
        if (guess._tag === 'Renamed' || guess._tag === 'Archived') {
          const guesses = ThreadGuesses.pendingAfter($.model.guesses, event)
          if (step !== 'held') return $.evolve({ guesses })
          const settle = (rows: ReadonlyArray<Thread>) => ThreadGuesses.settled(rows, { id, guess, at })
          const shown = [
            ...$.model.threads,
            ...$.model.activeThreads,
            ...$.model.hits.map(hit => hit.thread),
            ...Object.values($.model.childPages).flatMap(page => page.threads),
          ]
          // A row newer than the archive was restored since: nothing holds it back.
          const restored = shown.some(row => row.id === guess.threadId && row.updatedAt >= at)
          return $.evolve({
            guesses,
            feed: guess._tag === 'Archived' && !restored ? ThreadFeed.archivedHere($.model.feed, [guess.threadId]) : $.model.feed,
            threads: settle($.model.threads),
            childPages: Record.map($.model.childPages, page => ({ ...page, threads: settle(page.threads) })),
            activeThreads: settle($.model.activeThreads),
            hits: $.model.hits.flatMap(hit => settle([hit.thread]).map(thread => ({ ...hit, thread }))),
          })
        }
        // A mark: the row takes it in the list that did not press it too, through the same pending patch.
        const pressed = step === 'guessed' ? markedElsewhere($.model, event) : Record.filter($.model.pendingMarks, pending => pending.guess === id)
        const moved = Object.entries(pressed)
        if (moved.length === 0) return $.evolve({})
        if (step === 'held') {
          // Only the marked rows read their facts again: the others did not move.
          return $.evolve({
            pendingMarks: Record.filter($.model.pendingMarks, pending => pending.guess !== id),
            factsAt: { ...$.model.factsAt, ...Object.fromEntries(moved.map(([threadId]) => [threadId, factsStale])) },
          })
        }
        const shown = (pending: PendingMark) => (step === 'guessed' ? withPendingMark(pending.before, pending) : pending.before)
        const facts = { ...$.model.facts, ...Object.fromEntries(moved.map(([threadId, pending]) => [threadId, shown(pending)])) }
        const counts = moved.reduce<Counts | null>(
          (current, [threadId]) => adjustCounts(current, sectionOfModel($.model, threadId), sectionOfModel({ ...$.model, facts }, threadId)),
          $.model.counts,
        )
        return $.evolve({
          facts,
          counts,
          pendingMarks: step === 'guessed' ? { ...$.model.pendingMarks, ...pressed } : Record.filter($.model.pendingMarks, pending => pending.guess !== id),
        })
      },
      // A mark a command made elsewhere: nothing of it is applied here, so the rows' facts are read again.
      RemoteMarked: $ => $.evolve({ factsVersion: $.model.factsVersion + 1 }),
      CopyLink: ($, { threadId }) => $.evolve({ menu: '' }).run(CopyLink.make({ threadId })),
      CopiedLink: ($, { copied }) => {
        toasts.show({ message: copied ? 'Link copied' : 'Could not copy the link: the browser refused the clipboard.' })
        return $.evolve({})
      },
      ReadingFacts: ($, read) =>
        $.evolve({
          factsReading: read,
          factsAt: Record.filter($.model.factsAt, (at, thread) => at !== factsStale || !read.wanted.split(',').includes(thread)),
        }),
      LoadedFacts: ($, { facts }) => {
        // Rows known before the first page landed are not the list's: their facts place none of its rows. A read that asked
        // for no row says nothing of rows that came while it ran.
        const askedNone = $.model.factsReading?.wanted === '' && $.model.threads.some(thread => $.model.facts[thread.id] === undefined)
        const coversRows = $.model.firstPage !== undefined && !askedNone
        const answered = new Set(facts.map(fact => fact.thread))
        const reading = $.model.factsReading
        const wanted = reading?.wanted.split(',') ?? []
        const asked = [...$.model.factsMissed, ...wanted]
        const moved = wanted.some(thread => $.model.factsAt[thread] === factsStale)
        /** Asked for before the row's run moved: a hold it names that the row no longer shows is the one that ended. */
        const namesEndedHold = (fact: Facts) => {
          const known = $.model.facts[fact.thread]
          return fact.waitingOn === 'held' && $.model.factsAt[fact.thread] === factsStale && known !== undefined && known.waitingOn !== 'held'
        }
        const read = {
          held: holdBeforeChange($.model),
          ...rememberRows($.model),
          facts: {
            ...$.model.facts,
            ...Object.fromEntries(
              facts.map(fact => [fact.thread, withPendingMark(namesEndedHold(fact) ? holdOver(fact) : fact, $.model.pendingMarks[fact.thread])]),
            ),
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
          factsMissed: [...new Set(asked)].filter(id => id !== '' && !answered.has(id)),
          factsRead: $.model.factsRead || coversRows,
        }
        // A turn that ended while its row was read: the answer can still say working. When the same rows are wanted again the
        // key is the one that just ended, which starts no read, and Running kept a thread that was done (2026-12-24).
        const same = moved && wantedFacts({ ...$.model, ...read }) === reading?.wanted
        const factsRepeats = same ? $.model.factsRepeats + 1 : $.model.factsRepeats
        return $.evolve({ ...read, factsRepeats, selected: selectionAfter($.model, read), painted: paintedAfter({ ...$.model, ...read }) })
      },
      Watched: ($, { event }) => {
        // A feed restart re-sends the whole list for the server's default filter: list again from the first page as this
        // view asks it. A re-read of the first page alone would lose the rows that slid from it onto a page already loaded.
        // The feed starts with the page, so its first snapshot is usually the page itself, unless the connection dropped
        // before it came. A later one always reads: it can carry what no revision here counts (another host's shared row).
        if (event._tag === 'Snapshot') {
          const first = !$.model.heardSnapshot
          if (first && $.model.awaitingPage) return $.evolve({ heardSnapshot: true, snapshotBefore: event.cursor ?? '' })
          const heard = $.evolve({ heardSnapshot: true, snapshotBefore: null })
          if (first && ThreadFeed.holds($.model.feed, event.cursor)) return heard
          return heard.run(LoadThreadsPage.make(pageRequest($.model, $.model.project, $.model.layoutProjects)))
        }
        // The Snapshot after a Gone relists even when it is the first one heard: a page read before it may miss rows.
        if (event._tag === 'Gone') return $.evolve({ heardSnapshot: true })
        // A Bookmark only moves the resume cursor.
        if (event._tag === 'Bookmark') return $.evolve({})
        const removed = event._tag === 'Removed'
        const change = { thread: removed ? event.thread : event.thread.id, cursor: event.cursor, removed }
        const feed = ThreadFeed.accept($.model.feed, change)
        if (feed === undefined) {
          // The last full page was read after this change, so it says where the thread is now. Only the rows read apart
          // from it can still miss a removal, and one whose thread that page lists was undone since.
          const overtaken = ThreadFeed.overtaken($.model.feed, change)
          const listed = $.model.threads.some(thread => thread.id === change.thread && thread.archivedAt === null)
          if (overtaken === undefined || (removed && listed)) return $.evolve({})
          if (!removed) return $.evolve({ feed: overtaken })
          return $.evolve({ feed: overtaken, ...withoutApart($.model, new Set([change.thread])) })
        }
        if (event._tag === 'Removed') {
          clearGeneratingTitle(change.thread)
          return $.evolve({
            feed,
            held: holdBeforeChange($.model),
            threads: $.model.threads.filter(thread => thread.id !== event.thread),
            ...withoutApart($.model, new Set([event.thread])),
            generatingTitles: $.model.generatingTitles.filter(id => id !== event.thread),
          })
        }
        const thread = event.thread
        const stopped = thread.archivedAt !== null && $.model.generatingTitles.includes(thread.id)
        if (stopped) clearGeneratingTitle(thread.id)
        // The same thread can be on the main page, its parent's page and in the active set. Update every copy,
        // even when a project filter keeps it off the main page.
        const loaded = $.model.threads.find(row => row.id === thread.id)
        const apart =
          $.model.activeThreads.find(row => row.id === thread.id) ??
          Object.values($.model.childPages)
            .map(page => page.threads.find(row => row.id === thread.id))
            .find(row => row !== undefined)
        const replace = (rows: ReadonlyArray<Thread>) => rows.map(row => (row.id === thread.id ? thread : row))
        const copies = {
          held: thread.archivedAt === null ? holdBeforeChange($.model) : null,
          feed,
          generatingTitles: stopped ? $.model.generatingTitles.filter(id => id !== thread.id) : $.model.generatingTitles,
          hits: $.model.hits.map(hit => (hit.thread.id === thread.id ? { ...hit, thread } : hit)),
          factsAt: (loaded ?? apart)?.updatedAt === thread.updatedAt ? Record.remove($.model.factsAt, thread.id) : $.model.factsAt,
          ...(apart === undefined
            ? {}
            : thread.archivedAt !== null
              ? withoutApart($.model, new Set([thread.id]))
              : {
                  activeThreads: replace($.model.activeThreads),
                  childPages: Record.map($.model.childPages, page =>
                    page.threads.some(row => row.id === thread.id) ? { ...page, threads: replace(page.threads) } : page,
                  ),
                }),
        }
        if (loaded !== undefined) return $.evolve({ ...copies, threads: replace($.model.threads) })
        // A row not loaded yet joins the top of the page only when it belongs to the project and filter drawn now.
        const creatorsSeen = seenCreators($.model.creatorsSeen, [thread])
        if (!joinsList(thread, $.model)) return $.evolve({ ...copies, creatorsSeen })
        return $.evolve({
          ...copies,
          creatorsSeen,
          threads: [thread, ...$.model.threads],
          // View › Project offers it at once, as a page read that named it would.
          projects: thread.project === null || $.model.projects.includes(thread.project) ? $.model.projects : [...$.model.projects, thread.project].sort(),
        })
      },
      ChoseSort: ($, { sort }) => {
        if (!pinnedMode) {
          ListUrl.write({ sort }, 'push')
          ListViews.remember()
        }
        return $.evolve({ held: null, sort, selected: [] })
      },
      // The configured order only fills the address's `''`: a named order, picked before or after this arrives, stays.
      LoadedListSort: ($, { sort }) => $.evolve({ listSort: sort, listSortLoaded: true }),
      LoadedListDisplay: ($, { display }) => {
        const boardOffered = display.board !== false
        const leavesBoard = !boardOffered && $.model.layout === 'board'
        return $.evolve({
          ...resolveListDisplay(display, $.model.displayChoice, phoneScreen()),
          listDisplayLoaded: true,
          boardOffered,
          ...(leavesBoard ? { layout: 'list' as const } : {}),
        }).run(...(leavesBoard ? [layoutUrl.save({ layout: 'list' })] : []))
      },
      ChoseFilter: ($, { filter }) => {
        if (!pinnedMode) {
          ListUrl.pick({ filter })
          ListViews.remember()
        }
        // Another scope draws other rows, so a pick taken in the old one would name a row nobody can see.
        const next = $.evolve({ held: null, filter, selected: [], selecting: ListScope.onlyArchived(filter) ? false : $.model.selecting })
        // Only a Show with Archived ticked asks for archived threads, so crossing that boundary needs a page of its own.
        return crossesPage($.model, { ...$.model, filter })
          ? next.run(
              LoadThreadsPage.make(
                pageRequest({ filter, by: $.model.by, group: readGroup($.model), feed: $.model.feed }, $.model.project, $.model.layoutProjects),
              ),
            )
          : next
      },
      ToggledShow: ($, { state }) => {
        const filter = ListScope.toggleState($.model.filter, state)
        if (!pinnedMode) {
          ListUrl.pick({ filter })
          ListViews.remember()
        }
        const next = $.evolve({ held: null, filter, selected: [], selecting: ListScope.onlyArchived(filter) ? false : $.model.selecting })
        return crossesPage($.model, { ...$.model, filter })
          ? next.run(
              LoadThreadsPage.make(
                pageRequest({ filter, by: $.model.by, group: readGroup($.model), feed: $.model.feed }, $.model.project, $.model.layoutProjects),
              ),
            )
          : next
      },
      // `threads.search` takes one project at most: on All under a bubble list, the hits of other projects are left out here.
      FoundHits: ($, { hits: found, asked, notSearched = [], note = '' }) => {
        const hits = found.filter(hit => ThreadFeed.withoutRemoved($.model.feed, [hit.thread], asked).length > 0)
        return $.evolve({
          notSearched,
          searchNote: note,
          // Started by is the server's: `threads.search` searched the picked creators' threads only.
          hits: $.model.project === '' ? hits.filter(hit => inListProject(hit.thread, '', $.model.layoutProjects)) : hits,
          searching: false,
          error: '',
        })
      },
      SearchFailed: ($, { message }) => $.evolve({ searching: false, error: message }),
      ReachedEnd: $ =>
        $.model.next === null || $.model.loadingMore || $.model.query.trim() !== ''
          ? $.evolve({})
          : $.evolve({ loadingMore: true, slowMore: false }).run(
              LoadThreadsPage.make(moreRequest($.model, $.model.next, $.model.project, $.model.layoutProjects)),
              WaitSlowMore.make({ cursor: $.model.next }),
            ),
      ListOrder: ($, { bottom }) => $.evolve({ bottom }),
      ListHeld: ($, { held }) => {
        if (held) return $.evolve({ hands: true, held: $.model.painted ? ($.model.held ?? placesAtRest($.model)) : null })
        const released = { ...$.model, held: null, hands: false }
        return $.evolve({ held: null, hands: false, selected: selectionAfter(released, {}) })
      },
      // A row that just aged past the settle delay reads its facts again, and only it.
      Ticked: ($, { now }) => {
        const before = new Set(agedRows($.model).map(facts => facts.thread))
        const aged = agedRows({ ...$.model, now }).filter(facts => !before.has(facts.thread))
        const read = {
          held: holdBeforeChange($.model),
          now,
          factsAt: aged.length === 0 ? $.model.factsAt : { ...$.model.factsAt, ...Object.fromEntries(aged.map(facts => [facts.thread, factsStale])) },
        }
        return $.evolve({ ...read, selected: selectionAfter($.model, read) })
      },
      ReviewsMoved: $ => $.evolve({ factsVersion: $.model.factsVersion + 1 }),
      TurnProgress: ($, { step }) => {
        const changed = (step.state ?? '') !== runStateOf($.model.activity, step.threadId)
        const known = $.model.facts[step.threadId]
        // The row's new age and place come from `threads.watch`; a turn ran on it, so it is no longer a draft. Only its
        // own facts are read again (the other rows did not move). A run that settled reads them too, so a background job
        // that just ended drops the row's waiting state even when the job's run never had a chip of its own.
        const read = {
          held: holdBeforeChange($.model),
          ...(changed ? rememberRows($.model) : {}),
          activity: withRunState($.model.activity, step.threadId, step.state),
          facts: step.state === 'running' && known?.waitingOn === 'held' ? { ...$.model.facts, [step.threadId]: holdOver(known) } : $.model.facts,
          factsAt: changed || step.state === null ? { ...$.model.factsAt, [step.threadId]: factsStale } : $.model.factsAt,
          empty: $.model.empty.includes(step.threadId) ? $.model.empty.filter(id => id !== step.threadId) : $.model.empty,
        }
        return $.evolve({ ...read, selected: selectionAfter($.model, read) })
      },
      Failed: ($, { message }) => {
        const failed = $.evolve({
          awaitingPage: false,
          snapshotBefore: null,
          searching: false,
          loadingMore: false,
          slowMore: false,
          menu: '',
          renaming: null,
          error: message,
        })
        // The feed started while the first page was asked for: the server answers now, so ask it again.
        return $.model.snapshotBefore === null ? failed : failed.run(LoadThreadsPage.make(pageRequest($.model, $.model.project, $.model.layoutProjects)))
      },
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
        // A line another plugin draws is not this component's to focus: the kit gives it back to the line, the menu's trigger.
        return focusBack && $.model.menu !== '' && !itemDraws($.model, $.model.menu) ? closed.run(returnFocus($.model.menu)) : closed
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
        const threadIdPlain = threadIdOfRowKey(renaming.threadId)
        const current = $.model.threads.find(thread => thread.id === threadIdPlain)?.title
        // An empty name is refused in place: the field stays open with what was typed and the row says why, instead of
        // closing on the old title as if the rename had happened (QA 2026-11-28 item 9).
        if (title === null) return $.evolve({})
        if (title === current) return $.evolve({ renaming: null })
        return $.evolve({ renaming: null }).run(RenameThread.make({ threadId: threadIdPlain, title }))
      },
      CancelledRename: $ => $.evolve({ renaming: null }),
      Renamed: ($, { threadId, title }) =>
        $.evolve({
          threads: withTitle($.model.threads, threadId, title),
          hits: $.model.hits.map(hit => (hit.thread.id === threadId ? { ...hit, thread: { ...hit.thread, title } } : hit)),
          renaming: null,
        }),
      GenerateTitle: ($, { threadId }) => {
        if ($.model.generatingTitles.includes(threadId)) return $.evolve({ menu: '', submenu: '' })
        return $.evolve({ menu: '', submenu: '', generatingTitles: [...$.model.generatingTitles, threadId] }).run(GenerateTitle.make({ threadId }))
      },
      TitleGenerationDone: ($, { outcome }) => {
        const toast = titleOutcomeToast(outcome)
        if (toast !== null) toasts.show(toast)
        const generatingTitles = $.model.generatingTitles.filter(id => id !== outcome.threadId)
        if (outcome._tag !== 'Renamed') return $.evolve({ generatingTitles })
        return $.evolve({
          generatingTitles,
          threads: withTitle($.model.threads, outcome.threadId, outcome.title),
          hits: $.model.hits.map(hit => (hit.thread.id === outcome.threadId ? { ...hit, thread: { ...hit.thread, title: outcome.title } } : hit)),
          childPages: Record.map($.model.childPages, page =>
            page.threads.some(thread => thread.id === outcome.threadId) ? { ...page, threads: withTitle(page.threads, outcome.threadId, outcome.title) } : page,
          ),
          activeThreads: $.model.activeThreads.map(thread => (thread.id === outcome.threadId ? { ...thread, title: outcome.title } : thread)),
        })
      },
      TitleGeneratingChanged: ($, { threads }) => $.evolve({ generatingTitles: [...threads] }),
      ForkThread: ($, { threadId }) => $.evolve({ menu: '' }).run(ForkThread.make({ threadId })),
      Forked: ($, { threadId, title }) => $.evolve({ menu: '' }).emit(opened({ threadId, title, newTab: false })),
      SectionAsked: ($, { event }) => $.emit(event),
      ChildrenDrawn: ($, { parent, ids, working }) =>
        $.evolve({
          ...rememberRows($.model),
          held: holdBeforeChange($.model),
          childrenDrawn: { ...$.model.childrenDrawn, [parent]: ids },
          linkedWork: { ...$.model.linkedWork, [parent]: working },
        }),
      JumpedToSection: ($, { section }) => {
        const key = `section:${section}`
        // Every state group starts open: its key in `collapsed` means folded.
        const open = !$.model.collapsed.includes(key)
        const collapsed = open ? $.model.collapsed : $.model.collapsed.filter(each => each !== key)
        // A phone's rows grow up from the bar: a section's first thread is its lowest one, and its heading stays in view.
        const scroll = (
          $.model.bottom
            ? HtmlCommand.ScrollIntoView.make({ ref: sectionRef(section), options: { block: 'end', behavior: 'smooth' } })
            : HtmlCommand.ScrollIntoView.make({ ref: sectionHeaderRef(section), options: { block: 'start', behavior: 'smooth' } })
        ).pipe(Command.asNoop)
        // A section it unfolds stays unfolded next time, as a tap on its heading does.
        return open
          ? $.evolve({ collapsed }).run(scroll)
          : $.evolve({ collapsed }).run(RememberListFolds.make({ folds: { collapsed, expandedParents: $.model.expandedParents } }), scroll)
      },
      ReceivedFolders: ($, { folders, placements }) => $.evolve({ folders, placements, foldersRead: true }),
      FoldersUnread: ($, { error }) => $.evolve({ foldersRead: true, error }),
      FoldersMoved: $ => $.evolve({ foldersVersion: $.model.foldersVersion + 1 }),
      FoldersWritten: ($, { error }) => $.evolve({ foldersVersion: $.model.foldersVersion + 1, ...(error === '' ? {} : { error }) }),
      AskedFolder: ($, { parent, threadId }) =>
        $.evolve({ menu: '', submenu: '', folderMenu: '', folderSubmenu: false, error: '' }).run(
          FolderCommands.create.make({ name: FolderRules.freeName($.model.folders, parent), parent, threadId }),
        ),
      FolderMade: ($, { folder, threadId }) => {
        // The new folder is drawn wherever it is: its grouping is on, the folders it is in are open.
        const above = folder.parent === null ? [] : [folder.parent, ...FolderRules.ancestors($.model.folders, folder.parent)]
        const opened = new Set(above.map(FolderTree.keyOf))
        const placed = threadId === '' ? $.model.placements : withPlacement($.model, threadId, folder.id)
        const { layout, commands } = readGroup($.model) === 'folder' ? { layout: $.model.layout, commands: [] } : groupedBy($.model, 'folder', pinnedMode)
        return $.evolve({
          held: null,
          group: 'folder',
          layout,
          folders: FolderRules.inTreeOrder([...$.model.folders.filter(each => each.id !== folder.id), folder]),
          placements: placed,
          foldersRead: true,
          foldersVersion: $.model.foldersVersion + 1,
          collapsed: $.model.collapsed.filter(key => !opened.has(key)),
          renamingFolder: { folder: folder.id, name: folder.name },
        }).run(...commands)
      },
      MovedThreadTo: ($, { threadId, folder }) => {
        const closed = { dragging: '', draggingFolder: '', menu: '', submenu: '' as const }
        if (!FolderTree.takes($.model, { _tag: 'Thread', thread: threadId }, folder)) return $.evolve(closed)
        return $.evolve({ ...closed, held: null, error: '', placements: withPlacement($.model, threadId, folder) }).run(
          FolderCommands.place.make({ threadId, folder }),
        )
      },
      MovedFolderTo: ($, { folder, parent }) => {
        const closed = { dragging: '', draggingFolder: '', folderMenu: '', folderSubmenu: false }
        if (!FolderTree.takes($.model, { _tag: 'Folder', folder }, parent)) return $.evolve(closed)
        const folders = FolderRules.inTreeOrder($.model.folders.map(each => (each.id === folder ? { ...each, parent } : each)))
        return $.evolve({ ...closed, held: null, error: '', folders }).run(FolderCommands.move.make({ folder, parent }))
      },
      DraggedFolder: ($, { folder }) => $.evolve({ draggingFolder: folder }),
      StartedInFolder: ($, { folder }) =>
        $.evolve({ held: null, query: '', searchOpen: false, opened: '', menu: '', renaming: null, folderMenu: '' }).emit(
          IslandEvents.RunCommand({ command: 'thread.new', input: { folder } }),
        ),
      ToggledFolderMenu: ($, { folder }) =>
        $.evolve({ folderMenu: $.model.folderMenu === folder ? '' : folder, folderSubmenu: false, menu: '', submenu: '', renamingFolder: null }),
      ClosedFolderMenu: $ => $.evolve({ folderMenu: '', folderSubmenu: false }),
      ToggledFolderSubmenu: ($, { open }) => $.evolve({ folderSubmenu: open }),
      BeganFolderRename: ($, { folder }) =>
        $.evolve({ folderMenu: '', folderSubmenu: false, renamingFolder: { folder, name: $.model.folders.find(each => each.id === folder)?.name ?? '' } }),
      TypedFolderName: ($, { value }) => ($.model.renamingFolder === null ? $ : $.evolve({ renamingFolder: { ...$.model.renamingFolder, name: value } })),
      CommittedFolderName: $ => {
        const renaming = $.model.renamingFolder
        if (renaming === null) return $
        const name = renaming.name.trim()
        // An empty name is refused in place, as a thread's title is: the header says why and the field stays open.
        if (name === '') return $
        const closed = $.evolve({
          held: null,
          renamingFolder: null,
          error: '',
          folders: FolderRules.inTreeOrder($.model.folders.map(each => (each.id === renaming.folder ? { ...each, name } : each))),
        }).run(focusFolder(renaming.folder))
        const before = $.model.folders.find(each => each.id === renaming.folder)?.name
        return name === before ? closed : closed.run(FolderCommands.rename.make({ folder: renaming.folder, name }))
      },
      CancelledFolderName: $ => ($.model.renamingFolder === null ? $ : $.evolve({ renamingFolder: null }).run(focusFolder($.model.renamingFolder.folder))),
      RemovedFolder: ($, { folder }) => {
        const parent = $.model.folders.find(each => each.id === folder)?.parent ?? null
        return $.evolve({ folderMenu: '', folderSubmenu: false, error: '' }).run(
          FolderCommands.remove.make({ folder, into: $.model.folders.find(each => each.id === parent)?.path ?? '' }),
        )
      },
      ToggledProject: ($, { project }) => {
        const collapsed = $.model.collapsed.includes(project) ? $.model.collapsed.filter(key => key !== project) : [...$.model.collapsed, project]
        return $.evolve({ held: null, collapsed, selected: selectionLeft({ ...$.model, held: null, collapsed }) }).run(
          RememberListFolds.make({ folds: { collapsed, expandedParents: $.model.expandedParents, foldedParents: $.model.foldedParents } }),
        )
      },
    },
    view: (h, read) => {
      const model = { ...withGuesses(read), facts: settledFacts({ ...read, facts: countedFacts(read) }) }
      const places = read.held === null ? model : { ...model, ...read.held }
      const placedBelow = read.held === null ? undefined : belowOf(places)
      const liveRows = read.held === null ? undefined : new Map(knownThreads(model).map(row => [row.id, row]))
      const quietHead = model.quietHead && !model.compact && phoneScreen()
      const largeIcon = model.largeIcon && !model.dense
      // The pinned tab waits for its `project` island param before it reads any list: never an empty "All threads" first.
      if (pinnedMode && model.pinned === '' && model.error === '')
        return h.div
          .attr('id', domId('thread-list-island'))
          .attr('data-threads-panel', '')
          .class(classes(styles.host, phoneTargets))
          .children(PanelParts.loading(h, { label: 'Reading this project’s threads', rows: 3, marker: 'data-threads-loading' }))
      /** The order the rows are drawn in: the one the address names, else `threads.listSort`. */
      const resolvedSort = sortOrder(model.sort, model.listSort)
      /** How the creator order and groups name each row's creator (multiplayer M77). */
      const naming = creatorNamingOf(model)
      /**
       * Whether the paired server a row lives on is unreachable now: its last dial failed, or its link dropped and is
       * redialing. A row of this server, or of a server nothing has asked yet, is never offline.
       */
      const hostDown = (host: string) => host !== '' && (model.hosts[host]?.status === 'offline' || model.hosts[host]?.status === 'connecting')
      const offline = (threadId: string) => hostDown(ThreadRow.hostOf(threadId))

      /** What the run on `threadId` is doing right now, if one is: the chip beside the title and the row's place. */
      const runState = (threadId: string): ThreadRunState | undefined => model.activity.find(entry => entry.threadId === threadId)?.state

      /** The row's state: the live chip's while a turn moves, else the facts the list read for it. */
      const stateOf = (threadId: string): Facts['state'] => stateOfModel(model, threadId)

      const belowRows = belowOf(model)
      /** How many subagents work below a row, at any depth: a row with some is at work itself. */
      const workingUnder = (threadId: string): number => belowRows.working.get(threadId) ?? 0

      /**
       * The background CLI jobs the row's latest run waits on, when no live turn chip overrides it: `threads.facts` derives
       * the wait and its count from the run, so the sidebar and the thread header show the same state.
       */
      const backgroundJobsOf = (threadId: string): number => {
        if (runState(threadId) !== undefined) return 0
        const facts = model.facts[threadId]
        return facts?.state === 'waiting' ? facts.backgroundJobs : 0
      }

      /** What a waiting row is parked on that asks nothing of the person: a free slot, its background jobs or an armed wake; `''` else. */
      const parkedWords = (threadId: string): string => {
        const facts = model.facts[threadId]
        if (facts !== undefined && standsInLine(facts) && stateOf(threadId) === 'waiting') return facts.activity === '' ? 'Waiting to start' : facts.activity
        const jobs = backgroundJobsOf(threadId)
        if (jobs > 0) return ThreadRow.backgroundWords({ backgroundJobs: jobs, waitReason: model.facts[threadId]?.waitReason ?? '' })
        const wake = runState(threadId) === undefined && stateOf(threadId) === 'waiting' ? (model.facts[threadId]?.wake ?? null) : null
        return wake === null ? '' : ThreadRow.wakeWords(wake, model.now)
      }

      /**
       * What a reader of the row asks about time: when one sleeping until a timer goes on, the place of one in line on a
       * compact row (its only line: this column is never cut, the title gives way), how long a turn has run or a wait has
       * gone on since the turn before it, and any other row's last activity.
       */
      const ageWords = (thread: Thread): string => {
        const facts = model.facts[thread.id]
        const parked = parkedWords(thread.id)
        const place = facts?.inLine === true && model.dense && chainOf(thread) === '' ? SlotWords.shortened(parked) : ''
        if (place !== '' && place !== parked) return place
        const sleeps = parked !== '' && backgroundJobsOf(thread.id) === 0 && facts?.inLine !== true
        const at = sleeps ? (facts?.wake?.at ?? null) : null
        if (at !== null && at > model.now) return TextKit.until({ now: model.now, at })
        const state = stateOf(thread.id)
        const since = state === facts?.state ? (state === 'working' ? facts.startedAt : state === 'waiting' ? facts.endedAt : null) : null
        return TextKit.age({ now: model.now, at: since ?? thread.updatedAt, style: 'row' })
      }

      /** A turn only a person can go on with, in its own project: the row says so at every density, for nothing in this list can. */
      const isHeld = (threadId: string) => stateOf(threadId) === 'waiting' && parkedWords(threadId) === '' && model.facts[threadId]?.waitingOn === 'held'

      /**
       * The title's weight: bold while the row asks for the person (a run waits on them, the last turn failed), plain while a
       * turn works or someone posted unread, quiet once the work finished.
       */
      const titleTone = (threadId: string) => {
        const state = stateOf(threadId)
        const facts = model.facts[threadId]
        if (state === 'waiting' && (parkedWords(threadId) === '' || facts?.wake?.dead !== undefined)) return styles.titleAttention
        if (state === 'failed' && facts?.done !== true) return styles.titleAttention
        if (state === 'working' || state === 'waiting' || workingUnder(threadId) > 0 || waitsThroughSubagents(threadId)) return false
        if (facts?.unread === true) return false
        return state === 'idle' && (facts?.done === true || facts?.settled === true) ? styles.titlePutAway : styles.titleDone
      }

      /** A thread whose own turn ended while its subagents only wait: it goes on by itself, as they do. */
      const waitsThroughSubagents = (threadId: string) =>
        stateOf(threadId) === 'idle' && model.facts[threadId]?.done !== true && workingUnder(threadId) === 0 && belowRows.waits.get(threadId) === 'waiting'

      /** The glyph before the title: the live run's chip while a turn moves, else the state the facts or the marks say. */
      const glyphOf = (thread: Thread, decorative = false) => {
        const words = waitsThroughSubagents(thread.id) ? 'Its subagents are waiting' : parkedWords(thread.id)
        const hidden = decorative ? 'true' : undefined
        // A turn in line is live before it starts, and its chip would say it waits for the person.
        if (runState(thread.id) !== undefined && words === '') return stateChip(thread.id)
        if (words !== '') {
          return [
            h.span
              .attr('data-part', 'row-glyph')
              .attr('data-state', 'background')
              .attr('aria-hidden', hidden)
              .class(styles.glyph)
              .attr('data-mark', '')
              .children(words),
          ]
        }
        const facts = model.facts[thread.id]
        if (facts === undefined && !model.painted) {
          return [
            h.span
              .attr('data-part', 'row-glyph')
              .attr('data-state', 'unchecked')
              .attr('aria-hidden', hidden)
              .class(styles.glyph)
              .attr('data-mark', '')
              .children('Not checked yet'),
          ]
        }
        const own = stateOf(thread.id)
        const state = ThreadSections.throughSubagents({ state: own, done: facts?.done === true, workingBelow: workingUnder(thread.id) }) ? 'subagents' : own
        // Marked done or settled (no write for the settle delay, `threads.settleAfterHours`): both read as Done.
        const done = facts?.done === true || facts?.settled === true
        const [mark, glyphWords] = state === 'idle' && done ? glyphs.done : glyphs[state]
        // A question the run asked reads as one everywhere: the card, the header and the tab say Needs your answer.
        const waitingWords =
          state === 'waiting' && facts?.waitingOn === reviewWait
            ? reviewWaitWords
            : state === 'waiting' && pageApprovalViews.asksQuestion(facts?.waitingOn)
              ? 'Needs your answer'
              : glyphWords
        const said = isHeld(thread.id) ? ThreadRow.heldWords : waitingWords
        return [
          h.span
            .attr('data-part', 'row-glyph')
            .attr('data-state', done && state === 'idle' ? 'done' : state)
            .attr('aria-hidden', hidden)
            .class(styles.glyph)
            .attr('data-mark', mark)
            .children(said),
        ]
      }

      /** What a quiet row's shape says of the thread, or null while its state is unknown. */
      const shapeOf = (thread: Thread): ThreadShape | null => {
        const facts = model.facts[thread.id]
        if (facts === undefined && runState(thread.id) === undefined) return null
        const own = stateOf(thread.id)
        const stopped = ThreadSections.stalled({ state: own, facts })
        if (own === 'failed' || stopped) return facts?.done === true ? 'finished' : 'failed'
        if (own === 'waiting') {
          if (parkedWords(thread.id) === '' && (facts?.waitingOn ?? '') !== 'quota') return 'waiting'
          return workingUnder(thread.id) > 0 ? 'working' : null
        }
        if (own === 'working' || workingUnder(thread.id) > 0) return 'working'
        if (own === 'idle') return 'finished'
        return null
      }

      /** The quiet row's shape glyph before its second line: nothing at all while the state is unknown. */
      const quietGlyphOf = (thread: Thread) => {
        const shape = shapeOf(thread)
        return shape === null ? [] : [shapeGlyph(h, shape)]
      }

      /** The loaded threads made from `threadId` (its subagents, a handoff): drawn under it, not in a section. */
      const placeOf = rowPlacement(places, places.facts)
      const {
        childrenOf,
        stillDrawn,
        rests,
        narrows,
        visibleOf,
        shownOf,
        countOf: childCount,
        finishedOf: finishedCount,
        waitingOf: waitingCount,
        resumeByThemselves,
        onlyFinished,
        drawnByItem,
      } = childRows(places)

      /** The opened rows that read a subagent page (`openedParents`): until it answers, a count past the loaded rows is a guess. */
      const readsChildren = new Set(openedParents(places))
      const subagentRows = activeSubagentRows(places)
      /** A subagent the Active section draws is drawn there alone, never also as a row of its own (owner 2026-12-20). */
      const subagentIds = new Set(subagentRows.map(entry => entry.thread.id))
      const titles = new Map(knownThreads(model).map(each => [each.id, each.title]))
      const ancestorsOf = new Map(subagentRows.map(entry => [entry.thread.id, entry.ancestors]))
      /** A running subagent drawn in its section, away from its parents: the chain it runs under, root first. */
      const chainOf = (thread: Thread) => (ancestorsOf.get(thread.id) ?? []).map(ancestor => titles.get(ancestor) || ancestor.slice(0, 8)).join(' › ')

      /** What the row asks or does, in a few words: a question, the tool a run waits to run, a failure, the running step. */
      const detailOf = (thread: Thread): string => {
        const facts = model.facts[thread.id]
        const state = stateOf(thread.id)
        if (state === 'waiting') {
          const parked = parkedWords(thread.id)
          if (parked !== '') return parked
          const tool = facts?.waitingOn ?? ''
          if (tool === 'quota') return ThreadRow.quotaWords(facts?.resumesAt ?? null, model.now)
          if (tool === 'held') return ThreadRow.heldWords
          if (tool === reviewWait) return reviewWaitWords
          if (pageApprovalViews.asksQuestion(tool)) return 'Asked a question'
          return tool === '' ? 'Waiting for you' : `Wants to run ${tool}`
        }
        if (state === 'failed' && facts?.done !== true) return 'The last turn failed'
        return state === 'working' ? (facts?.activity ?? '') : ''
      }

      /** The state in words for the large-icon row's second line: what it asks or does, else its mark's words. */
      const stateWordsOf = (thread: Thread): string => {
        const detail = detailOf(thread)
        if (detail !== '') return detail
        const own = stateOf(thread.id)
        const facts = model.facts[thread.id]
        const state: keyof typeof glyphs = ThreadSections.throughSubagents({
          state: own,
          done: facts?.done === true,
          workingBelow: workingUnder(thread.id),
        })
          ? 'subagents'
          : own
        const done = facts?.done === true || facts?.settled === true
        return (state === 'idle' && done ? glyphs.done : glyphs[state])[1]
      }

      /** The background-jobs chip beside the title: the background-jobs icon and how many still run, in the warning badge. */
      const backgroundJobBadge = (thread: Thread) => {
        const count = backgroundJobsOf(thread.id)
        if (count === 0) return []
        const words = parkedWords(thread.id)
        return [
          h.span
            .class(Ui.badgeTones.warning)
            .attr('data-part', 'row-background-jobs')
            .attr('aria-label', words)
            .children(h.span.class(iconMasks.terminal).attr('aria-hidden', 'true'), String(count)),
        ]
      }

      /** Regular density's second line (`dense` off): what `detailOf` says, in the attention colour when it asks. */
      /**
       * The project a row names when the View menu's Project icon or Project name asks: never a subagent's, which is its
       * parent's, drawn on the parent's own row; `null` for a thread with no project.
       */
      /**
       * The face of who started a row (`row-creator.ts`), while Display's Who started it is on and `participants.resolve`
       * named them: never a paired server's row (its chip names the machine). An agent's row wears its square face only
       * when the answer carries its `agent` (M35); from an older server it keeps its maker's logo in the trail instead.
       */
      // A phone's row has room for one mark: what every loaded row would repeat (one project, one person) is left out there.
      const phone = phoneScreen()
      const severalProjects = !phone || (ListScope.projects(model.project).length !== 1 && new Set(model.threads.map(thread => thread.project)).size > 1)
      const severalCreators = !phone || new Set(model.threads.map(thread => thread.createdBy.id)).size > 1
      const rowFace = (thread: Thread) => {
        if (!severalCreators) return undefined
        const face = model.listDisplayLoaded && model.creators && ThreadRow.hostOf(thread.id) === '' ? model.creatorFaces[thread.createdBy.id] : undefined
        return thread.createdBy.kind === 'agent' && face?.agent == null ? undefined : face
      }
      /** The face's room on a line under the title, so that line still starts at the title's edge. */
      const faceSpacer = (thread: Thread) => (rowFace(thread) === undefined ? [] : [h.span.class(styles.faceSpacer).attr('aria-hidden', 'true')])
      const rowProject = (thread: Thread) => {
        if (thread.project === null) return null
        const facts = model.facts[thread.id]
        const parent = facts?.parent ?? null
        return parent === null || (aboutProjects(model) && facts?.parentElsewhere === true) ? thread.project : null
      }
      const rowProjectNames = projectNames(model.projects)
      const rowProjectLabel = (project: string) => rowProjectNames.get(project)?.name ?? ThreadRow.projectLabel(project)
      /**
       * The project's mark between the state glyph and the title (Display's Project icon), as its group header draws it: a
       * row under that header does not repeat it. Its room is kept until the setting is read, so the title does not move.
       */
      const projectIcon = (thread: Thread) => {
        const project = severalProjects && model.projectIcon && model.group !== 'project' ? rowProject(thread) : null
        if (project === null) return []
        if (!model.listDisplayLoaded) return [h.span.class(styles.projectIconRoom).attr('data-part', 'project-icon-room').attr('aria-hidden', 'true')]
        const label = rowProjectLabel(project)
        return [
          h.span
            .class(styles.rowProjectIcon)
            .attr('data-part', 'row-project-icon')
            .children(ProjectMark.draw(h, { name: label, icon: model.icons[project], size: 'small' })),
        ]
      }
      /** The project's mark and name under the title (Display's Project name), at the title's edge as the detail is. */
      const projectLine = (thread: Thread) => {
        const project = model.projectName ? rowProject(thread) : null
        if (project === null) return []
        const label = rowProjectLabel(project)
        return [
          h.span
            .class(styles.detail)
            .attr('data-part', 'row-project')
            .children(
              h.span.class(classes(styles.glyph, styles.glyphSpacer)).attr('aria-hidden', 'true'),
              ...faceSpacer(thread),
              ProjectMark.draw(h, { name: label, icon: model.icons[project], size: 'small' }),
              h.span.class(classes(styles.detailText, truncate)).children(label),
            ),
        ]
      }
      /**
       * What a parent's subagents do, in the status bar's words and by its counts (`counts.subagents`): how many work,
       * folded or opened alike, stand in line for a slot and wait on their own. With none at work an opened parent's own
       * lines already say it. Until the counts name the parent its loaded subagents say it.
       */
      const subagentWords = (thread: Thread): string => {
        const working = workingUnder(thread.id)
        if (isExpanded(thread.id)) {
          const occupied = places.branches[thread.id]?.summary || (placedBelow?.working.get(thread.id) ?? 0) > 0
          if (placedBelow !== undefined && !occupied) return ''
          if (working === 0) return occupied ? '0 running' : ''
        }
        const held = model.counts?.subagents.find(entry => entry.thread === thread.id) ?? waitingCount(thread.id)
        if (placedBelow !== undefined && !isExpanded(thread.id)) {
          const prior = places.counts?.subagents.find(entry => entry.thread === thread.id) ?? waitingCount(thread.id)
          if ((placedBelow.working.get(thread.id) ?? 0) + prior.inLine + prior.waiting === 0) return ''
          if (working + held.inLine + held.waiting === 0) return '0 running'
        }
        return workWords({ working, inLine: held.inLine, waiting: held.waiting })
      }
      /**
       * The second line. A compact row has none (owner 2026-12-26: a list of subagents took two lines each); a parent's
       * count of what its subagents do is the one exception, and only on a top row; the project's name has its own switch.
       */
      const detailLine = (thread: Thread) => {
        const chain = model.dense ? '' : chainOf(thread)
        const parked = parkedWords(thread.id)
        // Beside its parents' names there is no room for the whole sentence: a turn in line says "5 ahead" there.
        const beside = chain === '' ? '' : SlotWords.shortened(parked)
        const own = model.dense ? '' : beside === '' ? detailOf(thread) : beside
        const counted = model.dense && isSubagent(thread) ? '' : subagentWords(thread)
        const text = [own, counted].filter(words => words !== '').join(' · ')
        if (text === '' && chain === '') return []
        const asks = own !== '' && parked === '' && (stateOf(thread.id) === 'waiting' || stateOf(thread.id) === 'failed')
        // A hidden glyph holds the first column, so the text starts at the title's edge at every width and density.
        return [
          h.span.class(styles.detail).children(
            ...(quietHead ? quietGlyphOf(thread) : [h.span.class(classes(styles.glyph, styles.glyphSpacer)).attr('aria-hidden', 'true')]),
            ...faceSpacer(thread),
            ...(chain === ''
              ? []
              : [
                  h.span
                    .class(classes(styles.detailText, styles.detailParents, truncate))
                    .attr('data-part', 'row-parents')
                    .children(chain),
                ]),
            ...(text === ''
              ? []
              : [
                  h.span
                    .class(classes(styles.detailText, chain === '' ? false : styles.detailBeside, asks ? styles.detailAsks : false, truncate))
                    .attr('data-part', 'row-detail')
                    .children(text),
                ]),
          ),
        ]
      }

      const isSubagent = (thread: Thread) => (model.facts[thread.id]?.parent ?? null) !== null || ancestorsOf.has(thread.id)
      /**
       * What a compact row says beside its title, on its one line: what only a person can go on with, else what a subagent
       * drawn away from its parent waits for and whom it works for, and what works below a subagent.
       */
      const rowNote = (thread: Thread) => {
        if (!model.dense) return []
        const held = isHeld(thread.id)
        const chain = chainOf(thread)
        const words = held
          ? [ThreadRow.heldWords]
          : [chain === '' ? '' : SlotWords.shortened(parkedWords(thread.id)), isSubagent(thread) ? subagentWords(thread) : '', chain].filter(
              part => part !== '',
            )
        if (words.length === 0) return []
        const parentOnly = !held && chain !== '' && words.length === 1
        return [
          h.span
            .class(classes(parentOnly ? styles.parentNote : styles.rowNote, held ? styles.detailAsks : styles.rowNoteQuiet, truncate))
            .attr('data-parent-name', parentOnly ? '' : undefined)
            .attr('data-part', 'row-note')
            .children(words.join(' · ')),
        ]
      }

      /** The maker's logo of the model the last turn ran and its name, each as the View menu asks; neither draws nothing. */
      const modelMark = (thread: Thread) => {
        if (!model.modelLogos && !model.modelNames) return []
        const model_ = model.facts[thread.id]?.model ?? ''
        // A mirrored CLI session has no turn of ours: its maker is the agent that made it (`agent:claude-code`), as is a
        // thread an outside agent opened over MCP (`mcp:claude-code`).
        // An agent whose square face is on the row is named by it (M35): its logo here would say it twice.
        const agent =
          (thread.createdBy.kind === 'agent' && rowFace(thread) === undefined) || thread.createdBy.kind === 'mcp'
            ? thread.createdBy.id.replace(/^(agent|mcp):/u, '')
            : ''
        // The name comes first and the logo last, so every logo sits at the column's edge beside the age. A row with
        // nothing to show keeps one logo's width, not the title's room.
        const slot = model.modelNames ? styles.modelNamed : styles.modelSlot
        if (model_ === '' && agent === '') return [h.span.class(styles.modelSlot).attr('aria-hidden', 'true')]
        if (model_ === '')
          return [
            h.span
              .class(slot)
              .attr('data-part', 'row-model')
              .attr('data-tip', agent)
              .children(
                ...(model.modelNames ? [h.span.class(classes(styles.modelName, truncate)).children(agentShortName(agent))] : []),
                ...(model.modelLogos ? [providerIcon(h, { agent, provider: '', model: '' })] : []),
              ),
          ]
        return [
          h.span
            .class(slot)
            .attr('data-part', 'row-model')
            .children(
              ...(model.modelNames ? [h.span.class(classes(styles.modelName, truncate)).children(modelShortName(model_))] : []),
              ...(model.modelLogos ? routeIcons(h, { model: model_ }) : []),
            ),
        ]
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
                .class(styles.glyph)
                .attr('data-mark', '')
                .children(state),
            ]
      }

      /**
       * Escape closes the open menu from whichever control has the caret. The framework hands a key to the innermost
       * element that handles it, so the row's own control, its items and the row itself each answer Escape themselves;
       * a handler on the row alone would only see a key pressed on the row's own background.
       */
      /** Where a right click opened the row menu, while it is open for that row; `null` when it hangs off the row's `⋯`. */
      const menuPoint = model.menuPoint !== null && model.menuPoint.threadId === model.menu ? model.menuPoint : null
      const rowMenuPoint = (rowKey: string) => (menuPoint !== null && menuPoint.threadId === rowKey ? `${menuPoint.x},${menuPoint.y}` : undefined)
      const closesOnEscape = (rowKey: string, key: string) =>
        key === 'Escape' && model.menu === rowKey ? ThreadListMessage.ClosedRowMenu({ focusBack: true }) : undefined

      /**
       * What plugins put beside a row's title (`thread.row.badges`, the inbox's unread count): each item gets the row's
       * thread, whether a panel shows it and whether the person picked it here, so it can stay quiet on a thread being read.
       */
      const rowBadges = (threadId: string, rowKey: string) =>
        slotItems(h, {
          slot: 'thread.row.badges',
          params: {
            threadId,
            inPanel: String(model.openThreadIds.includes(threadId)),
            selected: String(model.opened === rowKey),
          },
          key: `badges:${rowKey}`,
          inline: true,
          skip: model.presence ? [] : [presenceOnRows],
        })

      /**
       * What plugins draw under a top-level row (`thread.row.children`, delegation's running subagents, as dshfiles lists
       * them under an active thread): each item gets the row's thread and whether it is active, a turn of it working or a
       * subagent of it known. The params key the island: a count in them mounted it again at each new subagent, and the
       * fresh mount drew nothing until its first read, so the lines flickered. In a list about projects it also gets the
       * row key it sits under, so its lines' ids match the row they nest under.
       */
      const rowChildren = (threadId: string, rowKey: string) => {
        const state = stateOf(threadId)
        return slotItems(h, {
          slot: 'thread.row.children',
          // Its subagents count too: a thread whose subagents work while its own turn is idle still lists them.
          params: {
            threadId,
            active: String(state === 'working' || state === 'waiting' || childCount(threadId) > 0),
            ...(aboutProjects(model) ? { rowKey } : {}),
          },
          key: `children:${rowKey}`,
          // A child row opens its subagent's tab (owner 2026-12-13: a press did nothing, the event was dropped here).
          onEmit: event => {
            if (event._tag === 'RowsDrawn') return ThreadListMessage.ChildrenDrawn({ parent: threadId, ids: event.ids, working: event.working ?? {} })
            if (event._tag === 'RowHovered')
              return Option.getOrUndefined(
                Option.map(Schema.decodeUnknownOption(HoveredRow)(event.row), row =>
                  ThreadListMessage.HoveredChild({ phase: event.phase, row, at: event.at ?? null }),
                ),
              )
            if (event._tag === 'RowMenuAsked')
              return knownThreads(model).some(each => each.id === threadIdOfRowKey(event.id))
                ? ThreadListMessage.ToggledRowMenu({ threadId: event.id, at: { x: event.x, y: event.y } })
                : undefined
            return event._tag === 'RunCommand' || event._tag === 'OpenPanel' ? ThreadListMessage.SectionAsked({ event }) : undefined
          },
        })
      }

      /** What the list shows, in the View button's words: the Show states, the picked projects, and the grouping. */
      const presetWords = {
        'needs-you': 'Needs you',
        working: 'Running',
        waiting: 'Waiting',
        unread: 'Unread',
        idle: 'Idle',
        done: 'Done',
        settled: 'Settled',
        archived: 'Archived',
      } satisfies Record<ThreadFilter, string>
      const shownStates = ListScope.states(model.filter)
      const pickedProjects = ListScope.projects(model.project)
      const sortWords = {
        recent: 'Activity',
        oldest: 'Activity',
        title: 'Title',
        'title-desc': 'Title',
        creator: 'Started by',
        'needs-you': 'Needs you first',
      } satisfies Record<ThreadSort, string>
      // The direction Display's arrow beside Sort flips (visual council 2: Linear's ordering has one), named for its tip.
      const sortDirections = {
        recent: { flipped: 'oldest', ascending: false, words: 'Newest first' },
        oldest: { flipped: 'recent', ascending: true, words: 'Oldest first' },
        title: { flipped: 'title-desc', ascending: true, words: 'A to Z' },
        'title-desc': { flipped: 'title', ascending: false, words: 'Z to A' },
        // Me first, then the others by name: the one way it reads, so the arrow leaves it as it is.
        creator: { flipped: 'creator', ascending: true, words: 'Me first' },
        // Rows waiting on the person first, then the rest newest first: no other way round.
        'needs-you': { flipped: 'needs-you', ascending: true, words: 'Needs you first' },
      } as const satisfies Record<ThreadSort, { readonly flipped: ThreadSort; readonly ascending: boolean; readonly words: string }>
      const sortField = ({ recent: 'recent', oldest: 'recent', title: 'title', 'title-desc': 'title', creator: 'creator', 'needs-you': 'needs-you' } as const)[
        resolvedSort
      ]
      const sortDirection = sortDirections[resolvedSort]
      // Who started it has one order (Me first, then people, then agents), so its row draws no arrow to reverse.
      const flippable = sortDirection.flipped !== resolvedSort
      const runningWords = { subagents: 'Every subagent', parents: 'Parents only' } satisfies Record<RunningShows, string>
      const groupWords = { state: 'State', folder: 'Folder', project: 'Project', host: 'Machine', creator: 'Started by', none: 'None' } satisfies Record<
        ThreadGroup,
        string
      >
      const layoutWords = { list: 'List', board: 'Board' } satisfies Record<ThreadLayout, string>
      const layouts: ReadonlyArray<{ readonly value: ThreadLayout; readonly label: string }> = [
        { value: 'list', label: 'List' },
        { value: 'board', label: 'Board · by state' },
      ]
      const projectWords = (project: string) => (project === '' ? 'All' : project === noProject ? 'No project' : ThreadRow.projectLabel(project))
      /** One name, or the first and how many more: the button stays one short line. */
      const fewWords = (names: ReadonlyArray<string>, none: string) =>
        names.length === 0 ? none : names.length === 1 ? (names[0] ?? none) : `${names[0] ?? none} +${names.length - 1}`
      const statesLabel = fewWords(
        shownStates.map(state => presetWords[state]),
        'All',
      )
      const projectsLabel = fewWords(pickedProjects.map(projectWords), 'All')
      const pickedCreators = ListScope.creators(model.by)
      const creatorsLabel = fewWords(
        pickedCreators.map(key => creatorWord(key, model.creatorFaces)),
        'Anyone',
      )
      const scopeLabel = [
        ...(shownStates.length > 0 || (pickedProjects.length === 0 && pickedCreators.length === 0) ? [statesLabel] : []),
        ...(pickedProjects.length === 0 ? [] : [projectsLabel]),
        ...(pickedCreators.length === 0 ? [] : [creatorsLabel]),
      ].join(', ')
      // A saved view drawn now names the button, as Linear's and GitHub's saved views do; otherwise the scope does, never
      // the grouping: that is Display's (visual council 1, 2026-12-18).
      const viewLabel = model.views.find(view => ListViews.same(view, model))?.name ?? (scopeLabel === 'All' ? 'All threads' : scopeLabel)
      /**
       * The quiet head's title: the same name, so a narrowed list says so, and the list's own name while it holds
       * everything. On a project's tab the page's header names the project already, so the title says which threads.
       */
      const placeTitle = viewLabel === 'All threads' ? 'Threads' : viewLabel
      const tabTitle = shownStates.length === 0 ? 'All threads' : statesLabel
      const quietTitle = pinnedMode ? tabTitle : placeTitle
      // `threads.counts` scopes to one project at most: with several picked, or a layout limited to its own, its counts are
      // not this list's, so none are drawn. It counts the creators Started by picked (the watch asks for them), so those keep theirs.
      const counts = pickedProjects.length > 1 || (pickedProjects.length === 0 && model.layoutProjects !== null) ? null : model.counts
      const activeCount = (() => {
        if (counts === null) return null
        const { 'needs-you': needsYou, pinned, active, failed, idle } = counts.sections
        return needsYou + pinned + active + failed + idle
      })()
      const selectable = !ListScope.onlyArchived(model.filter) && model.threads.length > 0

      /**
       * The View menu (Linear's display options, DSH's filters popover): Show with each preset's count and Reset, then
       * Project, Sort and Group as submenus, the Display switches, and Select threads. A preset or a project closes it; an
       * order, a grouping or a switch keeps it open, so the list behind it changes while it is read.
       */
      const viewMenu = () => {
        // Every state a row can be in, each a tick of its own (owner 2026-12-18): Done is a mark, Settled a quiet thread
        // nobody marked, so Done + Settled + Archived reads every finished thread. A count only where the server keeps one.
        const presets: ReadonlyArray<{ readonly value: ThreadFilter; readonly label: string; readonly count: number | null }> = [
          { value: 'needs-you', label: 'Needs you', count: counts === null ? null : counts.needsYou },
          {
            value: 'working',
            label: 'Running',
            count: counts === null ? null : counts.elsewhere.reduce((sum, server) => sum + server.working, counts.working),
          },
          { value: 'waiting', label: 'Waiting', count: null },
          { value: 'unread', label: 'Unread', count: counts?.unread ?? null },
          { value: 'idle', label: 'Idle', count: null },
          { value: 'done', label: 'Done', count: null },
          { value: 'settled', label: 'Settled', count: null },
          { value: 'archived', label: 'Archived', count: counts?.archived ?? null },
        ]
        const offersCreators = Object.keys(model.creatorsSeen).length > 1 || pickedCreators.length > 0
        // What the rows are ordered by; the arrow beside it says which way. Who started it only where Started by is
        // offered, or while the address orders or groups by it, so a solo list's Display stays as it was (M77).
        const sorts = [
          { value: 'recent', label: 'Last activity' },
          { value: 'needs-you', label: 'Needs you first' },
          { value: 'title', label: 'Title' },
          ...(offersCreators || resolvedSort === 'creator' ? [{ value: 'creator', label: 'Who started it' }] : []),
        ] as const
        const groups = (['state', 'folder', 'project', 'host', 'creator', 'none'] as const)
          .filter(value => value !== 'creator' || offersCreators || model.group === 'creator')
          .filter(value => value !== 'folder' || offersFolders() || model.group === 'folder')
          .map(value => ({ value, label: groupWords[value] }))
        // Started by (multiplayer M77): Me, then each other creator the rows read so far named, people before agents and
        // clients. Only on a list more than one creator started, or once one is picked, so a solo list never shows it.
        const me = Option.map(viewer.participant, id => ListScope.creatorKey({ id, installation: null }))
        const others = [...new Set([...Object.keys(model.creatorsSeen), ...pickedCreators])]
          // A pick that names our own did is ours too (an address written before the page knew it): Me covers it.
          .filter(key => key !== ListScope.me && !Option.contains(me, ListScope.creatorKey(ListScope.creatorRef(key, viewer.installation))))
          .map(key => ({
            key,
            label: creatorWord(key, model.creatorFaces),
            person: (model.creatorsSeen[key] ?? 'human') === 'human' && !/^(mcp|agent):/u.test(ListScope.creatorRef(key).id),
          }))
          .sort((left, right) => Number(right.person) - Number(left.person) || left.label.localeCompare(right.label) || left.key.localeCompare(right.key))
        const creatorChoices = [
          { value: 'by:@all', label: 'Anyone' },
          ...(Option.isSome(me) || pickedCreators.includes(ListScope.me) ? [{ value: `by:${ListScope.me}`, label: 'Me' }] : []),
          ...others.map(each => ({ value: `by:${each.key}`, label: each.label })),
        ]
        // Two projects may read just `project`: each namesake grows the folder that tells it apart, drawn muted after the name.
        // Under a bubble list, the View menu offers its projects only (VP12), besides All and No project.
        const choices = model.layoutProjects ?? model.projects
        const names = projectNames(choices)
        const projects = [
          { value: allProjects, label: 'All projects', path: '', suffix: '' },
          ...choices.map(path => ({
            value: path,
            label: names.get(path)?.name ?? ThreadRow.projectLabel(path),
            path,
            suffix: names.get(path)?.suffix ?? '',
          })),
          { value: noProject, label: 'No project', path: '', suffix: '' },
        ]
        // The switches under a heading each, as Linear's Display does (visual council 1): what a row shows, which model, and
        // subagents. Only running is drawn while Expand is on, the only time it changes anything.
        const displays = [
          {
            heading: 'Rows',
            switches: [
              { value: 'dense', label: 'Compact rows', on: model.dense },
              { value: 'largeIcon', label: 'Large project icon', on: model.largeIcon },
              { value: 'projectIcon', label: 'Project icon', on: model.projectIcon },
              { value: 'projectName', label: 'Project name', on: model.projectName },
              { value: 'quietHead', label: 'Quiet head', on: model.quietHead },
            ],
          },
          // Only a phone draws the row, so only a phone offers to hide it.
          ...(phoneScreen() ? [{ heading: 'Phone', switches: [{ value: 'filterRow', label: 'Filter row', on: model.filterRow }] }] : []),
          // The faces a shared installation draws, which some people would rather not see (owner 2026-12-20). A switch
          // whose item no plugin draws here (presence off) is left out.
          {
            heading: 'People',
            switches: [
              { value: 'creators', label: 'Who started it', on: model.creators },
              ...(pageSlots.ordered('thread.row.badges', {}).some(item => item.id === presenceOnRows)
                ? [{ value: 'presence', label: 'Who is here', on: model.presence }]
                : []),
              ...(pageSlots.ordered('sidebar.sections', {}).some(item => item.id === hereNowSection)
                ? [{ value: 'hereNow', label: 'Here now', on: model.hereNow }]
                : []),
            ],
          },
          {
            heading: 'Models',
            switches: [
              { value: 'modelLogos', label: 'Model logos', on: model.modelLogos },
              { value: 'modelNames', label: 'Model names', on: model.modelNames },
            ],
          },
          {
            heading: 'Subagents',
            switches: [
              { value: 'expandSubagents', label: 'Expand subagents', on: model.expandSubagents },
              ...(model.expandSubagents ? [{ value: 'runningSubagentsOnly', label: 'Only running ones', on: model.runningSubagentsOnly }] : []),
            ],
          },
        ] as const
        // Saved views follow the presets and projects, which never move (round 2 council): the scope drawn now is saved,
        // or renamed and removed when it is one of them. Nothing to offer on the default scope with no view saved.
        const currentView = model.views.findIndex(view => ListViews.same(view, model))
        // On the default scope Save stays, greyed with why, so the section says what it is for (visual council 2).
        // While a view's name is typed, its row is the field and the actions wait: nothing to pick until it is kept or left.
        const editingView = model.viewName
        const viewActions = pinnedMode
          ? []
          : ((): ReadonlyArray<{ readonly value: string; readonly label: string; readonly disabled?: boolean; readonly tip?: string }> => {
              // Rename and Remove sit in each view's own `⋯` (visual council 2026-12-18): no actions left over for the drawn one.
              if (editingView !== null || currentView !== -1) return []
              // Changed from the view picked last: saved over it, or kept as it was beside a new one (Linear's views).
              const base = model.views.find(view => view.name === model.viewBase)
              if (base !== undefined && !ListViews.isDefault(model))
                return [
                  { value: 'saved:update', label: `Save to “${base.name}”` },
                  ...(ListViews.full(model.views) ? [] : [{ value: 'saved:save', label: 'Save as new view' }]),
                ]
              if (ListViews.full(model.views)) return []
              return [
                ListViews.isDefault(model)
                  ? { value: 'saved:save', label: 'Save current view', disabled: true, tip: 'Pick a state, a project or an order first' }
                  : { value: 'saved:save', label: 'Save current view' },
              ]
            })()
        // The states asked for daily stay in the menu; the finished and quiet ones sit one level down, named on the row
        // when one is ticked so the menu never hides what is shown.
        const daily = presets.filter(preset => ['needs-you', 'working', 'waiting', 'unread'].includes(preset.value))
        const more = presets.filter(preset => !daily.includes(preset))
        const moreTicked = more.filter(preset => shownStates.includes(preset.value))
        // The projects last picked here, one click to see only that one; Project › keeps every project and the ticks.
        const recent = model.scoped !== null ? [] : model.recentProjects.filter(path => choices.includes(path))
        const filtered = shownStates.length > 0 || pickedProjects.length > 0 || pickedCreators.length > 0
        // Upstream's Mark all read (owner 2026-12-19), at the View menu's foot now that Filters is the View menu.
        const readable = (counts?.unread ?? 0) > 0 || Object.values(model.facts).some(fact => fact.unread)
        const archivedCount = counts === null ? null : counts.archived
        const quietItems = quietHead
          ? [
              { value: 'list:search', label: 'Search threads' },
              ...(model.startsThreads && model.scoped === null && !pinnedMode ? [{ value: 'list:add-project', label: 'Add project' }] : []),
              ...(selectable ? [{ value: 'list:select', label: 'Select threads' }] : []),
              { value: 'list:archived', label: 'Archived' },
            ]
          : []
        const listed = [
          ...quietItems,
          { value: 'filter:all', label: 'All threads' },
          ...daily.map(preset => ({ value: `filter:${preset.value}`, label: preset.label })),
          { value: 'view:states', label: 'More states' },
          ...recent.map(path => ({ value: `recent:${path}`, label: names.get(path)?.name ?? ThreadRow.projectLabel(path) })),
          ...(model.scoped !== null ? [] : [{ value: 'view:project', label: 'Project' }]),
          ...(offersCreators ? [{ value: 'view:by', label: 'Started by' }] : []),
          ...model.views.flatMap((view, index) =>
            editingView !== null && ListViews.same(view, editingView.view)
              ? []
              : [
                  { value: `saved:${index}`, label: view.name },
                  { value: `viewmore:${index}`, label: `Actions for ${view.name}` },
                ],
          ),
          ...viewActions.map(action => ({ value: action.value, label: action.label, disabled: action.disabled })),
          ...(readable ? [{ value: 'read-all', label: 'Mark all read' }] : []),
        ]
        // While a name is typed the other rows rest: the pointer crossing one would take the field's focus, and the
        // next letters would pick by type-to-pick.
        const items = editingView === null ? listed : listed.map(item => ({ ...item, disabled: true }))
        const displayItems = [
          { value: 'view:layout', label: 'Layout' },
          { value: 'view:sort', label: 'Sort' },
          ...(flippable ? [{ value: 'sort:flip', label: 'Reverse order' }] : []),
          { value: 'view:group', label: 'Group' },
          ...displays.flatMap(section => section.switches).map(display => ({ value: `display:${display.value}`, label: display.label })),
          { value: 'view:running', label: 'Running shows' },
        ]
        const picked = (value: string): ThreadListMessage | undefined => {
          const at = value.indexOf(':')
          const [kind, option] = at === -1 ? [value, ''] : [value.slice(0, at), value.slice(at + 1)]
          if (kind === 'saved' && option === 'save') return ThreadListMessage.SavedCurrentView()
          if (kind === 'saved' && option === 'update') return ThreadListMessage.UpdatedView()
          if (kind === 'viewrename') return ThreadListMessage.BeganViewRename({ index: Number(option) })
          if (kind === 'viewremove') return ThreadListMessage.RemovedView({ index: Number(option) })
          if (kind === 'saved') return ThreadListMessage.PickedView({ index: Number(option) })
          if (kind === 'recent') return ThreadListMessage.ChoseProject({ project: option })
          if (kind === 'filter' && option === 'all') return ThreadListMessage.ChoseFilter({ filter: '' })
          if (kind === 'filter' && Schema.is(ThreadFilter)(option)) return ThreadListMessage.ToggledShow({ state: option })
          if (kind === 'sort' && option === 'flip') return flippable ? ThreadListMessage.ChoseSort({ sort: sortDirection.flipped }) : undefined
          // The order picked again keeps its direction; another starts from its natural one (newest, A to Z).
          // Once the configured order is known, the order already drawn is no pick; before it arrives any pick is kept.
          if (kind === 'sort' && Schema.is(ThreadSort)(option))
            return option === resolvedSort && model.listSortLoaded ? undefined : ThreadListMessage.ChoseSort({ sort: option })
          if (kind === 'group' && Schema.is(ThreadGroup)(option)) return ThreadListMessage.ChoseGroup({ group: option })
          if (kind === 'layout' && Schema.is(ThreadLayout)(option))
            return option === model.layout ? undefined : ThreadListMessage.ChoseLayout({ layout: option })
          if (kind === 'by') return option === '@all' ? ThreadListMessage.ChoseAnyCreator() : ThreadListMessage.PickedCreator({ key: option })
          if (kind === 'project')
            return option === allProjects ? ThreadListMessage.ChoseProject({ project: '' }) : ThreadListMessage.PickedProject({ project: option })
          if (kind === 'running' && Schema.is(RunningShows)(option)) return ThreadListMessage.ChoseRunningShows({ shows: option })
          if (kind === 'display' && Schema.is(DisplayOption)(option)) return ThreadListMessage.ToggledDisplay({ option })
          if (kind === 'list' && (option === 'search' || option === 'add-project' || option === 'select' || option === 'archived'))
            return ThreadListMessage.ChoseListAction({ value: option })
          if (value === 'read-all') return ThreadListMessage.ReadAll()
          return undefined
        }
        const events = {
          Picked: ({ value }: { readonly value: string }) => picked(value),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
        }
        const check = (menu: RowMenuParts, value: string, kind: 'radio' | 'checkbox') =>
          h.span
            .class(styles.menuCheck)
            .children(
              (kind === 'radio'
                ? menu.radioItemIndicator({ element: h.span.class(iconMasks.check), value })
                : menu.checkboxItemIndicator({ element: h.span.class(iconMasks.check), value })) ?? [],
            )
        /**
         * One option row, a radio or (`checked` given) a tick of its own; `project` is the path whose mark leads it (the
         * Project submenu's rows), `''` for none.
         */
        const radio = (
          menu: RowMenuParts,
          value: string,
          label: string,
          count: number | null,
          closeOnClick: boolean,
          project = '',
          suffix = '',
          checked?: boolean,
        ) =>
          (checked === undefined
            ? menu.radioItem({ element: h.div, value, closeOnClick })
            : menu.checkboxItem({ element: h.div, value, checked, closeOnClick })
          )
            .class(classes(styles.menuEntry, styles.menuPick))
            .attr('data-list-option', value)
            .attr('data-project-option', value.startsWith('project:') ? value.slice('project:'.length) : undefined)
            .attr('data-tip', project === '' ? undefined : project)
            .children(
              ...(project === '' ? [] : [ProjectMark.draw(h, { name: label, icon: model.icons[project] })]),
              h.span
                .class(classes(styles.menuLabel, truncate))
                .children(label, ...(suffix === '' ? [] : [h.span.class(styles.menuSuffix).children(` · ${suffix}`)])),
              ...(count === null ? [] : [h.span.class(classes(styles.menuCount, count === 0 && styles.menuCountZero)).children(String(count))]),
              check(menu, value, checked === undefined ? 'radio' : 'checkbox'),
            )
        const submenu = (
          menu: RowMenuParts,
          name: 'states' | 'project' | 'by' | 'sort' | 'group' | 'layout' | 'running',
          label: string,
          current: string,
          entries: ReadonlyArray<{
            readonly value: string
            readonly label: string
            readonly path?: string
            readonly suffix?: string
            readonly count?: number | null
          }>,
          selected: string,
          closeOnClick: boolean,
          /** The values ticked when the rows are ticks of their own (several projects), not one radio pick. */
          ticked?: ReadonlyArray<string>,
        ) =>
          Menu(h, {
            key: `view-menu-${name}`,
            props: { open: model.viewSubmenu === name, items: entries, parentItem: `view:${name}` },
            onEmit: {
              ...events,
              RequestedOpen: () => ThreadListMessage.OpenedViewSubmenu({ submenu: name }),
              RequestedClose: () => ThreadListMessage.OpenedViewSubmenu({ submenu: '' }),
            },
            view: (sub: RowMenuParts) =>
              h.div.children(
                menu
                  .item({ element: sub.submenuTrigger(h.div), value: `view:${name}` })
                  .class(styles.menuEntry)
                  // No id of our own: the kit focuses the highlighted row by its own id, and the arrow key opens the submenu there.
                  .attr('data-list-option', `view:${name}`)
                  .children(
                    h.span.class(classes(styles.menuLabel, truncate)).children(label),
                    h.span.class(classes(styles.menuValue, truncate)).children(current),
                    h.span.class(classes(iconMasks.chevron, styles.menuChevron)).attr('aria-hidden', 'true'),
                  ),
                sub.positioner(h.div.class(styles.menuPositioner)).children(
                  sub
                    .popup(h.div.class(classes(styles.menuPopup, styles.subPopup, name === 'states' && styles.statesPopup, menuSheet)))
                    .attr('id', domId(`thread-${name}-menu`))
                    .children(
                      ticked === undefined
                        ? sub
                            .radioGroup({ element: h.div, value: selected })
                            .children(
                              ...entries.map(each => radio(sub, each.value, each.label, each.count ?? null, closeOnClick, each.path ?? '', each.suffix ?? '')),
                            )
                        : h.div.children(
                            ...entries.map(each =>
                              radio(
                                sub,
                                each.value,
                                each.label,
                                each.count ?? null,
                                closeOnClick,
                                each.path ?? '',
                                each.suffix ?? '',
                                ticked.includes(each.value),
                              ),
                            ),
                          ),
                    ),
                ),
              ),
          })
        /**
         * A phone's bottom sheet head: a grab bar, the sheet's name and Done (visual council 2: a sheet with no way out but
         * tapping past it read as stuck). Desktop menus float beside the list and have none.
         */
        /**
         * A saved view's row while its name is typed: the field in the row's place, the name selected, Enter keeps it and
         * Escape leaves it (owner, 2026-12-18: a field over the search, away from the views, was clunky). The field
         * handles its own keys, so the menu's type-to-pick never sees them.
         */
        const viewNameField = (menu: RowMenuParts, editing: { readonly view: SavedView; readonly name: string; readonly tried: boolean }) => {
          // A taken name says so as it is typed; an empty one waits for Enter or a press elsewhere (visual council round 2).
          const found = viewNameProblem(model.views, editing.view, editing.name)
          const problem = editing.name.trim() === '' && !editing.tried ? '' : found
          return h.div
            .class(styles.viewNameRow)
            .attr('data-view-name-row', '')
            .children(
              // The menu's own input part: the menu keeps focus there while the pointer crosses its rows, where any other
              // field would lose it to the row under the pointer.
              menu
                .input(h.input)
                .attr('data-view-name', '')
                .class(styles.viewNameInput)
                .attr('enterkeyhint', 'done')
                .attr('aria-label', `Name of the view ${editing.view.name}`)
                .attr('aria-invalid', problem === '' ? undefined : 'true')
                .attr('aria-describedby', problem === '' ? undefined : domId('thread-view-name-error'))
                .attr('placeholder', 'View name')
                // The toolbar button shows the name, so a long one would only be cut there.
                .attr('maxlength', String(viewNameMax))
                .onMount(selectAllMount)
                .on('input', ({ value }) => ThreadListMessage.TypedViewName({ value }))
                // A press elsewhere keeps a name that can be kept and leaves one that cannot, as closing the menu does.
                .on('blur', () => ThreadListMessage.LeftViewName())
                .on(
                  'keydown',
                  // Enter that picks an input method's candidate is part of the typing, not the end of it.
                  ({ key, composing }) => {
                    if (composing) return undefined
                    if (key === 'Enter') return ThreadListMessage.CommittedViewName()
                    return key === 'Escape' ? ThreadListMessage.CancelledViewName() : undefined
                  },
                  { preventDefault: true },
                ),
              // One line under the field: the reason when the name cannot be kept, else the keys, and the count near the cap.
              problem === ''
                ? h.span
                    .class(styles.viewNameHint)
                    .attr('aria-hidden', 'true')
                    .children(
                      h.span.class(styles.viewNameKeys).children('Enter to save · Esc to cancel'),
                      ...(editing.name.length >= viewNameCountFrom
                        ? [h.span.attr('data-view-name-count', '').children(`${editing.name.length}/${viewNameMax}`)]
                        : []),
                    )
                : h.span.attr('id', domId('thread-view-name-error')).class(styles.viewNameError).attr('role', 'alert').children(problem),
            )
        }
        const sheetHead = (title: string, done: ThreadListMessage, cancel?: ThreadListMessage) =>
          h.div
            .class(styles.sheetHead)
            .attr('data-sheet-head', '')
            .children(
              h.span.class(styles.sheetGrab).attr('aria-hidden', 'true'),
              // A phone has no Escape: while a view's name is typed, Cancel leaves it, as iOS sheets do (visual council).
              ...(cancel === undefined
                ? []
                : [
                    Button(h, { props: { type: 'button' }, onPress: cancel })
                      .class(styles.sheetCancel)
                      .attr('data-sheet-cancel', title)
                      .children('Cancel'),
                  ]),
              h.span.class(styles.sheetTitle).children(title),
              Button(h, { props: { type: 'button' }, onPress: done })
                .class(styles.sheetDone)
                .attr('data-sheet-done', title)
                .children('Done'),
            )
        /**
         * A saved view's `⋯`: Rename and Remove for that view, any of them, not only the one drawn (visual council
         * 2026-12-18: actions under the list named only the drawn view and added two rows). It shows on hover or focus
         * with a fine pointer and always on a touch screen.
         */
        const viewMore = (menu: RowMenuParts, view: SavedView, index: number) =>
          Menu(h, {
            key: `view-actions-${index}`,
            props: {
              open: model.viewSubmenu === `view-${index}`,
              items: [
                { value: `viewrename:${index}`, label: 'Rename' },
                { value: `viewremove:${index}`, label: 'Remove' },
              ],
              parentItem: `viewmore:${index}`,
              // A phone's ⋯ sits at the screen's edge: the actions keep off it.
              collisionPadding: 12,
            },
            onEmit: {
              ...events,
              RequestedOpen: () => ThreadListMessage.OpenedViewSubmenu({ submenu: `view-${index}` }),
              RequestedClose: () => ThreadListMessage.OpenedViewSubmenu({ submenu: '' }),
            },
            view: (sub: RowMenuParts) =>
              h.div.class(styles.viewMoreWrap).children(
                menu
                  .item({ element: sub.submenuTrigger(h.div), value: `viewmore:${index}` })
                  .class(classes(styles.menuEntry, styles.viewMore))
                  .attr('data-list-option', `viewmore:${index}`)
                  .attr('data-view-more', '')
                  .attr('aria-label', `Actions for ${view.name}`)
                  .attr('data-tip', 'Rename or remove')
                  .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
                sub.positioner(h.div.class(classes(styles.menuPositioner, styles.viewActionsPositioner))).children(
                  sub
                    .popup(h.div.class(classes(styles.menuPopup, styles.subPopup, styles.viewActionsPopup)))
                    .attr('id', domId(`thread-view-actions-${index}`))
                    .attr('aria-label', `Actions for ${view.name}`)
                    .children(
                      // Each keeps the View menu open: Rename turns the row into its field, Remove leaves the list it changed in sight.
                      sub
                        .item({ element: h.div, value: `viewrename:${index}`, closeOnClick: false })
                        .class(styles.menuEntry)
                        .attr('data-list-option', `viewrename:${index}`)
                        .children(h.span.class(classes(styles.menuLabel, truncate)).children('Rename')),
                      sub.separator(h.div.class(styles.menuSeparator)),
                      sub
                        .item({ element: h.div, value: `viewremove:${index}`, closeOnClick: false })
                        .class(classes(styles.menuEntry, styles.viewRemove))
                        .attr('data-list-option', `viewremove:${index}`)
                        .children(h.span.class(classes(styles.menuLabel, truncate)).children('Remove')),
                    ),
                ),
              ),
          })
        const filters = Menu(h, {
          key: 'list-filters',
          // DSH opens it beside the sidebar, top-aligned with the button, so it never covers the list it filters (owner,
          // 2026-12-18). Its button is the head's last, at the edge the menu opens past (owner, 2026-12-19); the menu hangs
          // off the whole toolbar so it clears the sidebar. A phone has no room beside it and draws it as a bottom sheet (`filtersPopup`).
          props: {
            open: model.filtersOpen,
            id: domId('thread-filters-menu'),
            items,
            // While a view's name is typed it is the menu's query, which filters nothing: every row stays drawn.
            ...(editingView === null ? {} : { query: editingView.name, filter: null }),
            anchor: domId('thread-list-toolbar'),
            triggerId: domId('thread-filters'),
            side: 'inline-end',
            align: 'start',
            sideOffset: 16,
            collisionAvoidance: { fallbackAxisSide: 'end' },
          },
          onEmit: {
            ...events,
            RequestedOpen: () => ThreadListMessage.ToggledFilters({ open: true }),
            // Escape in a view's name leaves the name, not the menu: the menu's own Escape would close it, and closing
            // keeps a valid name, so the Escape that should drop the typing saved it.
            RequestedClose: ({ reason }) =>
              editingView !== null && reason === 'escape-key' ? ThreadListMessage.CancelledViewName() : ThreadListMessage.ToggledFilters({ open: false }),
          },
          view: (menu: RowMenuParts) =>
            h.div.class(quietHead ? styles.quietTitleControl : styles.viewControl).children(
              menu
                // The id goes on the element the kit reads it from: it is the trigger's key, which `triggerId` names, so
                // the kit marks this button active and keeps it out of the menu's outside-click layer.
                .trigger({ element: h.button.attr('id', domId('thread-filters')) })
                .attr('type', 'button')
                .attr('data-filter', model.filter)
                .attr('data-sort', resolvedSort)
                .attr('data-group', model.group)
                .attr('aria-label', `View: ${viewLabel}`)
                // A narrow head cuts the name, down to its chevron alone: the tip then says which view is chosen.
                .attr('data-tip', viewLabel)
                .attr('data-tip-when', 'cut')
                .class(quietHead ? styles.quietTitle : classes(styles.headButton, styles.viewTrigger))
                .children(
                  h.span.class(truncate).children(quietHead ? quietTitle : viewLabel),
                  ...(quietHead ? [] : [h.span.class(classes(iconMasks.chevronDown, styles.viewChevron)).attr('aria-hidden', 'true')]),
                ),
              menu.positioner(h.div.class(styles.menuPositioner)).children(
                menu
                  .popup(h.div.class(classes(styles.menuPopup, styles.filtersPopup)))
                  .attr('aria-label', 'View')
                  .attr('data-renaming', editingView === null ? undefined : '')
                  .children(
                    // While a name is typed the sheet is about it: its Cancel and Done leave or keep the name, not the sheet.
                    editingView === null
                      ? sheetHead('Filter', ThreadListMessage.ToggledFilters({ open: false }))
                      : sheetHead('Rename view', ThreadListMessage.CommittedViewName(), ThreadListMessage.CancelledViewName()),
                    ...(quietHead
                      ? [
                          menu
                            .item({ element: h.div, value: 'list:search', closeOnClick: true })
                            .class(styles.menuEntry)
                            .attr('data-list-option', 'list:search')
                            .children(
                              h.span.class(iconMasks.search).attr('aria-hidden', 'true'),
                              h.span.class(classes(styles.menuLabel, truncate)).children('Search threads'),
                            ),
                          ...(model.startsThreads && model.scoped === null && !pinnedMode
                            ? [
                                menu
                                  .item({ element: h.div, value: 'list:add-project', closeOnClick: true })
                                  .class(styles.menuEntry)
                                  .attr('data-list-option', 'list:add-project')
                                  .children(
                                    h.span.class(iconMasks.folderPlus).attr('aria-hidden', 'true'),
                                    h.span.class(classes(styles.menuLabel, truncate)).children('Add project'),
                                  ),
                              ]
                            : []),
                          ...(selectable
                            ? [
                                menu
                                  .item({ element: h.div, value: 'list:select', closeOnClick: true })
                                  .class(styles.menuEntry)
                                  .attr('data-list-option', 'list:select')
                                  .children(
                                    h.span.class(iconMasks.listChecks).attr('aria-hidden', 'true'),
                                    h.span.class(classes(styles.menuLabel, truncate)).children('Select threads'),
                                  ),
                              ]
                            : []),
                          menu
                            .item({ element: h.div, value: 'list:archived', closeOnClick: true })
                            .class(styles.menuEntry)
                            .attr('data-list-option', 'list:archived')
                            .children(
                              h.span.class(iconMasks.archive).attr('aria-hidden', 'true'),
                              h.span.class(classes(styles.menuLabel, truncate)).children(archivedCount === null ? 'Archived' : `Archived · ${archivedCount}`),
                            ),
                          menu.separator(h.div.class(styles.menuSeparator)),
                        ]
                      : []),
                    h.div.class(styles.menuHead).children(
                      h.span.children('Show'),
                      // Only when there is something to clear: an always-there Reset was one more thing to read.
                      // While a name is typed it waits unseen, keeping its place so the menu does not move.
                      ...(filtered
                        ? [
                            Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ResetList() })
                              .attr('id', domId('thread-filters-reset'))
                              .attr('data-waiting', editingView === null ? undefined : '')
                              .class(styles.menuReset)
                              .children('Clear filters'),
                          ]
                        : []),
                    ),
                    // All threads clears the ticks; each state is a tick of its own, and the menu stays open so several combine.
                    radio(menu, 'filter:all', 'All threads', counts?.all ?? null, false, '', '', shownStates.length === 0),
                    ...daily.map(preset =>
                      radio(menu, `filter:${preset.value}`, preset.label, preset.count, false, '', '', shownStates.includes(preset.value)),
                    ),
                    submenu(
                      menu,
                      'states',
                      'More states',
                      fewWords(
                        moreTicked.map(preset => preset.label),
                        '',
                      ),
                      // No counts here: the server keeps none for Idle, Done or Settled, and one count alone reads as broken (visual
                      // council 1); Archived's sits in the list's foot.
                      more.map(preset => ({ value: `filter:${preset.value}`, label: preset.label })),
                      '',
                      false,
                      moreTicked.map(preset => `filter:${preset.value}`),
                    ),
                    menu.separator(h.div.class(styles.menuSeparator)),
                    ...(recent.length === 0 ? [] : [h.div.class(styles.menuHeading).children('Projects')]),
                    ...recent.map(path =>
                      radio(
                        menu,
                        `recent:${path}`,
                        names.get(path)?.name ?? ThreadRow.projectLabel(path),
                        null,
                        true,
                        path,
                        names.get(path)?.suffix ?? '',
                        pickedProjects.length === 1 && pickedProjects[0] === path,
                      ),
                    ),
                    // While the page's project scope is on, the bubbles choose the project (VP7): no Project here.
                    ...(model.scoped !== null
                      ? []
                      : [
                          submenu(
                            menu,
                            'project',
                            recent.length === 0 ? 'Project' : 'More projects',
                            // Beside the recent rows the tick already says which one is picked; the value names only what they do not.
                            recent.length > 0 && (pickedProjects.length === 0 || (pickedProjects.length === 1 && recent.includes(pickedProjects[0] ?? '')))
                              ? ''
                              : projectsLabel,
                            projects.map(each => ({ value: `project:${each.value}`, label: each.label, path: each.path, suffix: each.suffix })),
                            '',
                            false,
                            pickedProjects.length === 0 ? [`project:${allProjects}`] : pickedProjects.map(project => `project:${project}`),
                          ),
                        ]),
                    ...(offersCreators
                      ? [
                          submenu(
                            menu,
                            'by',
                            'Started by',
                            creatorsLabel,
                            creatorChoices,
                            '',
                            false,
                            pickedCreators.length === 0 ? ['by:@all'] : pickedCreators.map(key => `by:${key}`),
                          ),
                        ]
                      : []),
                    ...(model.views.length === 0 && viewActions.length === 0
                      ? []
                      : [
                          menu.separator(h.div.class(styles.menuSeparator)),
                          ...(model.views.length === 0 ? [] : [h.div.class(styles.menuHeading).children('Views')]),
                          ...model.views.map((view, index) =>
                            editingView !== null && ListViews.same(view, editingView.view)
                              ? viewNameField(menu, editingView)
                              : h.div.class(styles.viewRow).children(
                                  menu
                                    .checkboxItem({ element: h.div, value: `saved:${index}`, checked: index === currentView, closeOnClick: true })
                                    .class(classes(styles.menuEntry, styles.menuPick, styles.viewPick))
                                    .attr('data-list-option', `saved:${index}`)
                                    // The view the scope came from, changed since: the row says so beside its Save to.
                                    .attr(
                                      'data-view-edited',
                                      viewActions.some(action => action.value === 'saved:update') && view.name === model.viewBase ? '' : undefined,
                                    )
                                    .attr('data-tip', view.name)
                                    .attr('data-tip-when', 'cut')
                                    .ref(viewRowRef(view.name))
                                    .children(
                                      h.span.class(classes(styles.menuLabel, truncate)).children(view.name),
                                      ...(viewActions.some(action => action.value === 'saved:update') && view.name === model.viewBase
                                        ? [h.span.class(styles.viewEdited).children('Edited')]
                                        : []),
                                      check(menu, `saved:${index}`, 'checkbox'),
                                    ),
                                  viewMore(menu, view, index),
                                ),
                          ),
                          ...viewActions.map(action =>
                            menu
                              // Save keeps the menu open: the new view's row turns into its name field.
                              .item({ element: h.div, value: action.value, closeOnClick: false })
                              .class(action.disabled === true ? classes(styles.menuEntry, styles.menuMuted) : styles.menuEntry)
                              .attr('data-list-option', action.value)
                              .attr('data-tip', action.tip)
                              .children(h.span.class(classes(styles.menuLabel, truncate)).children(action.label)),
                          ),
                          ...viewActions.flatMap(action =>
                            action.disabled === true && action.tip !== undefined
                              ? [h.div.class(styles.menuNote).attr('data-menu-note', action.value).children(action.tip)]
                              : [],
                          ),
                        ]),
                    ...(readable
                      ? [
                          menu.separator(h.div.class(styles.menuSeparator)),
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
                  ),
              ),
            ),
        })
        /**
         * How the list looks, apart from what it shows (Linear's Display beside its Filter): the order, the grouping and
         * the switches, set once and rarely touched. It stays open while they change, so the rows behind it change too.
         */
        const display = Menu(h, {
          key: 'list-display',
          props: {
            open: model.displayOpen,
            id: domId('thread-display-menu'),
            items: displayItems,
            anchor: domId('thread-list-toolbar'),
            triggerId: quietHead ? domId('thread-sort-row') : domId('thread-display'),
            side: 'inline-end',
            align: 'start',
            sideOffset: 16,
            collisionAvoidance: { fallbackAxisSide: 'end' },
          },
          onEmit: {
            ...events,
            RequestedOpen: () => ThreadListMessage.ToggledDisplayMenu({ open: true }),
            RequestedClose: () => ThreadListMessage.ToggledDisplayMenu({ open: false }),
          },
          view: (menu: RowMenuParts) =>
            h.div.class(quietHead ? styles.quietSortControl : styles.headControl).children(
              quietHead
                ? menu
                    .trigger({ element: h.button.attr('id', domId('thread-sort-row')) })
                    .attr('type', 'button')
                    .attr('aria-label', `Sort and display: ${sortWords[resolvedSort]}`)
                    .class(styles.quietSortButton)
                    .children(
                      h.span.class(styles.sortIcon).attr('aria-hidden', 'true'),
                      h.span.class(classes(styles.quietSortWords, truncate)).children(sortWords[resolvedSort]),
                      ...(activeCount === null
                        ? []
                        : [h.span.class(styles.quietActiveCount).attr('data-part', 'active-count').children(`${activeCount} active`)]),
                    )
                : menu
                    .trigger({ element: h.button.attr('id', domId('thread-display')) })
                    .attr('type', 'button')
                    .attr('aria-label', 'Display')
                    .attr('data-tip', 'Display')
                    .class(classes(styles.headButton, styles.headIcon, styles.headGhost))
                    .children(h.span.class(iconMasks.sliders).attr('aria-hidden', 'true')),
              menu.positioner(h.div.class(styles.menuPositioner)).children(
                menu
                  .popup(h.div.class(classes(styles.menuPopup, styles.filtersPopup)))
                  .attr('aria-label', 'Display')
                  .children(
                    sheetHead('Display', ThreadListMessage.ToggledDisplayMenu({ open: false })),
                    // Linear's Display puts the layout first: the list or the board, before how it is sorted and grouped.
                    ...(model.boardOffered
                      ? [
                          h.div.class(styles.sortRow).children(
                            submenu(
                              menu,
                              'layout',
                              'Layout',
                              layoutWords[model.layout],
                              layouts.map(each => ({ value: `layout:${each.value}`, label: each.label })),
                              `layout:${model.layout}`,
                              true,
                            ),
                            h.span.class(styles.sortSpacer).attr('aria-hidden', 'true'),
                          ),
                        ]
                      : []),
                    h.div.class(styles.sortRow).children(
                      submenu(
                        menu,
                        'sort',
                        'Sort',
                        sortWords[resolvedSort],
                        sorts.map(each => ({ value: `sort:${each.value}`, label: each.label })),
                        `sort:${sortField}`,
                        false,
                      ),
                      flippable
                        ? menu
                            .item({ element: h.div, value: 'sort:flip', closeOnClick: false })
                            .class(classes(styles.menuEntry, styles.sortFlip))
                            .attr('data-list-option', 'sort:flip')
                            .attr('data-ascending', sortDirection.ascending ? 'true' : 'false')
                            .attr('aria-label', `${sortDirection.words}, reverse`)
                            .attr('data-tip', sortDirection.words)
                            .children(
                              // Words the floating phone look shows beside the arrow; the name above already says them.
                              h.span.attr('hidden', '').attr('data-look-words', '').children(sortDirection.words),
                              h.span.class(classes(iconMasks.arrowDown, styles.sortArrow)).attr('aria-hidden', 'true'),
                            )
                        : h.span.class(styles.sortSpacer).attr('data-look-spacer', '').attr('aria-hidden', 'true'),
                    ),
                    h.div.class(styles.sortRow).children(
                      submenu(
                        menu,
                        'group',
                        'Group',
                        groupWords[model.group],
                        groups.map(each => ({ value: `group:${each.value}`, label: each.label })),
                        `group:${model.group}`,
                        false,
                      ),
                      h.span.class(styles.sortSpacer).attr('data-look-spacer', '').attr('aria-hidden', 'true'),
                    ),
                    ...displays.flatMap(section => [
                      menu.separator(h.div.class(styles.menuSeparator)),
                      h.div.class(styles.menuHeading).children(section.heading),
                      ...section.switches.map(display =>
                        menu
                          .checkboxItem({ element: h.div, value: `display:${display.value}`, checked: display.on, closeOnClick: false })
                          .class(classes(styles.menuEntry, display.value === 'runningSubagentsOnly' && styles.menuIndent))
                          .attr('data-list-option', `display:${display.value}`)
                          .children(
                            h.span.class(classes(styles.menuLabel, truncate)).children(display.label),
                            // A switch, not a tick: an on/off setting reads as one (visual council 1).
                            h.span
                              .class(styles.menuSwitch)
                              .attr('data-on', display.on ? 'true' : 'false')
                              .attr('aria-hidden', 'true'),
                          ),
                      ),
                    ]),
                    // Last under Subagents: the working ones of a folded parent.
                    submenu(
                      menu,
                      'running',
                      'Running shows',
                      runningWords[model.runningShows],
                      RunningShows.literals.map(value => ({ value: `running:${value}`, label: runningWords[value] })),
                      `running:${model.runningShows}`,
                      false,
                    ),
                  ),
              ),
            ),
        })
        // The owner's quick switch (question 03f0a537): one icon in the head, the same message and the same address key
        // Display's Layout row writes, so the two ways read one setting. Its label names the press, not the state now.
        const nextLayout: ThreadLayout = model.layout === 'board' ? 'list' : 'board'
        const shape =
          pinnedMode || model.compact || !model.boardOffered || ListScope.onlyArchived(model.filter)
            ? null
            : h.span
                .key('layout')
                .class(styles.headControl)
                .children(
                  Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ChoseLayout({ layout: nextLayout }) })
                    .attr('id', domId('thread-layout-toggle'))
                    .attr('aria-label', nextLayout === 'board' ? 'Show as board' : 'Show as list')
                    .attr('data-tip', nextLayout === 'board' ? 'Show as board' : 'Show as list')
                    .attr('data-layout-toggle', nextLayout)
                    .class(classes(styles.headButton, styles.headIcon, styles.headGhost))
                    .children(h.span.class(nextLayout === 'board' ? iconMasks.kanban : iconMasks.rows).attr('aria-hidden', 'true')),
                )
        // Bulk select is a mode, not a way of showing the list: its own button, pressed while the mode is on and staying
        // put so a second press leaves it (owner, 2026-12-18: it vanished and the toolbar jumped), as the bar's Done does.
        const select =
          selectable || model.selecting
            ? Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ToggledSelecting() })
                .attr('id', domId('thread-select-start'))
                .attr('aria-label', 'Select threads')
                .attr('aria-pressed', model.selecting ? 'true' : 'false')
                .attr('data-tip', model.selecting ? 'Stop selecting' : 'Select threads')
                .class(classes(styles.headButton, styles.headIcon, styles.headGhost))
                .children(h.span.class(iconMasks.listChecks).attr('aria-hidden', 'true'))
            : // Keep the other buttons under the pointer when the first row arrives between press and release.
              h.span.class(styles.headIcon).attr('aria-hidden', 'true')
        return { filters, display, select, shape }
      }

      /** t3code's Add project, a folder-plus in the head (owner: a menu row buried it): the path field over the recent projects and Browse folders…. */
      const addProject = () =>
        !model.startsThreads
          ? null
          : h.span
              .key('add-project')
              .class(styles.headControl)
              .attr('data-add-project', '')
              .children(
                h.button
                  .attr('type', 'button')
                  .attr('id', domId('add-project-trigger'))
                  .attr('aria-label', 'Add project')
                  .attr('data-tip', 'Add project')
                  .class(classes(styles.headButton, styles.headIcon, styles.headGhost))
                  .on('click', ThreadListMessage.AskedProject())
                  .children(h.span.class(iconMasks.folderPlus).attr('aria-hidden', 'true')),
              )

      /**
       * DSH's row menu, one for the list: the open row's actions with their icons and keys, Snooze › and More › as
       * submenus. The `⋯` of every row is its trigger (`MenuTrigger`), so the popup floats over the list instead of pushing
       * its rows down, and focus goes back to that row's `⋯` when it closes.
       */
      const rowMenu = () => {
        // A subagent an opened row paged in is drawn from that row's page, not the list's own.
        const menuThread = threadIdOfRowKey(model.menu)
        const thread = knownThreads(model).find(each => each.id === menuThread) ?? model.hits.find(hit => hit.thread.id === menuThread)?.thread
        const onItem = itemDraws(model, model.menu)
        const full = thread === undefined ? null : rowMenuPlan(thread, model.facts[thread.id])
        // A name is edited in the list's own row: a line another plugin draws has no field for it.
        const plan = full === null || !onItem ? full : { ...full, main: full.main.filter(item => item.value !== 'rename') }
        // A finger opens no hover card: its long press shows the card's words over the actions (iOS' context-menu preview).
        const head = thread === undefined || model.canHover ? [] : cardBody(thread.id, thread, undefined)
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
          return thread === undefined ? undefined : rowAction(thread, value, model.menu)
        }
        // Only a row of the list itself is put in a folder: a subagent stands under its parent wherever that is.
        const folderEntries: ReadonlyArray<RowMenuEntry> =
          thread === undefined || !offersFolders() || (model.facts[thread.id]?.parent ?? null) !== null
            ? []
            : [
                ...FolderTree.destinations(model, { _tag: 'Thread', thread: thread.id }).map(
                  each => ({ value: moveValue(each.folder), label: each.label, icon: each.folder === null ? 'rows' : 'folder' }) satisfies RowMenuEntry,
                ),
                { value: 'new-folder', label: 'New folder…', icon: 'folderPlus' },
              ]
        const folderItem: RowMenuEntry = { value: 'folder', label: 'Move to folder', icon: 'folder' }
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
        const submenu = (menu: RowMenuParts, name: 'snooze' | 'folder' | 'more', item: RowMenuEntry, entries: ReadonlyArray<RowMenuEntry>) =>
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
                  .children(sub.popup(h.div.class(classes(styles.menuPopup, popupHeight, menuSheet))).children(...entries.map(each => entry(sub, each)))),
              ),
          })
        return Menu(h, {
          key: 'row-menu',
          shortcuts,
          props: {
            open: plan !== null,
            id: domId('thread-row-menu'),
            triggerId: plan === null ? null : onItem ? domId(`select-${model.menu}`) : domId(`row-actions-${model.menu}`),
            // A right click opens it where the pointer is, as a desktop context menu does; the ⋯ and the keyboard, under the
            // ⋯. A finger's long press hangs it off the title: a phone's ⋯ is clipped past the row's end, outside the screen,
            // and a menu placed there ran off the page and widened it.
            ...(menuPoint !== null
              ? { anchor: { x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 } }
              : plan === null || model.canHover
                ? {}
                : { anchor: domId(`select-${model.menu}`) }),
            items:
              plan === null
                ? []
                : [...plan.main, plan.snooze, ...(folderEntries.length === 0 ? [] : [folderItem]), ...addedEntries, plan.more].flatMap(each =>
                    each === null ? [] : [{ value: each.value, label: each.label }],
                  ),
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
                .popup(h.div.class(classes(styles.menuPopup, popupHeight, menuSheet)))
                .attr('aria-label', thread === undefined ? 'Thread actions' : `Actions for ${thread.title}`)
                .attr('aria-describedby', head.length === 0 ? undefined : domId('thread-row-menu-card'))
                .children(
                  ...(head.length === 0
                    ? []
                    : [
                        h.div
                          .class(styles.menuCard)
                          .attr('id', domId('thread-row-menu-card'))
                          .attr('role', 'presentation')
                          .attr('data-row-menu-card', menuThread)
                          .children(...head),
                      ]),
                  ...(plan === null
                    ? []
                    : [
                        ...plan.main.map(item => entry(menu, item)),
                        ...(plan.snooze === null ? [] : [submenu(menu, 'snooze', plan.snooze, plan.snoozeEntries)]),
                        ...(folderEntries.length === 0 ? [] : [submenu(menu, 'folder', folderItem, folderEntries)]),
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

      /** What the card says of a row: its glyph and whole title, then its lines. The hover card and a finger's row menu draw it. */
      const cardBody = (id: string, thread: Thread | undefined, live: HoveredRow | undefined) => {
        const facts = model.facts[id]
        const lives = ThreadRow.hostOf(id)
        const lines = rowCardLines({
          thread,
          live,
          facts,
          machine: lives === '' ? (facts?.host ?? '') : lives,
          offline: offline(id),
          usage: model.rowUsage[id],
          workingBelow: workingUnder(id),
          parents: thread === undefined ? '' : chainOf(thread),
          remote: lives !== '',
          now: model.now,
        })
        const glyph =
          thread === undefined
            ? [h.span.attr('data-part', 'row-glyph').attr('data-state', 'working').class(styles.glyph).attr('data-mark', '').children('Running')]
            : glyphOf(thread)
        return [
          h.div.class(classes(hoverCard.head, styles.cardHead)).children(
            ...glyph,
            h.span
              .class(classes(hoverCard.title, styles.cardTitle))
              .attr('data-part', 'row-card-title')
              .children(live?.title ?? thread?.title ?? ''),
          ),
          ...lines.map(line =>
            h.div
              .class(classes(hoverCard.line, line.part === 'usage' && hoverCard.foot))
              .attr('data-row-card-line', line.part)
              .attr('data-tone', line.tone)
              .children(
                line.glyph === 'maker'
                  ? providerIcon(h, { agent: '', provider: (line.tip ?? '').split('/')[0] ?? '', model: line.tip ?? '' })
                  : h.span.class(classes(iconMasks[line.glyph], hoverCard.lineGlyph)).attr('data-line-glyph', '').attr('aria-hidden', 'true'),
                h.span
                  .class(line.part === 'task' ? styles.cardTask : truncate)
                  .attr('data-tip', line.tip)
                  .children(line.value),
              ),
          ),
        ]
      }

      /**
       * The hover card of every row (owner 2026-12-15): the machine, model, account, turn, usage and project of the row the
       * pointer or keyboard focus rested on, placed beside the sidebar by the kit's `PreviewCard`. The row itself is the
       * anchor; opening and closing ride the shared hover intent (`@notrecode/web-plugin/hover-intent`), so a passing pointer shows nothing.
       * A subagent's row has the same card, nested here or drawn by the item under its parent (owner 2026-12-23: it had a tooltip).
       */
      const rowCard = () => {
        const rowKey = model.hover.open
        const id = threadIdOfRowKey(rowKey)
        const thread = knownThreads(model).find(each => each.id === id)
        const live = itemDraws(model, rowKey) || thread === undefined ? hoveredChildOf(model, rowKey) : undefined
        if (rowKey === '' || (thread === undefined && live === undefined)) return null
        const PreviewCard = hoverIntent.previewCard()
        if (PreviewCard === undefined) return null
        const open = !model.compact && model.menu === '' && model.renaming === null && !model.selecting
        return PreviewCard(h, {
          key: 'row-card',
          props: {
            open,
            triggerId: domId(`select-${rowKey}`),
            // Placed against the whole row, past the sidebar's edge: against the row's title it covered the row's own
            // buttons and took their clicks (owner 2026-12-17).
            anchor: domId(`row-${rowKey}`),
            side: 'inline-end',
            align: 'start',
            sideOffset: 16,
            collisionPadding: 8,
            positionMethod: 'fixed',
          },
          onEmit: {
            RequestedOpen: () => undefined,
            RequestedClose: ({ reason }) => (hoverIntent.owns(reason) ? undefined : ThreadListMessage.ClosedRowCard()),
            Settled: () => undefined,
          },
          view: card =>
            h.div.attr('data-part', 'row-card-host').children(
              card.portal(h.div)?.children(
                card.positioner(h.div.class(hoverCard.positioner)).children(
                  card
                    .popup(h.div.class(classes(hoverCard.popup, styles.rowCard)))
                    .attr('data-row-card', id)
                    .on('mouseenter', ThreadListMessage.PointedRow({ thread: rowKey }))
                    .on('mouseleave', payload => ThreadListMessage.LeftRow({ thread: rowKey, at: hoverIntent.at(payload) }))
                    .children(...cardBody(id, thread, live)),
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

      /** One row beside its 36 px project picture: the title and the state in words, with the age at the right. */
      const largeRowContent = (thread: Thread) => {
        const project = rowProject(thread)
        const label = project === null ? 'No project' : rowProjectLabel(project)
        const own = stateOf(thread.id)
        const facts = model.facts[thread.id]
        const failed = own === 'failed' && facts?.done !== true
        const asks = own === 'waiting' && parkedWords(thread.id) === ''
        return [
          h.span
            .class(styles.largePicture)
            .attr('data-part', 'row-project-picture')
            .children(ProjectMark.draw(h, { name: label, icon: project === null ? null : model.icons[project], size: 'list' })),
          h.span.class(styles.largeBody).children(
            h.span.class(classes(styles.largeTitle, truncate)).attr('data-part', 'row-title').children(thread.title),
            h.span
              .class(classes(styles.largeState, asks ? styles.detailAsks : failed ? styles.largeStateFailed : false))
              .attr('data-part', 'row-state')
              .children(
                ...(quietHead ? quietGlyphOf(thread) : glyphOf(thread, true)),
                h.span.class(classes(styles.largeStateText, truncate)).attr('data-part', 'row-state-words').children(stateWordsOf(thread)),
                ...(offline(thread.id) ? [h.span.class(styles.hostOffline).attr('data-part', 'row-offline').children('offline')] : []),
              ),
          ),
          h.span.class(classes(styles.age, styles.largeAge)).attr('data-part', 'row-age').children(ageWords(thread)),
        ]
      }

      const rowBody = (thread: Thread, rowKey: string) => {
        const generating = model.generatingTitles.includes(thread.id)
        if (model.renaming?.threadId === rowKey)
          return [
            h.div.class(styles.renaming).children(
              h.span.class(styles.lines).children(
                h.span.class(styles.line).children(
                  ...glyphOf(thread),
                  ...projectIcon(thread),
                  // The old title keeps the line's height, unseen; the field lies over it, a little larger (VS Code's
                  // explorer rename): the row does not move by a pixel.
                  h.span.class(styles.renameSlot).children(
                    h.span.class(styles.renameGhost).attr('aria-hidden', 'true').children(thread.title),
                    h.input
                      .attr('id', domId(`rename-${rowKey}`))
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
                            ? ThreadListMessage.CommittedRename({ threadId: rowKey })
                            : key === 'Escape'
                              ? ThreadListMessage.CancelledRename()
                              : undefined,
                        { preventDefault: true },
                      ),
                  ),
                ),
                ...projectLine(thread),
                ...detailLine(thread),
              ),
            ),
            h.span.class(srOnly).children('Enter to save, Escape to cancel'),
            // The field is empty: the row says why Enter will not save it, and stays open.
            ...(model.renaming.title.trim() === ''
              ? [
                  h.span
                    .attr('id', domId(`rename-empty-${rowKey}`))
                    .class(inlineError)
                    .attr('role', 'alert')
                    .children('A thread needs a title.'),
                ]
              : []),
          ]
        // A paired server's thread was started by the owner there, under that machine's own participant id: naming it
        // would only crowd the title, and the machine chip already says where it lives.
        // An agent that started the row wears its square face, else its maker's logo in the trail: its id beside the title
        // would say it twice.
        // Who started it, by their face before the title (owner 2026-12-20), the reader's own rows included, once
        // `participants.resolve` answered; their name beside the title until then.
        const face = rowFace(thread)
        const creator =
          model.listDisplayLoaded && model.creators && ThreadRow.hostOf(thread.id) === '' && thread.createdBy.kind !== 'agent'
            ? ThreadRow.creator(thread, viewer)
            : Option.none()
        return [
          h.button
            .attr('id', domId(`select-${rowKey}`))
            .ref(rowSelectRef(rowKey))
            .attr('tabindex', rowKey === rover ? '0' : '-1')
            .class(largeIcon ? styles.largeSelect : styles.select)
            // The row's own drag handle: a press here drags the thread into the layout, and in selection mode the band a
            // mouse draws instead (`drag-select.ts`, `pressedRow`).
            .attr('data-row-select', '')
            .attr('aria-current', rowKey === activeRowKey ? 'page' : undefined)
            .on('focus', ({ focusVisible }) => (focusVisible ? ThreadListMessage.PointedRow({ thread: rowKey }) : undefined))
            .on('blur', () => ThreadListMessage.LeftRow({ thread: rowKey, at: null }))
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
                  ...(rowKey === thread.id ? {} : { rowKey }),
                })
              return ThreadListMessage.Selected(
                payload.pointerType === ''
                  ? { threadId: thread.id, title: thread.title, newTab: false, focus: true, ...(rowKey === thread.id ? {} : { rowKey }) }
                  : { threadId: thread.id, title: thread.title, newTab: false, preview: true, ...(rowKey === thread.id ? {} : { rowKey }) },
              )
            })
            // A double-click keeps the thread open (the second click's preview open clears its preview flag).
            .on(
              'dblclick',
              ThreadListMessage.Selected({ threadId: thread.id, title: thread.title, newTab: false, ...(rowKey === thread.id ? {} : { rowKey }) }),
            )
            .on('pointerdown', pointer =>
              pointer.button === 1
                ? ThreadListMessage.Selected({
                    threadId: thread.id,
                    title: thread.title,
                    newTab: true,
                    background: true,
                    ...(rowKey === thread.id ? {} : { rowKey }),
                  })
                : foldersCarry
                  ? undefined
                  : pressedRow(thread, pointer),
            )
            .on(
              'keydown',
              payload => {
                const { key, meta, ctrl, alt, shift } = payload
                const escape = closesOnEscape(rowKey, key)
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
                        ...(rowKey === thread.id ? {} : { rowKey }),
                      })
                }
                if (key === 'F2') return ThreadListMessage.BeganRename({ threadId: rowKey, title: thread.title })
                if (meta || ctrl || alt || shift) return undefined
                return treeMove(thread, rowKey, key) ?? cursorMove(rowKey, key) ?? rowShortcut(thread, model.facts[thread.id], key)
              },
              { preventDefault: true },
            )
            .children(
              ...(largeIcon
                ? largeRowContent(thread)
                : [
                    h.span.class(styles.lines).children(
                      h.span.class(styles.line).children(
                        ...glyphOf(thread),
                        // Who started the row, before its title (owner 2026-12-20), the reader's own rows included: a face takes no
                        // room from the title, and its name is the tip. A row whose face is drawn names nobody beside its title.
                        ...(face === undefined
                          ? // Its room is kept while the list still waits, so the title does not move when the face comes.
                            severalCreators &&
                            !model.painted &&
                            model.creators &&
                            ThreadRow.hostOf(thread.id) === '' &&
                            model.creatorFaces[thread.createdBy.id] === undefined
                            ? [h.span.class(styles.faceSpacer).attr('data-part', 'creator-face-room').attr('aria-hidden', 'true')]
                            : []
                          : [
                              creatorFace(h, face, model.creatorPictures, {
                                participant: thread.createdBy.id,
                                named: Option.getOrUndefined(creator),
                                mine: ThreadRow.mine(thread, viewer),
                              }),
                            ]),
                        ...projectIcon(thread),
                        // All in the page's project scope (VP12): each row carries its project's colour, the bubble's own; the
                        // project's own icon says it already.
                        ...(severalProjects && model.scoped === '' && thread.project !== null && projectIcon(thread).length === 0
                          ? [
                              h.span
                                .class(classes(styles.projectDot, viewToneOf(thread.project).solid))
                                .attr('data-part', 'row-project-dot')
                                .attr('aria-hidden', 'true'),
                            ]
                          : []),
                        h.span
                          .class(classes(styles.title, truncate, titleTone(thread.id), generating ? textShimmer : false))
                          .attr('data-part', 'row-title')
                          .attr('data-shimmer', generating ? '' : undefined)
                          .children(thread.title),
                        ...backgroundJobBadge(thread),
                        ...rowNote(thread),
                        ...Option.toArray(
                          Option.map(face === undefined ? creator : Option.none<string>(), (id: string) =>
                            h.span.attr('data-creator', id).attr('data-tip', `started by ${id}`).class(classes(styles.creator, truncate)).children(id),
                          ),
                        ),
                        // A thread another installation hosts says so beside its title: the word carries it, the colour does not.
                        ...(isRemoteThread(thread.id)
                          ? [h.span.attr('data-part', 'remote').attr('aria-label', 'On another installation').class(styles.remote).children('remote')]
                          : []),
                        ...rowBadges(thread.id, rowKey),
                      ),
                      ...projectLine(thread),
                      ...detailLine(thread),
                    ),
                  ]),
            ),
        ]
      }

      /** Whether a parent draws its subagents under it: opened by the person, or running while Expand subagents is on. */
      // Under the state groups only once painted: a waiting subagent whose state is still to be read would show as running.
      const isExpanded = (threadId: string) => (model.painted || readGroup(model) !== 'state') && opensChildren(places, threadId)

      /** A parent's chevron and count (the design's `⌄ 5`): down while its subagents are drawn under it, right while folded. */
      const childToggle = (thread: Thread, rowKey: string) => {
        const count = childCount(thread.id)
        if (count === 0) return []
        const open = isExpanded(thread.id) && !onlyFinished(thread.id)
        return [
          h.button
            .attr('type', 'button')
            .attr('tabindex', rowKey === rover ? undefined : '-1')
            .class(styles.childToggle)
            .attr('data-row-children', thread.id)
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-label', `${open ? 'Hide' : 'Show'} ${count} subagent threads of ${thread.title}`)
            .attr('data-tip', open ? 'Hide subagents' : 'Show subagents')
            .on('click', ThreadListMessage.ToggledChildren({ threadId: thread.id }))
            .on('mouseenter', ThreadListMessage.AheadChildren({ threadId: thread.id }))
            .on('mouseleave', ThreadListMessage.UnaheadChildren({ threadId: thread.id }))
            .on('focus', ({ focusVisible }) => (focusVisible ? ThreadListMessage.AheadChildren({ threadId: thread.id }) : undefined))
            .on('blur', ThreadListMessage.UnaheadChildren({ threadId: thread.id }))
            .children(h.span.class(classes(iconMasks.chevron, open ? styles.chevronDown : false)).attr('aria-hidden', 'true'), h.span.children(String(count))),
        ]
      }

      /** The row's quick actions, over its logo and age while the pointer or the focus is on it: Done (Dismiss on a failure), ⋯. */
      const rowTools = (thread: Thread, rowKey: string) =>
        h.div.class(styles.rowTools).children(
          ...(thread.archivedAt !== null
            ? []
            : stateOf(thread.id) === 'failed' && model.facts[thread.id]?.done !== true
              ? [
                  h.button
                    .attr('type', 'button')
                    .attr('tabindex', rowKey === rover ? undefined : '-1')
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
                    .attr('tabindex', rowKey === rover ? undefined : '-1')
                    .class(styles.rowIcon)
                    .attr('data-row-done', thread.id)
                    .attr('aria-label', model.facts[thread.id]?.done === true ? `Not done: ${thread.title}` : `Done: ${thread.title}`)
                    .on('click', ThreadListMessage.MarkThread({ threadId: thread.id, mark: model.facts[thread.id]?.done === true ? 'undone' : 'done' }))
                    .attr('data-tip', model.facts[thread.id]?.done === true ? 'Not done' : 'Done')
                    .attr('data-swipe-action', model.facts[thread.id]?.done === true ? 'Not done' : 'Done')
                    .children(h.span.class(iconMasks.circleCheck).attr('aria-hidden', 'true')),
                ]),
          MenuTrigger(h, {
            element: h.button
              .attr('type', 'button')
              .attr('id', domId(`row-actions-${rowKey}`))
              .attr('tabindex', rowKey === rover ? undefined : '-1')
              .class(styles.rowIcon)
              .attr('aria-label', `Thread actions for ${thread.title}`)
              .attr('data-tip', 'More actions')
              .attr('data-row-actions', thread.id)
              .ref(rowActionsRef(rowKey)),
            props: { open: model.menu === rowKey, popupId: domId('thread-row-menu') },
            onPress: ThreadListMessage.ToggledRowMenu({ threadId: rowKey }),
          }).children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
        )

      /** The tree lines that go on below a line of the list, one per level in `through`. */
      const treeLines = (through: ReadonlyArray<number>) =>
        through.map(level =>
          h.span
            .key(`tree-line-${level}`)
            .class(styles.treeLine)
            .style({ '--tree-level': String(level) })
            .attr('data-tree-line', String(level))
            .attr('aria-hidden', 'true'),
        )

      /**
       * One row: the state glyph and the title (bold when it asks for the person, quiet once finished), a parent's chevron
       * and count, the model's logo and the age. The title's button covers the whole row, so a press anywhere opens it; the
       * chevron and the quick actions sit above it. `parent`: the opened row this one is drawn under, `depth` steps in;
       * `through`: the levels whose tree line goes on below it.
       */
      const row = (placed: Thread, parent: string | undefined, rowKey: string, at: number, depth = 1, through: ReadonlyArray<number> = []) => {
        const thread = liveRows?.get(placed.id) ?? placed
        // The place this row holds in the stack a finished archive folds it into: the first one stays, the next rises a
        // row's height onto it, and so on (`fold` in the design preset).
        const foldAt = model.folding === null ? -1 : model.folding.ids.indexOf(thread.id)
        return (
          (
            boardDrawn || (foldersCarry && parent === undefined)
              ? h.li
                  .draggable({ [dragType]: thread.id }, { effectAllowed: 'move' })
                  .on('dragstart', () => ThreadListMessage.Dragged({ threadId: thread.id }))
                  .on('dragend', () => ThreadListMessage.Dropped())
              : h.li
          )
            .key(rowKey)
            .class(
              classes(
                rowClass,
                styles.row,
                parent === undefined ? false : styles.nested,
                offline(thread.id) ? styles.rowOffline : false,
                largeIcon ? styles.rowLarge : model.dense ? false : styles.rowRegular,
                foldAt === -1 ? false : styles.rowFolding,
              ),
            )
            .style({
              '--at': String(at),
              ...(parent === undefined ? {} : { '--tree-depth': String(depth) }),
              ...(foldAt === -1 ? {} : { '--fold-index': String(foldAt) }),
            })
            .attr('data-child-of', parent)
            .attr('data-folding', foldAt === -1 ? undefined : '')
            .attr('data-active', rowKey === activeRowKey ? 'true' : 'false')
            .attr('data-open', model.menu === rowKey ? 'true' : 'false')
            .attr('data-thread', thread.id)
            .attr('id', domId(`row-${rowKey}`))
            .attr('aria-busy', model.generatingTitles.includes(thread.id) ? 'true' : undefined)
            .on('keydown', ({ key }) => closesOnEscape(rowKey, key), { preventDefault: true })
            // A phone's long press asks for it too (the shell's `row-press.ts`): the row has no ⋯ there.
            .attr('data-press-menu', '')
            .attr('data-board-card', boardDrawn ? '' : undefined)
            // A phone's swipe toward the start runs the row's Done (or Dismiss): `row-press.ts`'s `rowSwipe`.
            .attr('data-swipe-row', thread.archivedAt === null && model.renaming?.threadId !== rowKey && !model.selecting ? '' : undefined)
            // A right click opens the same menu, at the pointer (DSH's context menu).
            // Where its menu opened, readable as state: `x,y` at the pointer, absent when it hangs off the row's `⋯`.
            .attr('data-menu-point', rowMenuPoint(rowKey))
            .on(
              'contextmenu',
              ({ x, y }) => (model.renaming?.threadId === rowKey ? undefined : ThreadListMessage.ToggledRowMenu({ threadId: rowKey, at: { x, y } })),
              { preventDefault: true },
            )
            .children(
              // The row's own block is the hover target, not the item: the subagent lines a plugin draws under it
              // (`thread.row.children`) are other threads, and pointing at one opened this row's card (owner 2026-12-17).
              h.div
                .class(classes(styles.rowMain, parent === undefined ? false : styles.elbow, largeIcon ? styles.rowMainLarge : false))
                .attr('data-row-hover', rowKey)
                .on('mouseenter', ThreadListMessage.PointedRow({ thread: rowKey }))
                .on('mouseleave', payload => ThreadListMessage.LeftRow({ thread: rowKey, at: hoverIntent.at(payload) }))
                .children(
                  // The batch's own control: a real checkbox, so a keyboard and a screen reader reach it, named by the row, and
                  // inside a label so the whole square beside the title picks the row instead of the 22 px box alone.
                  ...(model.selecting && model.renaming?.threadId !== rowKey && thread.archivedAt === null
                    ? [
                        h.label
                          .attr('data-pick', thread.id)
                          .class(styles.pickTarget)
                          .children(
                            h.input
                              .attr('type', 'checkbox')
                              .attr('id', domId(`pick-${rowKey}`))
                              .class(styles.pick)
                              .attr('aria-label', `Select ${thread.title}`)
                              .checked(model.selected.includes(thread.id))
                              .on('click', ThreadListMessage.ToggledSelection({ threadId: thread.id })),
                          ),
                      ]
                    : []),
                  ...rowBody(thread, rowKey),
                  ...(model.renaming?.threadId === rowKey
                    ? []
                    : [
                        // Outside the trail, which ignores the pointer and hides under the hover actions: the chevron stays pressable.
                        ...childToggle(thread, rowKey),
                        ...(largeIcon
                          ? []
                          : [
                              h.div.class(styles.trail).children(
                                // A paired machine that did not answer: the row says so in words, not only in its muted colour.
                                ...(offline(thread.id) ? [h.span.class(styles.hostOffline).attr('data-part', 'row-offline').children('offline')] : []),
                                ...modelMark(thread),
                                h.span.class(styles.age).attr('data-part', 'row-age').children(ageWords(thread)),
                              ),
                            ]),
                        rowTools(thread, rowKey),
                      ]),
                ),
              ...treeLines(through),
              // Its running subagents are the opened list's head (owner 2026-12-17): a closed chevron draws no child at all. A
              // sub-thread's chevron opens its own the same way (owner 2026-12-17: it flipped and drew nothing).
              ...(isExpanded(thread.id) && (parent === undefined || childCount(thread.id) > 0) ? rowChildren(thread.id, rowKey) : []),
            )
        )
      }

      const hitRow = (hit: ThreadSearchHit, place: number) => {
        const at = hit.message === undefined ? {} : { message: hit.message }
        return h.li
          .key(hit.thread.id)
          .style({ '--at': String(place) })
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
                      ...at,
                    })
                  : ThreadListMessage.Selected({ threadId: hit.thread.id, title: hit.thread.title, newTab: false, ...at })
              })
              .on('pointerdown', pointer =>
                pointer.button === 1
                  ? ThreadListMessage.Selected({ threadId: hit.thread.id, title: hit.thread.title, newTab: true, background: true, ...at })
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
                          ...at,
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
      }

      /** The section a row sits in, by `threads.counts`' rules, with the live state a run moved it to since. */
      const sectionOf = (thread: Thread): Section => {
        const standing = model.painted ? 'child' : standingOf(model, thread, belowRows)
        if (standing !== 'child') return standing
        return sectionIn(places, placedBelow ?? belowRows, {
          id: thread.id,
          archived: thread.archivedAt !== null,
          facts: places.facts[thread.id] ?? unreadPlacement(places, thread),
        })
      }

      /** The subagents drawn under a row while it is opened (`isExpanded`): running first, then the latest, `web.subagentsShown` of them. */
      const expandedChildren = (thread: Thread) => (isExpanded(thread.id) ? shownOf(thread.id) : [])
      const hidesChildren = (thread: Thread) =>
        isExpanded(thread.id) &&
        (visibleOf(thread.id).length > shownOf(thread.id).length ||
          (model.finishedShown.includes(thread.id) && (model.childPages[thread.id]?.next ?? null) !== null))
      /** Whether an opened row's count is a guess: its first subagent page is still read, and the count names more than is loaded. */
      const countUnsure = (threadId: string) =>
        readsChildren.has(threadId) && places.childPages[threadId] === undefined && childCount(threadId) > childrenOf(threadId).length
      /**
       * Whether an opened row draws its "N finished" line. The line is there from the start, in the same place: while the
       * count is unsure (`countUnsure`) it reads "Finished" with no number, and the number comes when the page lands (owner
       * 2026-12-20: "Show 51 finished", then 49 a second later). The loading placeholder keeps it away (`openedTree`).
       */
      const holdsFinished = (thread: Thread) =>
        isExpanded(thread.id) &&
        narrows(thread.id) &&
        (finishedCount(thread.id) > 0 || places.branches[thread.id]?.finished === true) &&
        !onlyFinished(thread.id)
      /**
       * Whether an opened row draws the placeholder lines of its first subagent page: only when the person opened it and
       * nothing is known yet (no subagent loaded, none drawn under it). A row that opened by itself because it runs keeps its
       * drawn subagents still while its page is read (owner 2026-12-28: the placeholder kept appearing in different places).
       */
      const loadsFirstPage = (thread: Thread) =>
        model.expandedParents.includes(thread.id) &&
        childrenOf(thread.id).length === 0 &&
        drawnByItem(thread.id).size === 0 &&
        isExpanded(thread.id) &&
        places.childPages[thread.id] === undefined &&
        childCount(thread.id) > 0 &&
        (model.childReads[thread.id] === undefined || model.childReads[thread.id]?.loading === true)

      /** Opens or folds the subagents an opened row holds back: the ones waiting on their own, or its finished ones. */
      const heldChildren = (thread: Thread, at: number, depth: number, rowKey: string, through: ReadonlyArray<number>, held: 'waiting' | 'finished') => {
        const open = (held === 'waiting' ? model.waitingShown : model.finishedShown).includes(thread.id)
        const { inLine, waiting } = waitingCount(thread.id)
        const alone = inLine + waiting > 0 && resumeByThemselves(thread.id) ? [inLine + waiting === 1 ? 'resumes by itself' : 'resume by themselves'] : []
        const words =
          held === 'waiting'
            ? [workWords({ working: 0, inLine, waiting }) || '0 waiting', ...alone].join(' · ')
            : countUnsure(thread.id)
              ? 'Finished'
              : `${finishedCount(thread.id)} finished`
        const toggled = held === 'waiting' ? ThreadListMessage.ToggledWaitingChildren : ThreadListMessage.ToggledFinishedChildren
        return h.li
          .key(`${held}-${rowKey}`)
          .class(classes(styles.nested, styles.elbow))
          .style({ '--at': String(at), '--tree-depth': String(depth + 1) })
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(styles.childrenMore, phoneTargets))
              .attr(`data-row-children-${held}`, thread.id)
              .attr('aria-expanded', open ? 'true' : 'false')
              .on('click', toggled({ threadId: thread.id }))
              .children(h.span.class(classes(iconMasks.chevron, open ? styles.chevronDown : false)).attr('aria-hidden', 'true'), h.span.children(words)),
            ...treeLines(through),
          )
      }

      /** Show more under an opened row's last drawn subagent, while some are left. `depth`: the opened row's own. */
      const moreChildren = (thread: Thread, at: number, depth: number, rowKey: string, through: ReadonlyArray<number>) =>
        h.li
          .key(`more-${rowKey}`)
          .class(classes(styles.nested, styles.elbow))
          .style({ '--at': String(at), '--tree-depth': String(depth + 1) })
          .children(
            h.button
              .attr('type', 'button')
              .class(classes(styles.childrenMore, phoneTargets))
              .attr('data-row-children-more', thread.id)
              .attr('aria-busy', model.childPages[thread.id]?.loading === true ? 'true' : undefined)
              .on('click', ThreadListMessage.ShowMoreChildren({ threadId: thread.id }))
              .children('Show more'),
            ...treeLines(through),
          )

      /**
       * Placeholder lines under an opened row whose first subagent page is still read and that holds nothing yet (`loadsFirstPage`):
       * the height of its child rows. Only for a row the person opened, since a row that opened by itself keeps what it draws.
       */
      const loadingChildren = (thread: Thread, at: number, depth: number, rowKey: string, through: ReadonlyArray<number>) =>
        [0, 1, 2].slice(0, Math.min(3, Math.max(1, childCount(thread.id)))).map(index =>
          h.li
            .key(`loading-${rowKey}-${String(index)}`)
            .class(classes(rowClass, styles.row, styles.nested, largeIcon ? styles.rowLarge : model.dense ? false : styles.rowRegular))
            .style({ '--at': String(at), '--tree-depth': String(depth + 1) })
            .attr('data-row-children-loading', thread.id)
            .children(
              // The elbow and the tree line of a real nested row, so a placeholder reads as one of its rows.
              h.div.class(classes(styles.rowMain, styles.elbow, largeIcon ? styles.rowMainLarge : false)).children(
                index === 0
                  ? h.div
                      .class(classes(styles.line, styles.childLoading, styles.childLoadingWords))
                      .attr('role', 'status')
                      .children('Loading subagents…')
                  : h.div
                      .class(classes(styles.line, styles.childLoading))
                      .attr('aria-hidden', 'true')
                      .children(h.span.class(`${Ui.skeletonBar} ${Ui.skeletonWidths[index % Ui.skeletonWidths.length] ?? ''}`)),
              ),
              ...treeLines(through),
            ),
        )

      /** A failed first subagent read under its opened row: said in the row, with Try again. */
      const failedChildren = (thread: Thread, at: number, depth: number, rowKey: string, through: ReadonlyArray<number>, message: string) =>
        h.li
          .key(`failed-${rowKey}`)
          .class(classes(styles.nested, styles.elbow))
          .style({ '--at': String(at), '--tree-depth': String(depth + 1) })
          .attr('data-row-children-failed', thread.id)
          .children(
            h.div.class(styles.childFailed).children(
              h.span.class(classes(styles.childFailedWords, truncate)).attr('role', 'alert').children(`Could not read the subagents: ${message}`),
              h.button
                .attr('type', 'button')
                .class(classes(buttonClasses.secondarySm, phoneTargets))
                .attr('data-row-children-retry', thread.id)
                .on('click', ThreadListMessage.RetriedChildren({ threadId: thread.id }))
                .children('Try again'),
            ),
            ...treeLines(through),
          )

      type TreeEntry = {
        readonly thread: Thread
        readonly parent: string | undefined
        /** This row's key: the thread id, or `<thread id>@<row key of the row it is under>` in a list about projects. */
        readonly rowKey: string
        readonly depth: number
        /** The levels whose tree line goes on below this entry. */
        readonly through: ReadonlyArray<number>
        readonly line: 'row' | 'waiting' | 'finished' | 'more' | 'loading' | 'failed'
      }
      /**
       * A row, then (opened) the subagents it delegated to, each with its own opened ones, one step further in per level,
       * and Show more after a level that holds some back. The level's line goes on past every block (a subagent with all
       * its own, or one line) but the last.
       */
      const openedTree = (thread: Thread, parent?: string, depth = 0, under?: string): ReadonlyArray<TreeEntry> => {
        const rowKey = makeRowKey(thread.id, aboutProjects(model) ? under : undefined)
        const children = expandedChildren(thread)
        // The ones at work, asking for the person or failed first, then the waiting and the finished ones behind their lines.
        const running = children.filter(child => stillDrawn(child.id) && !rests(child.id))
        const waiting = children.filter(child => rests(child.id))
        const waits = isExpanded(thread.id) && (places.branches[thread.id]?.waiting || workWords({ working: 0, ...waitingCount(thread.id) }) !== '')
        const finished = children.filter(child => !stillDrawn(child.id))
        const more = hidesChildren(thread)
        const read = model.childReads[thread.id]
        const failed = isExpanded(thread.id) && read !== undefined && read.error !== ''
        const loading = !failed && loadsFirstPage(thread)
        const holds = holdsFinished(thread) && !loading
        const held = (line: 'waiting' | 'finished' | 'more' | 'loading' | 'failed'): ReadonlyArray<TreeEntry> => [
          { thread, parent, rowKey, depth, through: [], line },
        ]
        const blocks = [
          ...running.map(child => openedTree(child, thread.id, depth + 1, rowKey)),
          ...(waits ? [held('waiting')] : []),
          ...waiting.map(child => openedTree(child, thread.id, depth + 1, rowKey)),
          ...(holds ? [held('finished')] : []),
          ...finished.map(child => openedTree(child, thread.id, depth + 1, rowKey)),
          ...(more ? [held('more')] : []),
          ...(failed ? [held('failed')] : loading ? [held('loading')] : []),
        ]
        return [
          { thread, parent, rowKey, depth, through: [], line: 'row' },
          ...blocks.flatMap((block, index) =>
            index === blocks.length - 1 ? block : block.map(entry => ({ ...entry, through: [...entry.through, depth + 1] })),
          ),
        ]
      }

      const withChildren = (thread: Thread, at: number) =>
        openedTree(thread).flatMap(entry => {
          if (entry.line === 'more') return [moreChildren(entry.thread, at, entry.depth, entry.rowKey, entry.through)]
          if (entry.line === 'waiting' || entry.line === 'finished')
            return [heldChildren(entry.thread, at, entry.depth, entry.rowKey, entry.through, entry.line)]
          if (entry.line === 'loading') return loadingChildren(entry.thread, at, entry.depth, entry.rowKey, entry.through)
          if (entry.line === 'failed')
            return [failedChildren(entry.thread, at, entry.depth, entry.rowKey, entry.through, model.childReads[entry.thread.id]?.error ?? '')]
          return [row(entry.thread, entry.parent, entry.rowKey, at, entry.depth, entry.through)]
        })

      /**
       * A group's threads in the order it draws them: the ones a run works on first. Every row of the Active section is
       * active, also one whose turn began before this page read `agent.events`, so that section is in the stable order alone,
       * and so is Waiting: its rows keep their place while they wait.
       */
      const inOrder = (threads: ReadonlyArray<Thread>, section?: Section) => {
        if (section === 'active' || section === 'waiting') return ThreadRow.orderActive(threads, resolvedSort, naming)
        const ordered = activeFirst(threads, places.activity, resolvedSort, naming)
        if (resolvedSort !== 'needs-you') return ordered
        // Needs you first: a stable partition of what works first, so the rows waiting on the person or failed lead
        // the working ones.
        const waiting = (thread: Thread) => {
          const at = sectionOf(thread)
          return at === 'needs-you' || at === 'failed'
        }
        return [...ordered.filter(waiting), ...ordered.filter(thread => !waiting(thread))]
      }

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
                  h.span.class(classes(iconMasks.chevron, open ? styles.chevronDown : false)).attr('aria-hidden', 'true'),
                ),
              ...(archivable.length === 0 || (quietHead && !open)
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
            ...(open
              ? [h.ul.class(classes(styles.threads, risen)).children(...threads.map((thread, at) => row(thread, undefined, makeRowKey(thread.id), at)))]
              : []),
          )
      }

      const extraLists = (threads: ReadonlyArray<Thread>, nested: ReadonlySet<string>) => {
        const orphans = new Map<string, Array<Thread>>()
        for (const thread of threads)
          if (placeOf(thread) === 'orphan') {
            const parent = places.facts[thread.id]?.parent ?? ''
            if (nested.has(parent)) continue
            orphans.set(parent, [...(orphans.get(parent) ?? []), thread])
          }
        const drafts = threads.filter(thread => placeOf(thread) === 'draft')
        return [
          ...[...orphans].map(([parent, children]) => ({
            key: `parent:${parent}`,
            title: titles.get(parent) || `Parent thread ${parent.slice(0, 8)}`,
            threads: children,
          })),
          ...(drafts.length === 0 ? [] : [{ key: 'drafts', title: 'Empty drafts', threads: drafts }]),
        ]
      }

      /** Whether a state group is folded: every group starts open, a press on its header flips it. */
      const groupCollapsed = (key: StateGroup) => (quietHead && key !== 'pinned' ? false : model.collapsed.includes(`section:${key}`))

      /** The rows a state group draws, in its own order: Running in the stable order its runs started in. */
      const groupRows = (key: StateGroup, threads: ReadonlyArray<Thread>) =>
        inOrder(threads, key === 'running' ? 'active' : key === 'waiting' ? 'waiting' : undefined)

      /** Whether Earlier's Done sub-category is folded: it starts open, a press on its header flips it. */
      const doneCollapsed = () => (quietHead ? false : model.collapsed.includes('section:earlier-done'))

      /**
       * Earlier's two parts (owner 2026-12-22): the finished rows, then a Done sub-category with the rows marked done or
       * settled, so the one Earlier group (owner 2026-12-11) still tells the two apart at a glance.
       */
      const earlierParts = (threads: ReadonlyArray<Thread>) => {
        const rows = groupRows('earlier', threads)
        return { finished: rows.filter(thread => sectionOf(thread) !== 'done'), done: rows.filter(thread => sectionOf(thread) === 'done') }
      }

      /** The rows a state group lets the keyboard walk: Earlier's Done rows only while its sub-category is open. */
      const walkedRows = (key: StateGroup, threads: ReadonlyArray<Thread>) => {
        if (key !== 'earlier') return groupRows(key, threads)
        const { finished, done } = earlierParts(threads)
        return doneCollapsed() ? finished : [...finished, ...done]
      }

      /** Earlier's Done sub-category header: drawn like Pinned and Earlier, under the finished rows; it folds the done ones. */
      const doneHeader = (count: number, at: number) => {
        const collapsed = doneCollapsed()
        return h.li
          .key('section:earlier-done')
          .attr('data-subsection', 'done')
          .style({ '--at': String(at) })
          .children(
            h.button
              .attr('type', 'button')
              .attr('id', domId('section-earlier-done'))
              .class(classes(rowClass, styles.groupHeader, styles.sectionHeader))
              .attr('aria-expanded', collapsed ? 'false' : 'true')
              .on('click', ThreadListMessage.ToggledProject({ project: 'section:earlier-done' }))
              .children(
                h.span.class(classes(styles.sectionTitle, truncate)).children('Done'),
                h.span.class(styles.groupCount).attr('data-part', 'subsection-count').children(String(count)),
                h.span.class(classes(iconMasks.chevron, styles.foldChevron, collapsed ? false : styles.chevronDown)).attr('aria-hidden', 'true'),
              ),
          )
      }

      /** A state group's rows as drawn: Earlier's finished rows, then its Done sub-category. */
      const groupItems = (key: StateGroup, threads: ReadonlyArray<Thread>) => {
        if (key !== 'earlier') return groupRows(key, threads).flatMap(withChildren)
        const { finished, done } = earlierParts(threads)
        // Under the quiet head nothing folds and no heading stands between the rows: Done joins Earlier's one list.
        if (quietHead) return [...finished, ...done].flatMap(withChildren)
        return [
          ...finished.flatMap(withChildren),
          ...(done.length === 0
            ? []
            : [
                doneHeader(done.length, finished.length + done.length),
                ...(doneCollapsed() ? [] : done.flatMap((thread, at) => withChildren(thread, finished.length + at))),
              ]),
        ]
      }

      const searchActive = model.query.trim() !== ''
      /** Whether the rows draw as the board: Display's Layout, and not while a search replaces them with its hits. */
      const boardDrawn = model.layout === 'board' && !searchActive
      // By folder a row is carried into a folder, as a card is on the board. A finger's long press stays the row's menu.
      const foldersCarry = readGroup(model) === 'folder' && !searchActive && !model.selecting && !phoneScreen() && offersFolders()
      /** The phone landing's short list and board columns read down from the top. */
      const risen = !model.compact && !boardDrawn && styles.risen

      /** A state group: its title and what its header counts, then its rows; the header folds it. */
      const stateSection = (key: StateGroup, title: string, threads: ReadonlyArray<Thread>, counted: string) => {
        // Under the quiet head every state group but Pinned draws no heading and never folds; its list names the group.
        const headingless = quietHead && key !== 'pinned'
        const collapsed = headingless ? false : groupCollapsed(key)
        return h.li
          .key(`section:${key}`)
          .ref(sectionRef(key))
          .class(styles.group)
          .attr('data-section', key)
          .children(
            ...(headingless
              ? []
              : [
                  h.button
                    .attr('type', 'button')
                    .attr('id', domId(`section-${key}`))
                    .ref(sectionHeaderRef(key))
                    .class(classes(rowClass, styles.groupHeader, styles.sectionHeader))
                    .attr('aria-expanded', collapsed ? 'false' : 'true')
                    .attr('aria-controls', domId(`section-rows-${key}`))
                    .on('click', ThreadListMessage.ToggledProject({ project: `section:${key}` }))
                    .children(
                      h.span.class(classes(styles.sectionTitle, truncate)).children(title),
                      // Earlier is the rest: only the groups that ask for attention count their rows (the design's).
                      // Before the facts are read only Pinned keeps its count: a pin rarely changes, what waits or runs does.
                      ...(key === 'earlier' || (!model.painted && key !== 'pinned')
                        ? []
                        : [h.span.class(styles.groupCount).attr('data-part', 'section-count').children(counted)]),
                      h.span.class(classes(iconMasks.chevron, styles.foldChevron, collapsed ? false : styles.chevronDown)).attr('aria-hidden', 'true'),
                    ),
                ]),
            ...(collapsed
              ? []
              : [
                  h.ul
                    .attr('id', domId(`section-rows-${key}`))
                    .attr('aria-label', headingless ? title : undefined)
                    .class(classes(styles.threads, risen))
                    .children(...groupItems(key, threads)),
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
        const header = h.button
          .attr('type', 'button')
          .attr('id', domId(`project-${key}`))
          .class(styles.groupHeader)
          .attr('aria-expanded', group.collapsed ? 'false' : 'true')
          .attr('aria-controls', domId(`project-rows-${key}`))
          .on('click', ThreadListMessage.ToggledProject({ project: group.key }))
          .children(
            group.key === ''
              ? h.span.class(classes(iconMasks.folder, styles.groupIcon)).attr('aria-hidden', 'true')
              : ProjectMark.draw(h, { name: ThreadRow.projectLabel(group.key), icon: model.icons[group.key] }),
            h.span
              .class(classes(styles.groupLabel, truncate))
              .attr('data-tip', group.key === '' ? undefined : group.key)
              .children(group.label),
            h.span.class(classes(iconMasks.chevron, styles.foldChevron, group.collapsed ? false : styles.chevronDown)).attr('aria-hidden', 'true'),
          )
        return h.li
          .key(`project:${group.key}`)
          .class(styles.group)
          .attr('data-project', key)
          .children(
            h.div
              .class(classes(rowClass, styles.projectHead))
              .children(group.key === '' ? header : header.draggable(projectDragData({ paths: [group.key] }), projectDragSource), projectActions(group)),
            ...(group.collapsed
              ? []
              : [
                  h.ul
                    .attr('id', domId(`project-rows-${key}`))
                    .class(classes(styles.threads, risen))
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
                .attr('id', domId(`host-${host === '' ? 'here' : host}`))
                .class(styles.groupHeader)
                .attr('aria-expanded', group.collapsed ? 'false' : 'true')
                .attr('aria-controls', domId(`host-rows-${host === '' ? 'here' : host}`))
                .on('click', ThreadListMessage.ToggledProject({ project: group.key }))
                .children(
                  h.span.class(classes(iconMasks.monitor, styles.groupIcon)).attr('aria-hidden', 'true'),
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
                  h.span.class(classes(iconMasks.chevron, styles.foldChevron, group.collapsed ? false : styles.chevronDown)).attr('aria-hidden', 'true'),
                ),
            ),
            ...(group.collapsed
              ? []
              : [
                  h.ul
                    .attr('id', domId(`host-rows-${host === '' ? 'here' : host}`))
                    .class(classes(styles.threads, risen))
                    .children(...inOrder(group.threads).flatMap(withChildren)),
                ]),
          )
      }

      /**
       * One creator's group (multiplayer M77): their face, or the people mark while it is unknown, their name (Me for the
       * reader), their rows. The key is the creator's, so a fold outlives a name read later.
       */
      const creatorSection = (group: ThreadProjectGroup) => {
        const key = group.key.slice('by:'.length)
        const ref = ListScope.creatorRef(key, viewer.installation)
        const known = ref.installation === null ? model.creatorFaces[ref.id] : undefined
        const face = known === undefined || (known.kind === 'agent' && known.agent == null) ? undefined : known
        return h.li
          .key(group.key)
          .class(styles.group)
          .attr('data-started-by', key)
          .children(
            h.div.class(classes(rowClass, styles.projectHead)).children(
              h.button
                .attr('type', 'button')
                .attr('id', domId(`creator-${key}`))
                .class(styles.groupHeader)
                .attr('aria-expanded', group.collapsed ? 'false' : 'true')
                .attr('aria-controls', domId(`creator-rows-${key}`))
                .on('click', ThreadListMessage.ToggledProject({ project: group.key }))
                .children(
                  face === undefined
                    ? h.span.class(classes(iconMasks.users, styles.groupIcon)).attr('aria-hidden', 'true')
                    : creatorFace(h, face, model.creatorPictures, {
                        participant: ref.id,
                        named: undefined,
                        mine: ref.installation === null && Option.contains(viewer.participant, ref.id),
                      }),
                  h.span.class(classes(styles.groupLabel, truncate)).children(group.label),
                  h.span.class(classes(iconMasks.chevron, styles.foldChevron, group.collapsed ? false : styles.chevronDown)).attr('aria-hidden', 'true'),
                ),
            ),
            ...(group.collapsed
              ? []
              : [
                  h.ul
                    .attr('id', domId(`creator-rows-${key}`))
                    .class(classes(styles.threads, risen))
                    .children(...inOrder(group.threads).flatMap(withChildren)),
                ]),
          )
      }

      /** What is being carried over the folders, and whether a place takes it. */
      const folderCarry: FolderCarry | null =
        model.draggingFolder !== ''
          ? { _tag: 'Folder', folder: model.draggingFolder }
          : model.dragging !== ''
            ? { _tag: 'Thread', thread: model.dragging }
            : null

      /** A folder's header while its name is typed: the header's own box, so nothing moves (Finder, VS Code). */
      const folderNameField = (folder: ThreadFolder, name: string) =>
        h.div.class(styles.folderField).children(
          h.span.class(classes(iconMasks.folder, styles.groupIcon)).attr('aria-hidden', 'true'),
          h.span.class(styles.renameSlot).children(
            h.span.class(styles.renameGhost).attr('aria-hidden', 'true').children(folder.name),
            h.input
              .attr('id', domId(`rename-folder-${folder.id}`))
              .class(styles.rename)
              .attr('type', 'text')
              .attr('maxlength', String(maxFolderName))
              .value(name)
              .attr('aria-label', `Rename the folder ${folder.name}`)
              .onMount(selectAllMount)
              .on('input', ({ value }) => ThreadListMessage.TypedFolderName({ value }))
              .on('blur', () => ThreadListMessage.CommittedFolderName())
              .on(
                'keydown',
                ({ key }) =>
                  key === 'Enter' ? ThreadListMessage.CommittedFolderName() : key === 'Escape' ? ThreadListMessage.CancelledFolderName() : undefined,
                { preventDefault: true },
              ),
          ),
          h.span.class(srOnly).children('Enter to save, Escape to cancel'),
        )

      /** A folder header's `+` (a new thread that goes into it) and its `⋯`. */
      const folderActions = (folder: ThreadFolder) =>
        h.span.class(styles.projectActions).children(
          !!model.startsThreads &&
            h.button
              .attr('type', 'button')
              .class(styles.rowIcon)
              .attr('data-folder-new', folder.id)
              .attr('aria-label', `New thread in ${folder.name}`)
              .attr('data-tip', `New thread in ${folder.name}`)
              .on('click', ThreadListMessage.StartedInFolder({ folder: folder.id }))
              .children(h.span.class(iconMasks.compose).attr('aria-hidden', 'true')),
          MenuTrigger(h, {
            element: h.button
              .attr('type', 'button')
              .attr('id', domId(`folder-actions-${folder.id}`))
              .class(styles.rowIcon)
              .attr('data-folder-actions', folder.id)
              .attr('aria-label', `Folder actions for ${folder.name}`)
              .attr('data-tip', 'Folder actions'),
            props: { open: model.folderMenu === folder.id, popupId: domId('thread-folder-menu') },
            onPress: ThreadListMessage.ToggledFolderMenu({ folder: folder.id }),
          }).children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
        )

      /**
       * One folder: its header, indented by how deep it is, and the threads directly in it. The header takes what is dropped
       * on it and can be carried itself, with all it holds. No folder is the last group, and says it is the top level while
       * something that is in a folder is carried.
       */
      const folderSection = (group: FolderGroup, at: number) => {
        const { folder } = group
        const id = folder === null ? 'none' : folder.id
        const takes = folderCarry !== null && FolderTree.takes(model, folderCarry, folder?.id ?? null)
        const renaming = folder !== null && model.renamingFolder?.folder === folder.id ? model.renamingFolder : null
        const toggle = h.button
          .attr('type', 'button')
          .attr('id', domId(`folder-${id}`))
          .ref(folderHeaderRef(id))
          .class(styles.groupHeader)
          .attr('aria-expanded', group.collapsed ? 'false' : 'true')
          .attr('aria-controls', domId(`folder-rows-${id}`))
          .on('click', ThreadListMessage.ToggledProject({ project: group.key }))
          .children(
            h.span.class(classes(folder === null ? iconMasks.rows : iconMasks.folder, styles.groupIcon)).attr('aria-hidden', 'true'),
            h.span
              .class(classes(styles.groupLabel, truncate))
              .attr('data-tip', folder === null ? undefined : folder.path)
              .children(folder === null && takes ? 'Move to top level' : group.label),
            // Folded, the header stands for every thread inside it, its folders' included.
            ...(group.collapsed && group.held > 0 ? [h.span.class(styles.groupCount).attr('data-part', 'folder-count').children(String(group.held))] : []),
            h.span.class(classes(iconMasks.chevron, styles.foldChevron, group.collapsed ? false : styles.chevronDown)).attr('aria-hidden', 'true'),
          )
        const header =
          folder === null || !foldersCarry
            ? toggle
            : toggle
                .draggable({ [folderDragType]: folder.id }, { effectAllowed: 'move' })
                .on('dragstart', () => ThreadListMessage.DraggedFolder({ folder: folder.id }))
                .on('dragend', () => ThreadListMessage.Dropped())
        return h.li
          .key(group.key)
          .class(styles.group)
          .attr('data-folder', id)
          .style({ '--at': String(at), '--folder-depth': String(group.depth) })
          .children(
            h.div
              .class(classes(rowClass, styles.projectHead, styles.folderIndent, styles.folderHead))
              .attr('data-part', 'folder-head')
              .attr('data-drop', folderCarry === null ? undefined : takes ? 'true' : 'false')
              .dropTarget({ accepts: takes ? [dragType, folderDragType] : [], dropEffect: 'move' })
              .on('drop', ({ data }) => {
                const carried = data[folderDragType]
                return carried === undefined
                  ? ThreadListMessage.MovedThreadTo({ threadId: data[dragType] ?? '', folder: folder?.id ?? null })
                  : ThreadListMessage.MovedFolderTo({ folder: carried, parent: folder?.id ?? null })
              })
              .children(
                ...(folder !== null && renaming !== null ? [folderNameField(folder, renaming.name)] : [header, folder !== null && folderActions(folder)]),
              ),
            ...(renaming !== null && renaming.name.trim() === ''
              ? [
                  h.span
                    .attr('id', domId(`rename-folder-empty-${id}`))
                    .class(inlineError)
                    .attr('role', 'alert')
                    .children('A folder needs a name.'),
                ]
              : []),
            ...(group.collapsed || group.threads.length === 0
              ? []
              : [
                  h.ul
                    .attr('id', domId(`folder-rows-${id}`))
                    .class(classes(styles.threads, styles.folderIndent, risen))
                    .children(...inOrder(group.threads).flatMap(withChildren)),
                ]),
          )
      }

      /** The folders' last line, where the next one is made: it is also what an empty grouping offers first. */
      const newFolderLine = (at: number) =>
        h.li
          .key('new-folder')
          .style({ '--at': String(at) })
          .children(
            h.button
              .attr('type', 'button')
              .attr('id', domId('new-folder'))
              .class(classes(styles.groupHeader, styles.newFolder))
              .on('click', ThreadListMessage.AskedFolder({ parent: null, threadId: '' }))
              .children(
                h.span.class(classes(iconMasks.folderPlus, styles.groupIcon)).attr('aria-hidden', 'true'),
                h.span.class(classes(styles.groupLabel, truncate)).children('New folder'),
              ),
          )

      /** One menu for every folder's `⋯`: a folder inside it, its name, where it goes, and its end. */
      const folderMenu = () => {
        const folder = model.folders.find(each => each.id === model.folderMenu)
        const moves =
          folder === undefined
            ? []
            : FolderTree.destinations(model, { _tag: 'Folder', folder: folder.id }).map(
                each => ({ value: moveValue(each.folder), label: each.label, icon: each.folder === null ? 'rows' : 'folder' }) satisfies RowMenuEntry,
              )
        const inside: RowMenuEntry = { value: 'inside', label: 'New folder inside', icon: 'folderPlus' }
        const rename: RowMenuEntry = { value: 'rename', label: 'Rename', icon: 'pencil' }
        const move: RowMenuEntry = { value: 'move', label: 'Move to', icon: 'folder' }
        const remove: RowMenuEntry = { value: 'delete', label: 'Delete…', icon: 'close' }
        const pick = (value: string) => {
          if (folder === undefined) return undefined
          if (value.startsWith('folder:')) return ThreadListMessage.MovedFolderTo({ folder: folder.id, parent: value.slice('folder:'.length) || null })
          if (value === inside.value) return ThreadListMessage.AskedFolder({ parent: folder.id, threadId: '' })
          if (value === rename.value) return ThreadListMessage.BeganFolderRename({ folder: folder.id })
          return value === remove.value ? ThreadListMessage.RemovedFolder({ folder: folder.id }) : undefined
        }
        const events = {
          Picked: ({ value }: { readonly value: string }) => pick(value),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
        }
        const words = (item: RowMenuEntry) => [
          h.span.class(iconMasks[item.icon]).attr('aria-hidden', 'true'),
          h.span.class(classes(styles.menuLabel, truncate)).children(item.label),
        ]
        const entry = (menu: RowMenuParts, item: RowMenuEntry) =>
          menu
            .item({ element: h.div, value: item.value })
            .class(styles.menuEntry)
            .attr('data-folder-menu-item', item.value)
            .children(...words(item))
        const moveMenu = (menu: RowMenuParts) =>
          Menu(h, {
            key: 'folder-menu-move',
            props: { open: model.folderSubmenu, items: moves.map(each => ({ value: each.value, label: each.label })), parentItem: move.value },
            onEmit: {
              ...events,
              RequestedOpen: () => ThreadListMessage.ToggledFolderSubmenu({ open: true }),
              RequestedClose: () => ThreadListMessage.ToggledFolderSubmenu({ open: false }),
            },
            view: (sub: RowMenuParts) =>
              h.div.children(
                menu
                  .item({ element: sub.submenuTrigger(h.div), value: move.value })
                  .class(styles.menuEntry)
                  .attr('data-folder-menu-item', move.value)
                  .children(...words(move), h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
                sub
                  .positioner(h.div.class(styles.menuPositioner))
                  .children(sub.popup(h.div.class(classes(styles.menuPopup, popupHeight, menuSheet))).children(...moves.map(each => entry(sub, each)))),
              ),
          })
        const items = [inside, rename, ...(moves.length === 0 ? [] : [move]), remove]
        return Menu(h, {
          key: 'folder-menu',
          props: {
            open: folder !== undefined,
            id: domId('thread-folder-menu'),
            triggerId: folder === undefined ? null : domId(`folder-actions-${folder.id}`),
            items: folder === undefined ? [] : items.map(each => ({ value: each.value, label: each.label })),
            side: 'bottom',
            align: 'end',
          },
          onEmit: { ...events, RequestedOpen: () => undefined, RequestedClose: () => ThreadListMessage.ClosedFolderMenu() },
          view: (menu: RowMenuParts) =>
            menu.positioner(h.div.class(styles.menuPositioner)).children(
              menu
                .popup(h.div.class(classes(styles.menuPopup, popupHeight, menuSheet)))
                .attr('aria-label', folder === undefined ? 'Folder actions' : `Actions for the folder ${folder.name}`)
                .children(
                  ...(folder === undefined
                    ? []
                    : [
                        entry(menu, inside),
                        entry(menu, rename),
                        ...(moves.length === 0 ? [] : [moveMenu(menu)]),
                        menu.separator(h.div.class(styles.menuSeparator)),
                        entry(menu, remove),
                      ]),
                ),
            ),
        })
      }

      /** The person's folders with `rows` in them: what the folder grouping draws. */
      const folderGroupsOf = (rows: ReadonlyArray<Thread>): ReadonlyArray<FolderGroup> =>
        FolderTree.groups({
          folders: model.folders,
          placements: model.placements,
          threads: rows,
          collapsed: model.collapsed,
          carrying: folderCarry !== null,
          order: each => ThreadRow.orderThreads(each, resolvedSort, naming),
        })

      /** The groups a project, machine or creator grouping draws `rows` under; none for the state sections or a plain list. */
      const groupsOf = (rows: ReadonlyArray<Thread>): ReadonlyArray<ThreadProjectGroup> => {
        if (readGroup(model) === 'state' || readGroup(model) === 'none' || readGroup(model) === 'folder') return []
        if (readGroup(model) === 'host') return ThreadRow.hostGroups(rows, model.collapsed, resolvedSort, naming)
        if (readGroup(model) === 'creator') return ThreadRow.creatorGroups(rows, model.collapsed, resolvedSort, naming)
        return ThreadRow.projectGroups(
          rows,
          model.collapsed,
          resolvedSort,
          // Known folders without a thread yet keep their header (and its +) on the plain list only.
          model.filter === '' && model.project === '' && model.by === ''
            ? model.known.filter(path => model.layoutProjects === null || model.layoutProjects.includes(path))
            : [],
          naming,
          {
            usedAt: model.projectsUsedAt,
            works: thread => sectionOf(thread) === 'active',
            needsYou: thread => sectionOf(thread) === 'needs-you' || sectionOf(thread) === 'failed',
          },
        )
      }

      /** The state groups before the first reads answered: each row where it stands (`standingOf`). */
      const firstSections = (rows: ReadonlyArray<Thread>, countOf: (sections: ReadonlyArray<Section>, inside: number) => number) => {
        if (readGroup(model) !== 'state') return []
        const standing = new Map(rows.map(thread => [thread.id, standingOf(model, thread, belowRows)]))
        return stateGroups.flatMap(group => {
          const inside = rows.filter(thread => group.sections.some(section => section === standing.get(thread.id)))
          if (inside.length === 0) return []
          const count = countOf(group.sections, inside.length)
          return [{ key: group.key, title: group.title, inside, count, words: String(count), waits: false }]
        })
      }

      /** What the plain list draws: its sections or project groups, and the groups below them. */
      const listing = () => {
        // Show and Project read the rows' facts: the states DSH adds over the plain page, any of them, in any project picked.
        const threads = listedThreads(places).filter(thread => inScope(places, thread))
        const ordered = ThreadRow.orderThreads(threads, resolvedSort, naming).filter(thread => placeOf(thread) === 'row')
        // Every thread's count when the list shows every thread (DSH's \"Done 295\" over rows that are not loaded), else the
        // rows drawn: a search, a preset or a layout limited to its projects narrows them and whole counts are not theirs.
        const picked = ListScope.projects(model.project)
        const counted = model.filter === '' && picked.length <= 1 && (picked.length === 1 || model.layoutProjects === null) ? places.counts : null
        // `threads.counts` places every thread by the same rules (`thread-sections.ts`). Never below the rows drawn: a count
        // read a moment before a turn started must not hide the row it now holds.
        const countOf = (sections: ReadonlyArray<Section>, inside: number): number =>
          counted === null || sections.includes('archived')
            ? inside
            : Math.max(
                inside,
                sections.reduce((sum, section) => sum + (section === 'archived' ? 0 : counted.sections[section]), 0),
              )
        /** A subagent is under Running unless it needs the person; a thread of its own keeps its section. */
        const namedSection = (thread: Thread): Section => {
          const section = sectionOf(thread)
          return section === 'needs-you' || section === 'failed' || ancestorsOf.get(thread.id)?.length === 0 ? section : 'active'
        }
        // A parent already drawn in a tree has its own chevron. Earlier must not repeat it as an orphan heading.
        const nested = new Set(subagentIds)
        const pinned = new Set<string>()
        for (const root of [...ordered, ...subagentRows.map(entry => entry.thread)]) {
          const pin = sectionOf(root) === 'pinned'
          for (const entry of openedTree(root)) {
            if (entry.line !== 'row') continue
            nested.add(entry.thread.id)
            if (pin) pinned.add(entry.thread.id)
          }
        }
        const runningHeading = (inside: ReadonlyArray<Thread>, listed: number) =>
          RunningGroup.heading({
            rows: inside.length,
            listed,
            // An opened parent's page holds subagents the list also read for Running: each thread counts once.
            held: [...new Map(knownThreads(model).map(thread => [thread.id, thread])).values()]
              .filter(thread => inScope(model, thread))
              .map(thread => {
                const facts = model.facts[thread.id]
                return {
                  host: ThreadRow.hostOf(thread.id),
                  state: stateOf(thread.id),
                  inLine: facts !== undefined && standsInLine(facts),
                  pinned: pinned.has(thread.id),
                }
              }),
            counted: counted === null ? null : model.counts,
          })
        // The other groupings draw them among their rows; only the Running and Needs you filters name any there.
        const besides = readGroup(model) === 'state' ? [] : subagentRows.map(entry => entry.thread)
        return {
          sections: !model.painted
            ? firstSections(ordered, countOf)
            : stateGroups.flatMap(group => {
                const roots = ordered.filter(thread => !subagentIds.has(thread.id) && group.sections.includes(sectionOf(thread)))
                // A running subagent at any depth joins Active (owner 2026-12-20), or Needs you when it waits on the owner or stalled.
                const subagents = subagentRows.map(entry => entry.thread).filter(thread => group.sections.includes(namedSection(thread)))
                const inside = [...roots, ...subagents]
                const count = countOf(group.sections, roots.length) + subagents.length
                const heading = group.key === 'running' ? runningHeading(inside, count) : { count, words: String(count), waits: false }
                return heading.count === 0 ? [] : [{ key: group.key, title: group.title, inside, ...heading }]
              }),
          flat: readGroup(model) === 'none' ? ThreadRow.orderThreads([...ordered, ...besides], resolvedSort, naming) : [],
          groups: groupsOf([...threads.filter(thread => placeOf(thread) === 'row'), ...besides]),
          folders: readGroup(model) === 'folder' ? folderGroupsOf([...threads.filter(thread => placeOf(thread) === 'row'), ...besides]) : [],
          extras: extraLists(
            threads.filter(thread => !nested.has(thread.id)),
            nested,
          ),
        }
      }

      const listed = listing()
      /** Every drawn row's key, in the order the list draws it, folded groups left out: what J/K and the arrows walk. */
      const rowKeysIn = (threads: ReadonlyArray<Thread>) =>
        threads.flatMap(thread => openedTree(thread).flatMap(entry => (entry.line === 'row' ? [entry.rowKey] : [])))
      /** The rows a plain list walks, as before: `rowsIn`' own order, by thread id. */
      const rowIdsIn = (threads: ReadonlyArray<Thread>) =>
        inOrder(threads).flatMap(thread => openedTree(thread).flatMap(entry => (entry.line === 'row' ? [entry.rowKey] : [])))
      const order: ReadonlyArray<string> = searchActive
        ? model.hits.map(hit => hit.thread.id)
        : [
            ...(readGroup(model) === 'state'
              ? listed.sections
                  .filter(entry => !groupCollapsed(entry.key))
                  .flatMap(entry => {
                    const rows = walkedRows(entry.key, entry.inside)
                    return aboutProjects(model)
                      ? rows.flatMap(thread => rowKeysIn([thread]))
                      : rows.flatMap(thread => [makeRowKey(thread.id), ...expandedChildren(thread).map(child => makeRowKey(child.id))])
                  })
              : readGroup(model) === 'none'
                ? aboutProjects(model)
                  ? rowKeysIn(inOrder(listed.flat))
                  : rowIdsIn(listed.flat)
                : (readGroup(model) === 'folder' ? listed.folders : listed.groups)
                    .filter(group => !group.collapsed)
                    .flatMap(group => (aboutProjects(model) ? rowKeysIn(inOrder(group.threads)) : rowIdsIn(group.threads)))),
            ...listed.extras
              .filter(extra => model.collapsed.includes(`extra:${extra.key}`))
              .flatMap(extra => extra.threads.map(thread => makeRowKey(thread.id))),
          ]
      // The dock's list is what Alt+↑/↓ walk (`page.thread.next`); the phone landing's short list is not.
      if (!model.compact) threadOrderChannel.publish(searchActive ? order : [...new Set(order.map(threadIdOfRowKey))])
      // One pin concept: every known row's pin reaches the shell, which keeps its open thread tabs on the same state.
      threadPinsChannel.publish(
        Object.fromEntries(
          model.threads.flatMap(thread => {
            const facts = model.facts[thread.id]
            return facts === undefined ? [] : [[thread.id, facts.pinned] as const]
          }),
        ),
      )
      const activeRowKey =
        !searchActive && threadIdOfRowKey(model.opened) === model.activeThreadId && order.includes(model.opened)
          ? model.opened
          : order.find(key => (searchActive ? key : threadIdOfRowKey(key)) === model.activeThreadId)
      const rover = ListKeys.rovingRow(order, model.cursor, activeRowKey) ?? ''
      /** Right expands a row's subagent threads (then steps into the first), Left folds them or goes back to the parent. */
      const treeMove = (thread: Thread, rowKey: string, key: string) => {
        if (key !== 'ArrowRight' && key !== 'ArrowLeft') return undefined
        const children = visibleOf(thread.id)
        const expanded = isExpanded(thread.id) && !onlyFinished(thread.id)
        if (key === 'ArrowRight') {
          if (childCount(thread.id) === 0) return undefined
          if (!expanded) return ThreadListMessage.ToggledChildren({ threadId: thread.id })
          const first = children[0]?.id
          const firstKey = first === undefined ? undefined : makeRowKey(first, aboutProjects(model) ? rowKey : undefined)
          return firstKey !== undefined && order.includes(firstKey) ? ThreadListMessage.MovedCursor({ threadId: firstKey }) : undefined
        }
        if (expanded && childCount(thread.id) > 0) return ThreadListMessage.ToggledChildren({ threadId: thread.id })
        const at = rowKey.indexOf('@')
        if (at !== -1) {
          const parentRowKey = rowKey.slice(at + 1)
          return order.includes(parentRowKey) ? ThreadListMessage.MovedCursor({ threadId: parentRowKey }) : undefined
        }
        const parent = model.facts[thread.id]?.parent ?? null
        const parentRowKey = order.find(each => threadIdOfRowKey(each) === parent)
        return parentRowKey !== undefined && parent !== null ? ThreadListMessage.MovedCursor({ threadId: parentRowKey }) : undefined
      }
      // With Newest at the bottom the keys walk the rows as they are seen, from the lowest up.
      const drawnUp = model.bottom && !model.compact && !boardDrawn
      const cursorMove = (rowKey: string, key: string) => {
        const target = cursorTarget(drawnUp ? order.toReversed() : order, rowKey, key)
        return target === undefined || target === rowKey ? undefined : ThreadListMessage.MovedCursor({ threadId: target })
      }

      /** Whether the first reads answered: before that the list holds the sections' place (`stateUnread`). */
      const firstReads = readGroup(model) === 'state' && !model.painted
      const stateUnread = firstReads && listed.sections.length === 0

      /**
       * The end of the rows, in the list and under the board alike (one page feeds every column): Show older where the last
       * page drew nothing the list shows, else the sentinel that reads the next page as it comes into view. The board's foot
       * stands under the columns whatever the lane shows, so it takes the button (`press`): a sentinel there would read every
       * page at once.
       */
      const pageTail = (mode: 'auto' | 'press' = 'auto') => {
        if (model.next === null || stateUnread) return []
        const edge = model.bottom && !model.compact ? 'start' : 'end'
        return mode === 'press' || firstReads || !model.lastPage.some(id => drawnRows(model).has(id))
          ? [
              // The last page drew nothing (its rows sit under a folded section or group): newest first, so the pages after it
              // would not either, and reaching the end must not read them one after another.
              h.li.key(`threads-older:${model.next}`).children(
                h.button
                  .attr('type', 'button')
                  .attr('id', domId('threads-older'))
                  .class(classes(styles.childrenMore, phoneTargets))
                  .attr('aria-busy', model.loadingMore ? 'true' : undefined)
                  .on('click', ThreadListMessage.ReachedEnd())
                  .children('Show older'),
              ),
            ]
          : [
              // Keyed by the cursor: each page mounts a fresh observer. The first page reads ahead two screens; a later
              // page's observer reads on by itself only while the end is really in view, until the person scrolls.
              h.li
                .key(`threads-more:${model.next}`)
                .attr('id', domId('threads-more'))
                .class(styles.sentinel)
                .attr('aria-hidden', 'true')
                .onMount(firstPageOnly(model) ? reachEnd(edge) : reachEndInView(edge))
                .children(h.span.children(model.slowMore ? 'Loading…' : ''), h.span.class(srOnly).children('Load more threads')),
            ]
      }

      /**
       * The board (`Display › Layout`, Linear's): the list's state groups as columns, each drawing the list's own rows, so
       * a card's title, mark, menu, keys and click are the row's — nothing is drawn twice. A card carried to another
       * column runs the one command that column stands for (`ThreadBoard.moveFor`); a column a run sets (`Running`,
       * `Waiting`, `Needs you`) takes none and says so while a card is carried.
       *
       * Two elements: the lane, and the foot under it for what a column cannot hold — the orphan and draft groups, and the
       * pages after this one, which one shared read feeds to every column.
       */
      const boardView = () => {
        const carried = model.dragging === '' ? undefined : knownThreads(model).find(thread => thread.id === model.dragging)
        const column = (key: StateGroup) => {
          const group = stateGroups.find(each => each.key === key)
          const title = group?.title ?? key
          const entry = listed.sections.find(each => each.key === key)
          const rows = entry?.inside ?? []
          const move = carried === undefined ? undefined : dropOf(model, carried, key)
          // What this column says about the card in hand: it takes it, it refuses it (and why), or nothing is carried.
          const stand = move === undefined ? 'idle' : move._tag === 'Move' ? 'accepts' : 'refused'
          // A column that takes the card says what the drop does, in the command's own word, whether it is empty or full: the
          // card is not always going to stay (a pinned thread that runs goes back to Running), so the word is the command's.
          // Both words stand in the header row, right of the count: nothing under it moves when a drag starts.
          const says = move === undefined ? '' : move._tag === 'Move' ? ThreadBoard.doing(move.command) : move.why
          return (
            h.section
              .key(key)
              .attr('id', `thread-board-column-${key}`)
              .attr('data-column', key)
              .class(boardLane.column)
              .attrs(boardLane.attributes({ carried: stand, computed: !ThreadBoard.settable(key) }))
              .attr('aria-label', `${title}, ${entry?.count ?? 0}`)
              // A column takes the drop its own command sets and, where it takes none, accepts nothing at all: the kit leaves
              // that drag alone, so the browser draws the no-drop cursor and no drop comes. `ThreadBoard.moveFor` is what the
              // columns read, and `DroppedOn` re-checks it if a drop lands anyway.
              .dropTarget({ accepts: stand === 'refused' ? [] : [dragType], dropEffect: 'move' })
              .on('drop', ({ data }) => ThreadListMessage.DroppedOn({ threadId: data[dragType] ?? '', to: key }))
              .children(
                h.div
                  .class(boardLane.columnHead)
                  .attr('data-part', 'column-head')
                  .children(
                    h.h3.class(boardLane.columnName).children(title),
                    h.span
                      .class(boardLane.count)
                      .attr('data-part', 'column-count')
                      .children(String(entry?.count ?? 0)),
                    ...(says === ''
                      ? []
                      : [
                          h.span
                            .class(boardLane.says)
                            .attr('data-part', move?._tag === 'Move' ? 'drop-doing' : 'drop-why')
                            .attr('role', 'status')
                            .children(says),
                        ]),
                  ),
                h.ul.class(boardLane.cards).children(
                  ...(rows.length === 0
                    ? [
                        // Nothing is known yet: the quiet skeleton holds the column's place, never "Nothing here".
                        firstReads
                          ? h.li
                              .key('reading')
                              .children(PanelParts.loading(h, { label: 'Reading what each thread is doing', rows: 2, marker: 'data-threads-loading' }))
                          : h.li
                              .key('nothing')
                              .class(boardLane.note)
                              .attr('data-part', 'column-note')
                              .children(stand === 'accepts' ? boardLane.dropping : 'Nothing here'),
                      ]
                    : groupItems(key, rows)),
                ),
              )
          )
        }
        const lane = h.div
          .attr('id', 'thread-board')
          .class(boardLane.lane)
          .attr('data-board', '')
          .attr('aria-label', 'Threads, as a board')
          .attr('aria-busy', firstReads ? 'true' : undefined)
          .children(...ThreadBoard.columnsOf({ archived: ListScope.showsArchived(model.filter) }).map(column))
        const extras = model.painted ? listed.extras.map(extra => extraGroup(extra.key, extra.title, extra.threads)) : []
        const tail = pageTail('press')
        if (extras.length === 0 && tail.length === 0) return [lane]
        return [
          lane,
          h.ul
            .attr('id', 'thread-board-foot')
            .class(boardLane.foot)
            .attr('role', 'list')
            .children(...extras, ...tail),
        ]
      }

      const listView = () => {
        if (searchActive)
          return model.hits.length === 0
            ? h.div.attr('id', domId('threads-empty-block')).children(
                h.p
                  .attr('id', domId('threads-empty'))
                  .class(styles.empty)
                  .children(model.searching ? 'Searching…' : 'No threads found.'),
                // The search found nothing: the one next action is to drop the query and see every thread again.
                ...(model.searching
                  ? []
                  : [
                      Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ClearedQuery() })
                        .attr('id', domId('threads-clear-search'))
                        .class(buttonClasses.primarySm)
                        .children('Clear search'),
                    ]),
              )
            : h.ul
                .attr('id', domId('threads'))
                .class(classes(styles.groups, risen))
                .attr('role', 'list')
                .attr('aria-label', 'Search results')
                .children(...model.hits.map(hitRow))
        // The filters keep no thread: said, with the way back, where the list was blank or told the person to start their first one.
        const filtered = model.filter !== '' || model.by !== '' || (model.scoped === null && model.project !== '')
        const drawn = readGroup(model) === 'state' ? listed.sections : readGroup(model) === 'none' ? listed.flat : listed.groups
        const allRead = model.next === null && !model.awaitingPage && model.error === '' && (model.threads.length === 0 || model.painted)
        if (filtered && allRead && drawn.length + listed.extras.length === 0)
          return PanelParts.empty(h, {
            marker: 'data-thread-list-filtered',
            icon: iconMasks.threads,
            title: 'No threads match',
            text: 'The filters leave out every thread.',
            action: { label: 'Clear filters', onPress: ThreadListMessage.ResetList() },
          })
        // An added project keeps its header, and its +, while it holds no thread.
        const nothingYet = model.threads.length === 0 && model.next === null && !model.awaitingPage && model.error === ''
        if (!searchActive && nothingYet && listed.groups.length === 0 && readGroup(model) !== 'folder')
          return PanelParts.empty(h, {
            marker: 'data-thread-list-empty',
            icon: iconMasks.threads,
            title: 'No threads yet',
            text: model.startsThreads ? 'Start a thread to see it here.' : 'Threads shared with you will appear here.',
            ...(model.startsThreads ? { action: { label: 'New thread', onPress: ThreadListMessage.StartedNew() } } : {}),
          })
        const sectionItems = () => {
          if (stateUnread)
            return [
              // The facts are not read yet: a quiet skeleton holds the sections' place (S2/S3), never "Loading…"
              // beside a row that may be waiting on the person.
              h.li
                .key('threads-facts-loading')
                .children(PanelParts.loading(h, { label: 'Reading what each thread is doing', rows: 3, marker: 'data-threads-loading' })),
            ]
          if (readGroup(model) === 'state') {
            return listed.sections.map((entry, at) => stateSection(entry.key, entry.title, entry.inside, entry.words).style({ '--at': String(at) }))
          }
          if (readGroup(model) === 'none') return inOrder(listed.flat).flatMap(withChildren)
          if (readGroup(model) === 'folder') {
            // The folders are not read yet: every thread would stand under No folder, then jump into its own.
            if (!model.foldersRead)
              return [
                h.li.key('thread-folders-loading').children(PanelParts.loading(h, { label: 'Reading your folders', rows: 3, marker: 'data-threads-loading' })),
              ]
            const places = FolderTree.fromBottom(listed.folders)
            return [
              ...listed.folders.map((group, at) => folderSection(group, places[at] ?? at)),
              ...(offersFolders() ? [newFolderLine(listed.folders.length)] : []),
            ]
          }
          return listed.groups.map((group, at) =>
            (readGroup(model) === 'host' ? hostSection(group) : readGroup(model) === 'creator' ? creatorSection(group) : projectSection(group)).style({
              '--at': String(at),
            }),
          )
        }
        const top = sectionItems()
        const last = { '--at': String(top.length + listed.extras.length) }
        return h.ul
          .attr('id', domId('threads'))
          .class(classes(styles.groups, risen))
          .attr('role', 'list')
          .attr('aria-label', 'Threads')
          .attr('aria-busy', firstReads ? 'true' : undefined)
          .children(
            ...top,
            ...listed.extras.map((extra, at) => extraGroup(extra.key, extra.title, extra.threads).style({ '--at': String(top.length + at) })),
            ...pageTail().map(item => item.style(last)),
          )
      }

      /**
       * A phone's filters in one tap (idea from #136): the states asked for daily, then a few projects, over the same scope
       * as the View menu. States tick together as they do there; a project shows alone, and pressed again it lets go; All is
       * the menu's Clear filters. A state or project picked elsewhere (the menu, a link) gets its chip too, so the row never
       * hides what is shown.
       */
      const filterRowView = () => {
        if (model.compact || !model.filterRow || quietHead) return null
        // `project`: the chip draws that project's mark, as its rows and its group header do, so it reads apart from a
        // state, also cut off at the edge.
        const chip = (value: string, label: string, pressed: boolean, message: ThreadListMessage, project?: string) =>
          h.button
            .key(`filter-chip-${value}`)
            .attr('type', 'button')
            .class(styles.filterChip)
            .attr('data-filter-chip', value)
            .attr('aria-pressed', String(pressed))
            .on('click', message)
            .children(h.span.children(project !== undefined && ProjectMark.draw(h, { name: label, icon: model.icons[project] }), label))
        const states = [...rowStates, ...shownStates.filter(state => !rowStates.includes(state))]
        // The recent projects first, filled up from the others: a device that picked none yet still has its row. In name
        // order, so a pick never moves the chip under the finger.
        const choices = model.layoutProjects ?? model.projects
        const names = projectNames(choices)
        const recent = [...pickedProjects, ...model.recentProjects.filter(path => choices.includes(path)), ...choices]
        const projects =
          model.scoped !== null
            ? []
            : [...new Set(recent)]
                .slice(0, Math.max(rowProjects, pickedProjects.length))
                .map(path => ({ path, label: path === noProject ? 'No project' : (names.get(path)?.name ?? ThreadRow.projectLabel(path)) }))
                .sort((left, right) => left.label.localeCompare(right.label) || left.path.localeCompare(right.path))
        return h.div
          .attr('id', domId('thread-filter-row'))
          .attr('role', 'group')
          .attr('aria-label', 'Filter threads')
          .class(styles.filterRow)
          .children(
            chip('all', 'All', shownStates.length === 0 && pickedProjects.length === 0 && model.by === '', ThreadListMessage.ResetList()),
            ...states.map(state => chip(state, presetWords[state], shownStates.includes(state), ThreadListMessage.ToggledShow({ state }))),
            projects.length > 0 && h.span.key('filter-row-rule').class(styles.filterRowRule).attr('aria-hidden', 'true'),
            ...projects.map(({ path, label }) => {
              const pressed = pickedProjects.includes(path)
              return chip(
                `project:${path}`,
                label,
                pressed,
                pressed ? ThreadListMessage.PickedProject({ project: path }) : ThreadListMessage.ChoseProject({ project: path }),
                path,
              )
            }),
          )
      }

      /**
       * A phone's three cards over the list (visual council round 7): what waits on the person, what works, what is
       * done, each a count that takes the list to its section. Slack's Home leads with such cards; the sections stay the
       * list, so a 200-thread list keeps its density under them.
       */
      const summaryView = () => {
        if (model.compact || quietHead || readGroup(model) !== 'state' || searchActive || !model.painted) return null
        // The filter row at the thumb already offers these states: the cards would say them a second time.
        if (phoneScreen() && model.filterRow) return null
        const countIn = (section: StateGroup) => listed.sections.find(entry => entry.key === section)?.count ?? 0
        // A card for a section with nothing in it is dead weight (visual council round 8): only the counts that hold some.
        const card = (section: 'needs-you' | 'running' | 'waiting' | 'earlier', label: string, count = countIn(section)) => {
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
        // The middle card says what runs. With nothing running it counts what waits, in both groups, and leads to Waiting when it has rows.
        const running = listed.sections.find(entry => entry.key === 'running')
        const waiting = countIn('waiting')
        const middle =
          running !== undefined && !running.waits
            ? card('running', 'Running')
            : card(waiting > 0 ? 'waiting' : 'running', 'Waiting', waiting + (running?.count ?? 0))
        const cards = [card('needs-you', 'Needs you'), middle, card('earlier', 'Earlier')]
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
                .attr('id', domId('selection-bar'))
                .class(styles.selectionBar)
                .children(
                  h.span
                    .attr('id', domId('selection-count'))
                    .class(styles.selectionCount)
                    .children(model.selected.length === 0 ? 'Select threads' : `${model.selected.length} selected`),
                  Button(h, { props: { type: 'button', disabled: model.selected.length === 0 }, onPress: ThreadListMessage.DoneSelected() })
                    .attr('id', domId('done-selected'))
                    .class(buttonClasses.ghostSm)
                    .children('Mark done'),
                  Button(h, { props: { type: 'button', disabled: model.selected.length === 0 }, onPress: ThreadListMessage.ArchiveSelected() })
                    .attr('id', domId('archive-selected'))
                    .class(buttonClasses.primarySm)
                    .children('Archive'),
                  // The mode is entered from the head's Select threads button and left here.
                  Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.ToggledSelecting() })
                    .attr('id', domId('thread-select'))
                    .attr('aria-pressed', 'true')
                    .class(buttonClasses.ghostSm)
                    .children('Cancel'),
                ),
            ]
          : []

      // What an item another plugin put in the list asks the page for: a command, a panel, or the list's tab named after
      // the project its head shows (the Discord layout's project panel), passed on.
      const passOn = (event: IslandEvents) =>
        event._tag === 'RunCommand' || event._tag === 'OpenPanel' || event._tag === 'TitleChanged' ? ThreadListMessage.SectionAsked({ event }) : undefined
      /** What other plugins put under the list in its dock (`sidebar.sections`); the phone's landing draws only the rows. */
      const sidebarSections = () => {
        const skip = model.hereNow ? [] : [hereNowSection]
        return model.compact || pageSlots.ordered('sidebar.sections', {}).every(item => skip.includes(item.id))
          ? []
          : [
              h.div.class(styles.sidebarSlot).children(
                ...slotItems(h, {
                  slot: 'sidebar.sections',
                  params: {},
                  key: 'sidebar',
                  skip,
                  onEmit: passOn,
                }),
              ),
            ]
      }

      /**
       * What other plugins draw over the list and under its rows (`threads.list-head`, `threads.list-foot`): each item
       * gets the list's project (`''` for every project) and follows its preset through `ListUrl`. The phone's
       * landing draws none of the list's slots, and a pinned project tab leaves the toolbar items to the Threads place.
       */
      const listSlot = (slot: string) => {
        if (model.compact || (pinnedMode && slot === 'threads.list-toolbar')) return []
        return slotItems(h, { slot, params: { project: soleProject(model.project) }, key: slot, onEmit: passOn })
      }
      const headItems = listSlot('threads.list-head')
      const toolbarItems = listSlot('threads.list-toolbar')
      /** The toolbar's own controls a plugin's toolbar item stands in for (`replace`, the slot catalog's ids): left out. */
      const standIns = new Set(pageSlots.replaced('threads.list-toolbar', { project: soleProject(model.project) }))
      const ownControl = (id: string) => !standIns.has(id)

      /** The saved view's name, over the search while it is renamed (owner 2026-12-18): Enter keeps it, Escape leaves it. */
      const sections = sidebarSections()
      const card = rowCard()
      const searchShown = !quietHead || model.searchOpen || model.query.trim() !== ''
      const filterRow = filterRowView()
      // Rows with their newest at the bottom keep the row being read in place; rows in reading order need no help. The key
      // keeps the same box, its scroll and its kept place, when the quiet head drops the lines above it.
      const rowsBox = h.div
        .key('list-rows')
        .attr('data-list-rows', '')
        .attr('data-bottom', model.bottom ? '' : undefined)
        .class(model.compact ? styles.whole : styles.rows)
      const list = h.div
        .attr('id', domId('thread-list'))
        .class(
          classes(
            !model.compact && styles.held,
            quietHead ? (sections.length === 0 ? styles.quietList : styles.quietListShrinks) : sections.length === 0 ? styles.list : styles.listShrinks,
          ),
        )
        .children(
          ...(quietHead ? [] : headItems),
          // The head: New, Add project, Display, Select and the View menu last, at the edge its menu opens past, then the
          // toolbar's slot items (a small status such as the quota ring) last; the search under them. The compact
          // landing draws no toolbar: the rows are what it is for.
          !model.compact &&
            (() => {
              const { filters, display, select, shape } = viewMenu()
              if (quietHead)
                return [
                  h.div
                    .attr('id', domId('thread-list-toolbar'))
                    .class(classes(styles.toolbar, styles.quietToolbar))
                    .children(ownControl('threads:filters') && filters, ...toolbarItems),
                  ownControl('threads:layout') && shape,
                  ownControl('threads:display') && display,
                ]
              return h.div
                .attr('id', domId('thread-list-toolbar'))
                .class(styles.toolbar)
                .children(
                  !!model.startsThreads &&
                    ownControl('threads:new') &&
                    Button(h, { props: { type: 'button' }, onPress: ThreadListMessage.StartedNew() })
                      .attr('id', domId('new-thread'))
                      .attr('aria-label', 'New thread')
                      .attr('data-tip', 'New thread')
                      .class(classes(styles.headButton, styles.headGhost, styles.newThread))
                      .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true'), h.span.class(styles.newWord).children('New')),
                  model.scoped === null && ownControl('threads:add-project') && addProject(),
                  ownControl('threads:layout') && shape,
                  ownControl('threads:display') && display,
                  ownControl('threads:select') && select,
                  ownControl('threads:filters') && filters,
                  ...toolbarItems,
                )
            })(),
          h.div
            .attr('data-list-bar', '')
            .class(classes(styles.bar, (searchShown || filterRow !== null) && styles.barDrawn))
            .children(
              ...(searchShown
                ? [
                    h.div.class(styles.searchBox).children(
                      h.span.class(styles.searchIcon).children(h.span.class(iconMasks.search).attr('aria-hidden', 'true')),
                      h.input
                        .attr('id', domId('thread-search'))
                        .ref(searchFieldRef)
                        .class(styles.search)
                        .attr('type', 'search')
                        .attr('data-page-search', '')
                        .attr('aria-label', 'Search threads')
                        .attr('placeholder', 'Search threads')
                        .value(model.query)
                        .on('input', ({ value }) => ThreadListMessage.TypedQuery({ value }))
                        .on('blur', () => ThreadListMessage.SearchLeft())
                        .on(
                          'keydown',
                          ({ key }) =>
                            key === 'Escape'
                              ? ThreadListMessage.ClearedQuery()
                              : key === (drawnUp ? 'ArrowUp' : 'ArrowDown') && order[0] !== undefined
                                ? ThreadListMessage.MovedCursor({ threadId: order[0] })
                                : undefined,
                          { preventDefault: true },
                        ),
                      // The palette's key, which finds threads too: hidden while a query is typed and on a touch screen.
                      model.query === '' && h.kbd.class(styles.searchKey).attr('aria-hidden', 'true').children(paletteKey),
                    ),
                  ]
                : []),
              model.error === ''
                ? h.p.attr('id', domId('thread-list-error')).children('')
                : h.p.attr('id', domId('thread-list-error')).class(inlineError).attr('role', 'alert').children(model.error),
              model.selected.length > 0 &&
                model.selectionError !== '' &&
                h.p.attr('id', domId('selection-error')).class(inlineError).attr('role', 'alert').children(model.selectionError),
              ...selectionBar(),
              filterRow,
            ),
          (model.bottom && !model.compact && !boardDrawn
            ? rowsBox.onMount(KeepListPlace({ attribute: 'data-thread', scope: `${model.filter}|${model.project}|${model.by}` }))
            : rowsBox
          ).children(
            summaryView(),
            ...(boardDrawn ? [boardView()] : [listView()]),
            ...(searchActive && !model.searching && model.notSearched.length > 0
              ? [
                  h.p
                    .attr('id', domId('threads-not-searched'))
                    .class(styles.empty)
                    .children(`Not searched: ${model.notSearched.join(', ')}`),
                ]
              : []),
            ...(searchActive && model.searchNote !== ''
              ? [h.p.attr('id', domId('threads-search-note')).class(styles.empty).attr('role', 'status').children(model.searchNote)]
              : []),
            ...listSlot('threads.list-foot'),
          ),
          rowMenu(),
          folderMenu(),
          ...(card === null ? [] : [card]),
        )
      /** The design's foot: Archived and its count, one press into the Archived view and one press back out. */
      const footer = () => {
        if (model.compact || quietHead) return []
        const inArchive = ListScope.onlyArchived(model.filter)
        const count = model.counts?.archived ?? ((model.countsReading || !model.painted) && model.scoped === null ? model.lastArchived : null)
        // Said once for the whole list, where nothing moves when it goes (Apple Mail's foot).
        // A phone's search and filters sit at the foot, where this line pushed them up and let them drop again.
        const checking = !phoneScreen() && readGroup(model) === 'state' && !searchActive && !model.painted && !model.factsRead && listed.sections.length > 0
        // A phone gives a line to the archive only when something is in it.
        const archive = !phoneScreen() || inArchive || (count !== null && count > 0)
        if (!archive && !checking) return []
        return [
          h.div.class(styles.footer).children(
            ...(archive
              ? [
                  h.button
                    .attr('type', 'button')
                    .attr('id', domId('thread-archived'))
                    .class(styles.footerButton)
                    .attr('data-look-foot', '')
                    .attr('aria-pressed', inArchive ? 'true' : 'false')
                    .attr('data-tip', inArchive ? 'Back to every thread' : 'Show archived threads')
                    .on('click', ThreadListMessage.ChoseFilter({ filter: inArchive ? '' : 'archived' }))
                    .children(
                      h.span.attr('data-look-wide', '').children(count === null ? 'Archived' : `Archived · ${count}`),
                      // Hidden but under the floating phone look, whose button names the way out.
                      inArchive &&
                        h.span
                          .attr('hidden', '')
                          .attr('data-look-back', '')
                          .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true'), 'Back to threads'),
                    ),
                ]
              : []),
            ...(checking ? [h.span.class(styles.footerChecking).attr('data-part', 'list-checking').attr('role', 'status').children('Checking status…')] : []),
          ),
        ]
      }

      return h.div
        .attr('id', domId('thread-list-island'))
        .attr('data-threads-panel', model.compact ? undefined : '')
        .attr('data-layout', model.layout)
        .class(classes(styles.host, phoneTargets))
        .attr('data-steady-list', '')
        .attr(
          'data-list-busy',
          model.menu !== '' ||
            model.hover.open !== '' ||
            model.selected.length > 0 ||
            model.renaming !== null ||
            model.band !== null ||
            model.dragging !== '' ||
            model.draggingFolder !== '' ||
            model.folderMenu !== '' ||
            model.renamingFolder !== null ||
            model.filtersOpen ||
            model.displayOpen ||
            model.viewName !== null
            ? ''
            : undefined,
        )
        .onMount(RowPrefetch())
        .children(list, ...sections, ...footer())
    },
  })
}

export const ThreadListNoDeps = makeThreadList(false)

/** The phone's landing: the same list without the dock's toolbar. */
export const ThreadListLandingNoDeps = makeThreadList(true)

/** The Commands the list runs, provided by the island at mount: they read through the page's connection. */
export const threadListCommandLayers = [
  LoadThreadsPage.layer,
  MarkThread.layer,
  MarkAllRead.layer,
  CopyLink.layer,
  SearchThreads.layer,
  ArchiveThread.layer,
  UnarchiveThread.layer,
  PurgeThread.layer,
  GenerateTitle.layer,
  AskPurge.layer.pipe(Layer.provide(PageDialog.layer)),
  ArchiveSelected.layer,
  CheckSelection.layer,
  FoldRows.layer,
  RenameThread.layer,
  RemoveProject.layer,
  FolderCommands.create.layer,
  FolderCommands.place.layer,
  FolderCommands.rename.layer,
  FolderCommands.move.layer,
  FolderCommands.remove.layer.pipe(Layer.provide(PageDialog.layer)),
  ForkThread.layer,
  ReadClock.layer,
  WaitSlowMore.layer,
  LoadChildren.layer,
  ReadPinnedProject.layer,
] as const

/** The pinned project tab (`ui/project-threads`): the same island, built pinned, and its command layers. */
export class ProjectThreadsIsland {
  static readonly make = () => makeThreadList(false, { pinned: true })
  static readonly layers = threadListCommandLayers
}

export const ThreadList = ThreadListNoDeps.pipe(Component.provide(threadListCommandLayers, { local: true }))

export const ThreadListLanding = ThreadListLandingNoDeps.pipe(Component.provide(threadListCommandLayers, { local: true }))

/** The list's own address-bar state (`p.threads.*`), for a view or a test that reads what the list wrote. */
export { ListUrl } from './list-url.ts'

/** The list’s messages and row labels, also used by the component and browser tests. */
export { ThreadListMessage, ThreadRow }

/** The threads plugin's `threads` panel (`ui-metadata.ts`): the list in a dock or a tab. */
export default { component: ThreadList, events: IslandEvents } satisfies IslandModule
