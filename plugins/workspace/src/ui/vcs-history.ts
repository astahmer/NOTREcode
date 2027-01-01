import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { ScopedProject, pageScope } from '@notrecode/web-plugin/scoped-project'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { runtimeInfo } from '@notrecode/web-plugin/runtime-info'
import { classes, idText, inlineError, phoneTargets, settingsNote, srOnly, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { toasts } from '@notrecode/web-plugin/toast'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Identity } from '@notrecode/web-plugin/identity'
import { Clock, Effect, Layer, Match, Option, Schema, Stream } from 'effect'
import { projectsList } from '@notrecode/threads/projects'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { workspacesList } from '../contracts.ts'
import {
  VcsCheckout,
  VcsFileChange,
  VcsKind,
  VcsLandmark,
  VcsRevision,
  VcsSetRefusal,
  rewriteRefusal,
  trunkCommit,
  vcsAbandon,
  vcsAbandonSet,
  vcsDescribeSet,
  vcsBookmarkSet,
  vcsDescribe,
  vcsDiff,
  vcsDuplicate,
  vcsEdit,
  vcsFetch,
  vcsLog,
  vcsNew,
  vcsPush,
  vcsRebase,
  vcsRevert,
  vcsShow,
  vcsTagSet,
  vcsUndo,
} from '../vcs-contracts.ts'
import { patchView } from './patch-view.ts'
import { dragTypes, RevisionRow } from './revision-rows.ts'
import { movedWords, Rewrite, RewriteConfirm, type RewritePreview, workspacesOnTop } from './rewrite-confirm.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { PullRequestRow as PullRequestRowSchema, vcsLastFetch, vcsPullRequestOverview } from '../repository-pull-request-contracts.ts'
import { pullRequestNumberOf } from './revision-pull-requests.ts'

/**
 * The VCS graph (owner round 4, item 11; named for no one tool in round 12): DSH's Jujutsu page for a git or jj
 * repository, read the way VisualJJ reads one (visualjj.com/docs/configuration: every change an ancestor of the trunk is
 * done, so it is hidden from the work-in-progress tree): `vcs.log` leaves the landed revisions out until the toolbar's
 * Show landed is on. A header row with the repository picker, a quiet `git` / `jj` badge, Fetch, Push, Undo (jj) and
 * Refresh (on a phone: the picker, Refresh and ⋯);
 * one target picker over the landmarks (Current, the remote trunk, the trunk, Default) that selects their revision; then one row per revision — its lane graph, its workspaces (chips filled in their
 * lane colour) and bookmarks, an italic "(empty)" when it changes nothing, its description, its age and its change id
 * with the unique prefix bold. Selecting a row reads its whole description and its files.
 *
 * A thin view: the revisions, their lanes and the landmarks come from `vcs.log`, a row's details from `vcs.show`, and
 * every button is an operation (`vcs.fetch`, `vcs.push`, `vcs.undo`). The panel's own state is which repository, the
 * selection, the search text, the revset typed in Filter, Show landed and the empty revisions, per panel instance.
 *
 * Which repository (owner 2026-12-04): the one picked in the picker, which sticks until "Follow focused thread" clears
 * it; else the panel's own thread (`threadId`); else the page's focused thread (`FocusedThread`), followed as it
 * changes; else the project the server was started with (`runtime.info`'s `project`, set only by an explicit
 * `--project`), labelled "Server project"; with none, nothing, never a guess. The pick, the search, Show landed and
 * the avatars and open revision are the panel's URL state (`p.vcs-history.<panel>.root`, `.q`, `.landed`, `.avatars`, `.revision`), so a reload, a phone
 * redraw and Back keep them and two panels keep their own.
 */

/** The panel's link parameters: the thread and the revision a link opens it on. */
const urlParams = PluginUrl.declare({ threadId: Schema.String, revision: Schema.String })

/**
 * This panel's shareable state: its picked repository (`''`: none), its search over the revisions, whether the landed
 * ones are shown (`'show'`: the trunk's ancestors listed; `''`: hidden, the default) and whether the contributor avatars
 * are hidden (`'hide'`; `''`: shown, the default).
 */
export const vcsUrl = PanelUrl.make({
  plugin: 'vcs-history',
  fields: { root: Schema.String, q: Schema.String, landed: Schema.String, avatars: Schema.String, revision: Schema.String },
  defaults: { root: '', q: '', landed: '', avatars: '', revision: '' },
})

// Only an id may reach the around-revision query from panel state.
const revisionFromUrl = (value: string) => (/^[a-z0-9]{1,64}$/u.test(value) ? value : '')

/** The picker's value that clears a pick: roots are absolute paths, so it names none. */
const followValue = 'follow'

/** The panel this island is drawn as; `''` outside a layout. */
const instanceId = Effect.map(Effect.serviceOption(IslandInstance), Option.match({ onNone: () => '', onSome: instance => instance.id }))

const Log = Schema.Struct({
  root: Schema.String,
  vcs: VcsKind,
  revset: Schema.String,
  revisions: Schema.Array(VcsRevision),
  truncated: Schema.Boolean,
  landedHidden: Schema.optionalKey(Schema.Int),
  landmarks: Schema.Array(VcsLandmark),
  checkout: VcsCheckout,
  /** The thread's workspace folder when it was removed and the graph read its project instead; null otherwise. */
  workspaceRemoved: Schema.NullOr(Schema.String),
})
type Log = typeof Log.Type

/**
 * How many landed revisions the view leaves out, as the panel says it (`''`: none, or Show landed is on): `vcs.log`
 * counts one past the page, which reads as the page and a `+`.
 */
const landedHiddenLabel = (model: VcsHistoryModel): string => {
  const count = model.showLanded || model.revset.trim() !== '' ? 0 : (model.log?.landedHidden ?? 0)
  if (count === 0) return ''
  return count > model.limit ? `${model.limit}+` : String(count)
}

const Detail = Schema.Struct({ changeId: Schema.String, description: Schema.String, files: Schema.Array(VcsFileChange) })
type Detail = typeof Detail.Type

/** A repository the picker offers: this installation's own root first, then each thread workspace. */
const RootOption = Schema.Struct({ root: Schema.String, label: Schema.String })
type RootOption = typeof RootOption.Type

/** A refusal or failure in the page's words, and the one next step when the operation named one. */
const Problem = Schema.Struct({ message: Schema.String, hint: Schema.String })
type Problem = typeof Problem.Type

const Hinted = Schema.Struct({ hint: Schema.String })
const problemOf = (error: unknown): Problem => ({
  message: describeError(error),
  hint: Option.match(Schema.decodeUnknownOption(Hinted)(error), { onNone: () => '', onSome: hinted => hinted.hint }),
})

const Write = Schema.Literals(['fetch', 'push', 'undo'])
type Write = typeof Write.Type

export const VcsHistoryMessage = UiSchema.TaggedEnum({
  Loaded: { log: Log, now: Schema.Number },
  LoadFailed: { problem: Problem },
  /** `vcs.lastFetch` answered for `root`; `at` is null when the repository never fetched. */
  LastFetchLoaded: { root: Schema.String, at: Schema.NullOr(Schema.Int) },
  /** `vcs.lastFetch` failed for `root`: the graph stays and the fetch line stays unknown (absent unless one was known). */
  LastFetchFailed: { root: Schema.String },
  /** `vcs.pullRequest.overview` answered for `root`: the rows that carry a `#N` chip on their revisions. */
  PullRequestsLoaded: { root: Schema.String, rows: Schema.Array(PullRequestRowSchema) },
  /** `vcs.pullRequest.overview` failed for `root`: the graph stays and no chip is claimed. */
  PullRequestsFailed: { root: Schema.String },
  RootsLoaded: { roots: Schema.Array(RootOption), serverProject: Schema.NullOr(Schema.String) },
  ClickedRefresh: {},
  /** A pick in the repository picker: a root, or `follow` to follow the thread again. */
  PickedRoot: { root: Schema.String },
  /** Back or Forward changed the address bar: this panel's pick there (`''` for none), its search and whether it shows the landed revisions and the avatars. */
  PickedByUrl: { root: Schema.String, q: Schema.String, landed: Schema.String, avatars: Schema.String, revision: Schema.String },
  /** The page's focused thread now (`''` for none). */
  FollowedThread: { threadId: Schema.String },
  /**
   * The page's project scope changed (views-and-projects VP7): a project path, `''` for All, absent once scope is off and
   * the panel's own picker chooses again.
   */
  ScopedProject: { project: Schema.optionalKey(Schema.String) },
  /** The layout's bubble projects changed (views-and-projects VP12, VP18): absent once it names none. */
  LayoutProjects: { projects: Schema.optionalKey(Schema.Array(Schema.String)) },
  /** The target picker: its menu opened or closed, and the landmark picked from it. */
  ToggledTarget: { open: Schema.Boolean },
  ToggledActions: { open: Schema.Boolean },
  PickedLandmark: { id: Schema.String },
  ClickedRow: { changeId: Schema.String },
  FocusedRow: { commitId: Schema.String },
  MoveRowFocus: { commitId: Schema.String, direction: Schema.Literals(['up', 'down']) },
  /**
   * A row pressed with Shift, Cmd or Ctrl: Shift marks the range from the last opened revision to this one, Cmd or Ctrl
   * marks or unmarks this one (Linear's selection). Shift+↓ and Shift+↑ extend it from the keyboard.
   */
  ToggledMark: { changeId: Schema.String, range: Schema.Boolean },
  ExtendedMark: { commitId: Schema.String, direction: Schema.Literals(['up', 'down']) },
  ClearedMarks: {},
  /** ⋯ Select revisions: a touch has no Shift or Cmd, so a tap marks a row until Done. */
  StartedSelecting: {},
  Shown: { detail: Detail },
  ShowFailed: { changeId: Schema.String, problem: Problem },
  Scrolled: {},
  ClickedWrite: { write: Write },
  CancelledPush: {},
  Wrote: { write: Write, output: Schema.String },
  WriteFailed: { problem: Problem },
  ToggledSearch: {},
  TypedSearch: { query: Schema.String },
  ClearedSearch: {},
  ToggledFilter: {},
  TypedRevset: { revset: Schema.String },
  AppliedRevset: {},
  /**
   * What the panel opened with: the revision a revision chip's click asked for (`''` for none), its own thread
   * (`IslandParams['threadId']`), its pick, its search and whether it shows the landed revisions and the avatars in the
   * address bar, and the page's focused thread, each `''` for none.
   */
  Opened: {
    revision: Schema.String,
    thread: Schema.String,
    pick: Schema.String,
    query: Schema.String,
    landed: Schema.String,
    avatars: Schema.String,
    focused: Schema.String,
    /** The page's project scope as the panel opened (`ScopedProject`): absent while it is off. */
    scoped: Schema.optionalKey(Schema.String),
    /** Opened on a project page's History tab (`params.project`): the root is pinned and page scope is ignored. */
    pinned: Schema.optionalKey(Schema.Boolean),
    /** The layout's bubble projects as the panel opened (`data-layout-projects`): absent while it names none. */
    view: Schema.optionalKey(Schema.Array(Schema.String)),
  },
  /** Hide or show the revisions that change nothing (owner round 8: hidden by default, the current one kept). */
  ToggledEmpty: {},
  /** Show or hide who wrote each revision (shown by default); nothing is read again. */
  ToggledAvatars: {},
  /**
   * Show or hide the revisions the trunk already holds (hidden by default, VisualJJ's work-in-progress view): the view
   * reads again with the other `hideLanded`, and the choice is this panel's URL state.
   */
  ToggledLanded: {},
  /** The list's end came into view: read more revisions when the view was cut short. */
  ReachedEnd: {},
  /** DSH's lazy diff: a file row opens its patch (`path`), the Patch fold the revision's (`''`), read when opened. */
  ToggledPatch: { path: Schema.String },
  Patched: { changeId: Schema.String, path: Schema.String, patch: Schema.String, truncated: Schema.Boolean },
  PatchFailed: { changeId: Schema.String, path: Schema.String, problem: Problem },
  ToggledTree: {},
  /** DSH's right-click menu on a row, at the pointer. */
  OpenedRowMenu: { changeId: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedRowMenu: {},
  PickedRowAction: { action: Schema.String },
  /** A plugin's entry on a revision (`MenuItem` on `revision`, "Open in viewer"), picked from the row menu or the details. */
  PickedRevisionEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The inline Describe…, Set bookmark… (git: Set branch…) and Set tag… forms under a row. */
  TypedDraft: { text: Schema.String },
  SubmittedDraft: {},
  CancelledDraft: {},
  /** Rebase branch onto…: the next row pressed is the destination; Cancel or Escape leaves. */
  CancelledPick: {},
  /** The inline confirm card under a row (owner round 11): the verb runs the pending rewrite, Cancel or Escape drops it. */
  ConfirmedRewrite: {},
  CancelledRewrite: {},
  Focused: {},
  Rewrote: { output: Schema.String },
  RewriteFailed: { problem: Problem },
  Copied: { id: Schema.String, copied: Schema.Boolean },
  /** A bookmark, a tag or a revision dragged over a row, and dropped on it. */
  DraggedRevision: { changeId: Schema.NullOr(Schema.String) },
  DragEntered: { changeId: Schema.String },
  DragLeft: { changeId: Schema.String },
  Dropped: { changeId: Schema.String, data: Schema.Record(Schema.String, Schema.String) },
  /** A verb pressed on a row's own actions: the same pick the row menu runs, so one path guards every write. */
  PickedQuickAction: { changeId: Schema.String, action: Schema.String },
  /** The bar's verb asked for its confirmation: nothing leaves the history until the second press. */
  AskedMarksAbandon: {},
  ConfirmedMarksAbandon: {},
  CancelledMarksAbandon: {},
  /** What `vcs.abandon.set` answered: the revisions that left the history, and each that stayed with why. */
  AbandonedSet: { abandoned: Schema.Array(Schema.String), failed: Schema.Array(VcsSetRefusal) },
  /** The bar's Describe…: its form opened, typed in, closed, and sent; nothing is rewritten before Save. */
  AskedMarksDescribe: {},
  TypedMarksDescribe: { text: Schema.String },
  CancelledMarksDescribe: {},
  SubmittedMarksDescribe: {},
  /** What `vcs.describe.set` answered: the revisions that took the description, and each that kept its own with why. */
  DescribedSet: { described: Schema.Array(Schema.String), failed: Schema.Array(VcsSetRefusal) },
})

/** A patch the panel read: which revision and file (`''` for the whole revision), and its text once it answered. */
const Patch = Schema.Struct({
  changeId: Schema.String,
  path: Schema.String,
  patch: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
  problem: Schema.NullOr(Problem),
})
type Patch = typeof Patch.Type

/** How many more revisions each scroll to the end reads, and the most one view lists (`vcs.log`'s own cap). */
const pageSize = 200
const mostRevisions = 1_000

/**
 * The revision graph of one repository: `root` when it names one, else the workspace of `thread`. An empty `revset`
 * reads the current view.
 */
export class LoadLog extends Command.Service<LoadLog>()('vcs-history/LoadLog', {
  args: { root: Schema.String, thread: Schema.String, revset: Schema.String, hideEmpty: Schema.Boolean, hideLanded: Schema.Boolean, limit: Schema.Number },
  success: VcsHistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: {
        readonly root: string
        readonly thread: string
        readonly revset: string
        readonly hideEmpty: boolean
        readonly hideLanded: boolean
        readonly limit: number
      }) => {
        const input = {
          ...(args.root === '' ? { thread: args.thread } : { root: args.root }),
          hideEmpty: args.hideEmpty,
          hideLanded: args.hideLanded,
          limit: args.limit,
        }
        return client.invoke(vcsLog, args.revset.trim() === '' ? input : { ...input, revset: args.revset.trim() }).pipe(
          Effect.flatMap(log => Effect.map(Clock.currentTimeMillis, now => VcsHistoryMessage.Loaded({ log, now }))),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.LoadFailed({ problem: problemOf(error) }))),
        )
      }
    }),
  )
}

/** How long a log's pull request chips may reuse the forge answer, so re-reading the same root does not call it again. */
const pullRequestsMaxAge = 60_000

/**
 * When the repository last fetched (`vcs.lastFetch`), as its own read: a slow or failing fetch read never holds up or
 * drops the revision graph. `root` answers whose read it was, so a stale answer for another root is ignored.
 */
export class LoadLastFetch extends Command.Service<LoadLastFetch>()('vcs-history/LoadLastFetch', {
  args: { root: Schema.String },
  success: VcsHistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root }: { readonly root: string }) =>
        client.invoke(vcsLastFetch, { root }).pipe(
          Effect.match({
            onSuccess: answer => VcsHistoryMessage.LastFetchLoaded({ root: answer.root, at: answer.at }),
            onFailure: () => VcsHistoryMessage.LastFetchFailed({ root }),
          }),
        )
    }),
  )
}

/**
 * The repository's pull requests, for the `#N` chip on their revisions, as its own read: a refusal or failure leaves
 * the graph and claims no chip. The answer may come from the forge cache while it is fresh.
 */
export class LoadLogPullRequests extends Command.Service<LoadLogPullRequests>()('vcs-history/LoadLogPullRequests', {
  args: { root: Schema.String },
  success: VcsHistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root }: { readonly root: string }) =>
        client.invoke(vcsPullRequestOverview, { root, state: 'all', maxAge: pullRequestsMaxAge }).pipe(
          Effect.match({
            onSuccess: answer => VcsHistoryMessage.PullRequestsLoaded({ root: answer.root, rows: [...answer.rows] }),
            onFailure: () => VcsHistoryMessage.PullRequestsFailed({ root }),
          }),
        )
    }),
  )
}

/** The page's project scope as `Opened` carries it: absent while scope is off. */
const scopedField = (scoped: string | undefined) => (scoped === undefined ? {} : { scoped })

/** The layout's bubble projects as `Opened` carries them: absent while it names none. */
const viewField = (view: ReadonlyArray<string> | undefined) => (view === undefined ? {} : { view })

/** What the panel opens on: its revision and thread params, this panel's pick and search in the address bar, the focused thread. */
export class ReadOpening extends Command.Service<ReadOpening>()('vcs-history/ReadOpening', { args: {}, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const focused = yield* FocusedThread
      const scope = yield* ScopedProject
      const instance = yield* instanceId

      const opened = vcsUrl.read.pipe(Effect.provideService(IslandInstance, IslandInstance.of({ id: instance })))
      const project = params['project'] ?? ''
      return () =>
        Effect.map(opened, url =>
          VcsHistoryMessage.Opened({
            revision: revisionFromUrl(url.revision) || params['revision'] || '',
            thread: params['threadId'] ?? '',
            pick: project === '' ? url.root : project,
            query: url.q,
            landed: url.landed,
            avatars: url.avatars,
            focused: focused.current(),
            ...(project === '' ? { ...scopedField(scope.current()), ...viewField(pageScope.layoutProjects()) } : { pinned: true }),
          }),
        )
    }),
  )
}

/**
 * The repositories the picker offers: the server's own project (`--project`), the project folders threads run in, newest
 * use first, then the thread workspaces this installation recorded, each once. Any list may be missing (no project, no
 * threads plugin, no workspaces): the picker then offers what the others have, and always the repository the log read.
 */
export class LoadRoots extends Command.Service<LoadRoots>()('vcs-history/LoadRoots', { args: {}, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const projects = client.invoke(projectsList, {}).pipe(
        Effect.map(listed => listed.projects.map(project => ({ root: project.path, label: project.name }))),
        Effect.orElseSucceed(() => []),
      )
      const workspaces = client.invoke(workspacesList, {}).pipe(
        Effect.map(listed => listed.map(workspace => ({ root: workspace.path, label: workspace.name }))),
        Effect.orElseSucceed(() => []),
      )
      const installation = client.invoke(workspaceRoot, {}).pipe(
        Effect.map(answer => [{ root: answer.root, label: answer.root.split('/').at(-1) ?? answer.root }]),
        Effect.orElseSucceed(() => []),
      )
      const serverProject = runtimeInfo(client).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ServerInfo)),
        Effect.map(info => info.project),
        Effect.orElseSucceed(() => null),
      )
      return () =>
        Effect.map(Effect.all([installation, projects, workspaces, serverProject]), ([own, used, recorded, project]) => {
          const roots = [...own, ...used, ...recorded]
          return VcsHistoryMessage.RootsLoaded({
            roots: roots.filter((option, index) => roots.findIndex(each => each.root === option.root) === index),
            serverProject: project,
          })
        })
    }),
  )
}

/** The one field of `runtime.info` the panel reads: the project the server was started with, `null` for none. */
const ServerInfo = Schema.Struct({ project: Schema.NullOr(Schema.String) })

/** One revision's whole description and files. */
export class ShowRevision extends Command.Service<ShowRevision>()('vcs-history/ShowRevision', {
  args: { root: Schema.String, changeId: Schema.String },
  success: VcsHistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, changeId }: { readonly root: string; readonly changeId: string }) =>
        client.invoke(vcsShow, { root, revision: changeId }).pipe(
          Effect.map(shown => VcsHistoryMessage.Shown({ detail: { changeId, description: shown.description, files: shown.files } })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.ShowFailed({ changeId, problem: problemOf(error) }))),
        )
    }),
  )
}

/** One revision's patch, or one file's (`path`), as `vcs.diff` reads it: only when a person opens it. */
export class ReadPatch extends Command.Service<ReadPatch>()('vcs-history/ReadPatch', {
  args: { root: Schema.String, changeId: Schema.String, path: Schema.String },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, changeId, path }: { readonly root: string; readonly changeId: string; readonly path: string }) =>
        client.invoke(vcsDiff, path === '' ? { root, revision: changeId } : { root, revision: changeId, path }).pipe(
          Effect.map(diff => VcsHistoryMessage.Patched({ changeId, path, patch: diff.patch, truncated: diff.truncated })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.PatchFailed({ changeId, path, problem: problemOf(error) }))),
        )
    }),
  )
}

interface Place {
  readonly root: string
  readonly thread?: string
}
/** The repository a write goes to, and the thread the panel reads it for: whoever may steer that thread may write there. */
const placeOf = (root: string, thread: string): Place => (thread === '' ? { root } : { root, thread })

/** A menu pick or a drop, run as its `vcs.*` write; the answer is what jj printed, or why it refused. */
export class RunRewrite extends Command.Service<RunRewrite>()('vcs-history/RunRewrite', {
  args: { root: Schema.String, thread: Schema.String, rewrite: Rewrite },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const run = (place: Place, rewrite: Rewrite) =>
        Match.valueTags(rewrite, {
          Describe: describe => client.invoke(vcsDescribe, { ...place, revision: describe.revision, message: describe.message }),
          Edit: edit => client.invoke(vcsEdit, { ...place, revision: edit.revision }),
          New: created => client.invoke(vcsNew, { ...place, revision: created.revision }),
          Duplicate: duplicate => client.invoke(vcsDuplicate, { ...place, revision: duplicate.revision }),
          Revert: revert => client.invoke(vcsRevert, { ...place, revision: revert.revision }),
          Abandon: abandon => client.invoke(vcsAbandon, { ...place, revision: abandon.revision, confirm: true }),
          Rebase: rebase => client.invoke(vcsRebase, { ...place, revision: rebase.revision, onto: rebase.onto, what: rebase.what }),
          Bookmark: bookmark => client.invoke(vcsBookmarkSet, { ...place, name: bookmark.name, revision: bookmark.revision }),
          Tag: tag => client.invoke(vcsTagSet, { ...place, name: tag.name, revision: tag.revision }),
        })
      return ({ root, thread, rewrite }: { readonly root: string; readonly thread: string; readonly rewrite: Rewrite }) =>
        run(placeOf(root, thread), rewrite).pipe(
          Effect.map(written => VcsHistoryMessage.Rewrote({ output: written.output })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.RewriteFailed({ problem: problemOf(error) }))),
        )
    }),
  )
}

/**
 * The bar's one verb over several revisions: `vcs.abandon.set` runs `vcs.abandon` once per revision and answers which
 * left the history and which stayed, so the page only draws the answer.
 */
export class RunAbandonSet extends Command.Service<RunAbandonSet>()('vcs-history/RunAbandonSet', {
  args: { root: Schema.String, thread: Schema.String, revisions: Schema.Array(Schema.String) },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, thread, revisions }: { readonly root: string; readonly thread: string; readonly revisions: ReadonlyArray<string> }) =>
        client.invoke(vcsAbandonSet, { ...placeOf(root, thread), revisions, confirm: true }).pipe(
          Effect.map(answer => VcsHistoryMessage.AbandonedSet({ abandoned: answer.abandoned, failed: answer.failed })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.RewriteFailed({ problem: problemOf(error) }))),
        )
    }),
  )
}

/** The bar's second verb: `vcs.describe.set` gives every marked revision one description in one jj operation. */
export class RunDescribeSet extends Command.Service<RunDescribeSet>()('vcs-history/RunDescribeSet', {
  args: { root: Schema.String, thread: Schema.String, revisions: Schema.Array(Schema.String), message: Schema.String },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        root,
        thread,
        revisions,
        message,
      }: {
        readonly root: string
        readonly thread: string
        readonly revisions: ReadonlyArray<string>
        readonly message: string
      }) =>
        client.invoke(vcsDescribeSet, { ...placeOf(root, thread), revisions, message }).pipe(
          Effect.map(answer => VcsHistoryMessage.DescribedSet({ described: answer.described, failed: answer.failed })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.RewriteFailed({ problem: problemOf(error) }))),
        )
    }),
  )
}

/** Copy revision ID: the change id onto the clipboard, when the browser allows it. */
export class CopyId extends Command.Service<CopyId>()('vcs-history/CopyId', { args: { id: Schema.String }, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id }: { readonly id: string }) => {
      // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page without a secure context answers not copied
      const clipboard = globalThis.navigator?.clipboard
      if (clipboard === undefined) return Effect.succeed(VcsHistoryMessage.Copied({ id, copied: false }))
      return Effect.promise(() =>
        clipboard.writeText(id).then(
          () => true,
          () => false,
        ),
      ).pipe(Effect.map(copied => VcsHistoryMessage.Copied({ id, copied })))
    }),
  )
}

/** Fetch, Push or Undo, on the repository the log read: each a write the person asked for by pressing its button. */
export class RunWrite extends Command.Service<RunWrite>()('vcs-history/RunWrite', {
  args: { write: Write, root: Schema.String, thread: Schema.String },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const invoke = (write: Write, place: Place) => {
        if (write === 'fetch') return client.invoke(vcsFetch, place)
        if (write === 'push') return client.invoke(vcsPush, { ...place, confirm: true })
        return client.invoke(vcsUndo, place)
      }
      return ({ write, root, thread }: { readonly write: Write; readonly root: string; readonly thread: string }) =>
        invoke(write, placeOf(root, thread)).pipe(
          Effect.map(written => VcsHistoryMessage.Wrote({ write, output: written.output })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.WriteFailed({ problem: problemOf(error) }))),
        )
    }),
  )
}

const mask = {
  display: 'inline-block',
  flex: 'none',
  width: '14px',
  height: '14px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskSize: 'contain',
  maskPosition: 'center',
} as const

/** The toolbar's and the chips' glyphs (Lucide shapes, as DSH draws them). */
const glyphs = {
  refresh: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 12a9 9 0 1 1-9-9c2.5 0 4.8 1 6.5 2.7L21 8'/%3E%3Cpath d='M21 3v5h-5'/%3E%3C/svg%3E")`,
  }),
  eyeOff: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10.7 5.1A10.7 10.7 0 0 1 22 12a13 13 0 0 1-1.7 2.7'/%3E%3Cpath d='M14.1 14.2a3 3 0 0 1-4.2-4.2'/%3E%3Cpath d='M17.5 17.5A10.7 10.7 0 0 1 2 12a13.2 13.2 0 0 1 4.5-5.5'/%3E%3Cpath d='m2 2 20 20'/%3E%3C/svg%3E")`,
  }),
  eye: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z'/%3E%3Ccircle cx='12' cy='12' r='3'/%3E%3C/svg%3E")`,
  }),
  locate: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 12h3M19 12h3M12 2v3M12 19v3'/%3E%3Ccircle cx='12' cy='12' r='7'/%3E%3C/svg%3E")`,
  }),
  filter: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18M7 12h10M10 18h4'/%3E%3C/svg%3E")`,
  }),
  search: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='8'/%3E%3Cpath d='m21 21-4.3-4.3'/%3E%3C/svg%3E")`,
  }),
  // The row's own actions (jj-view's hover bar): describe, new child, abandon.
  describe: css.class(mask, {
    width: '12px',
    height: '12px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z'/%3E%3C/svg%3E")`,
  }),
  newChange: css.class(mask, {
    width: '12px',
    height: '12px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 12h14M12 5v14'/%3E%3C/svg%3E")`,
  }),
  abandon: css.class(mask, {
    width: '12px',
    height: '12px',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6'/%3E%3C/svg%3E")`,
  }),
  /** Who wrote each revision: the kit's glyph set has only the crowd (`icons.ts`'s `users`), so its single person joins this bar's set. */
  person: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2'/%3E%3Ccircle cx='12' cy='7' r='4'/%3E%3C/svg%3E")`,
  }),
}

const styles = {
  panel: css.class({ containerType: 'inline-size', display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%', color: 'fg' }),
  head: css.class({ paddingInline: 1.5, paddingBlock: 1, phone: { paddingBlock: 0.5 } }),
  toolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flexWrap: 'wrap',
    '& button[data-vcs-action], & [data-select-field]': { borderRadius: 'sm' },
    phone: { '& button[data-vcs-action], & [data-select-field]': { minWidth: 'tap', minHeight: 'tap' } },
  }),
  scope: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flex: '1 1 144px', minWidth: 0 }),
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flexWrap: 'wrap',
    paneTight: { '& button[data-vcs-action]': { paddingInline: 0.75 } },
    phone: { gap: 0 },
  }),
  writeAction: css.class({ phone: { display: 'none' } }),
  /** DSH's phone header: the picker, Refresh and ⋯; the tool badge and Show landed wait for a wider pane. */
  wideOnly: css.class({ phone: { display: 'none' } }),
  /** ⋯ on every width: the empty revisions' toggle lives there; on a phone the writes and Show landed join it. */
  actionOverflow: css.class({ display: 'inline-flex' }),
  /** A ⋯ entry the toolbar already shows on a wider pane (the writes, Show landed). */
  phoneEntry: css.class({ display: 'none', phone: { display: 'flex' } }),
  /** The check of a ⋯ entry that is a setting: a fixed column, so the labels line up checked or not. */
  check: css.class({ display: 'inline-flex', justifyContent: 'center', width: '14px', flex: 'none', color: 'fg-muted' }),
  checkLabel: css.class({ flex: '1 1 auto', minWidth: 0 }),
  square: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active' },
    phone: { width: 'tap', height: 'tap' },
    touch: { width: 'tap', height: 'tap' },
  }),
  lead: css.class({ display: 'inline-flex', alignItems: 'center', paddingInline: 0.5, color: 'fg-muted' }),
  /**
   * Show landed: the words on the toolbar, so the control says what it does (an eye alone would not), and its pressed face
   * is the eye buttons' filled one, so a glance says which view the graph draws.
   */
  landed: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    height: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: '2xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  }),
  /** Which tool reads the repository: a quiet mono tag beside the picker, like a revision row's badges. */
  kind: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    height: '20px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'xs',
    fontFamily: 'mono',
    fontSize: '3xs',
    fontWeight: 'medium',
    color: 'fg-muted',
  }),
  sentinel: css.class({ height: '1px' }),
  /**
   * The hidden state said where the landed revisions would be: under the last row, "N landed hidden · Show", so the
   * graph never reads as the whole history while part of it is left out.
   */
  landedRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  /** The phone's header says the same as a count beside ⋯, since the toolbar's toggle waits for a wider pane there. */
  landedChip: css.class({
    display: 'none',
    alignItems: 'center',
    flex: 'none',
    height: '24px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: '2xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { display: 'inline-flex' },
  }),
  picker: css.class({ flex: '1 1 auto', minWidth: 0 }),
  chips: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    paddingInline: 1,
    paddingBlock: 0.25,
    '& button': { borderRadius: 'sm' },
    phone: { '& button': { minHeight: 'tap', minWidth: 'tap' } },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    minWidth: 0,
  }),
  chipsEnd: css.class({ marginLeft: 'auto', display: 'flex', flex: 'none', gap: 0.25 }),
  /** The target picker's trigger: a quiet ghost button, as wide as the landmark it names. */
  target: css.class({ gap: 0.75, minWidth: 0, maxWidth: '100%', color: 'fg-muted', _hover: { color: 'fg' }, '&[data-popup-open]': { color: 'fg' } }),
  chevron: css.class({ flex: 'none', fontSize: 'xs', color: 'fg-subtle' }),
  field: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    height: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    phone: { height: 'tap', fontSize: 'base' },
  }),
  fieldRow: css.class({ display: 'flex', gap: 0.75, paddingInline: 1.5, paddingBlock: 0.75, borderBottom: '1px solid var(--notre-color-border)' }),
  empty: css.class({ display: 'flex', alignItems: 'center', gap: 1, padding: 1.5, color: 'fg-muted', fontSize: 'sm' }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.5,
    borderBlock: '1px solid var(--notre-color-border)',
    fontSize: 'xs',
    '&[data-tone="danger"]': { borderBlockColor: 'danger' },
  }),
  cardHead: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 0.75, rowGap: 0.25, margin: 0 }),
  cardTitle: css.class({ fontWeight: 'semibold' }),
  cardWord: css.class({ color: 'fg-muted' }),
  cardRef: css.class({ fontFamily: 'mono', overflowWrap: 'anywhere' }),
  cardList: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    maxHeight: '128px',
    overflowY: 'auto',
    margin: 0,
    paddingLeft: 0,
    listStyle: 'none',
  }),
  cardItem: css.class({ display: 'flex', gap: 1, minWidth: 0 }),
  cardItemText: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  cardItemId: css.class({ flex: 'none', color: 'fg-muted' }),
  cardSummary: css.class({ margin: 0, color: 'fg-muted' }),
  /** The workspaces whose own checkout this rewrite moves: named before the press, never only discovered after it. */
  cardWarn: css.class({ margin: 0, paddingInline: 1.5, color: 'fg-muted', fontWeight: 'medium' }),
  cardNote: css.class({
    margin: 0,
    padding: 1,
    borderRadius: 'xs',
    backgroundColor: 'bg',
    fontFamily: 'mono',
    fontSize: '3xs',
    lineHeight: 'snug',
    whiteSpace: 'pre-wrap',
  }),
  cardActions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 1, flexWrap: 'wrap' }),
  status: css.class({
    margin: 0,
    paddingInline: 1.5,
    paddingBottom: 0.75,
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  hint: css.class({ margin: 0, paddingInline: 1.5, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  fetched: css.class({ margin: 0, paddingInline: 1.5, paddingBlock: 0.25, color: 'fg-muted', fontSize: 'xs' }),
  list: css.class({ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    // A row's own actions take no room: they are drawn over its right end while the pointer is on the row or on them, or
    // while the focus is in either — reaching for an icon must not make it vanish. Scoped to the row's own button and its
    // bar, so an open detail below shows nothing, and `:focus-visible`, so a mouse click that opens a revision gives its
    // age and id back.
    hoverable: {
      '&:has(> button:hover) [data-vcs-quick-bar], &:has(> [data-vcs-quick-bar]:hover) [data-vcs-quick-bar]': { opacity: 1, pointerEvents: 'auto' },
      '&:has(> button:hover) [data-age], &:has(> button:hover) [data-change-id], &:has(> [data-vcs-quick-bar]:hover) [data-age], &:has(> [data-vcs-quick-bar]:hover) [data-change-id]':
        { opacity: 0 },
    },
    '&:has(> button:focus-visible) [data-vcs-quick-bar], &:has(> [data-vcs-quick-bar]:focus-within) [data-vcs-quick-bar]': {
      opacity: 1,
      pointerEvents: 'auto',
    },
    '&:has(> button:focus-visible) [data-age], &:has(> button:focus-visible) [data-change-id], &:has(> [data-vcs-quick-bar]:focus-within) [data-age], &:has(> [data-vcs-quick-bar]:focus-within) [data-change-id]':
      { opacity: 0 },
  }),
  quickBar: css.class({
    position: 'absolute',
    insetInlineEnd: '12px',
    top: '0px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    height: '28px',
    // Hidden without leaving the tab order: `opacity` and `pointer-events` keep Tab able to reach an icon, which the rule
    // above then reveals, while `visibility` would have taken the bar out of the keyboard's way for good.
    opacity: 0,
    pointerEvents: 'none',
    phone: { display: 'none' },
    touch: { display: 'none' },
  }),
  /** Why a verb is not offered here: it is not rendered as a button, the words take its place. */
  quickReason: css.class({ paddingInlineEnd: '2px', color: 'fg-subtle', fontSize: '3xs', whiteSpace: 'nowrap' }),
  row: css.class({
    display: 'flex',
    alignItems: 'stretch',
    gap: 0.5,
    width: '100%',
    minHeight: '28px',
    paddingLeft: 0,
    paddingRight: 1.5,
    paddingBlock: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    // A marked revision is one of several the bar acts on; the bar itself states how many, so the tint is never the only cue.
    '&[data-marked="true"]': { backgroundColor: 'accent-subtle' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active' },
    '[data-drop-over="true"] > &': {
      backgroundColor: 'accent-subtle',
      outlineWidth: '1px',
      outlineStyle: 'solid',
      outlineColor: 'accent',
      outlineOffset: '-1px',
    },
    '[data-confirming="true"] > &': { outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'border-strong', outlineOffset: '-1px' },
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  rebaseLabel: css.class({ flex: 'none', whiteSpace: 'nowrap', fontWeight: 'medium', fontSize: 'xs', pointerEvents: 'none' }),
  avatar: css.class({ alignSelf: 'center' }),
  body: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    flex: '1 1 auto',
    minWidth: 0,
    paddingBlock: 0.5,
    borderBottom: '1px solid var(--notre-color-border)',
  }),
  /** The bar over a selection: how many revisions, the one verb they all allow, and the way out. Above the list's fold. */
  marks: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flexWrap: 'wrap',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg-raised',
    // Select mode makes the bar a phone's too: its verbs are 44 px targets there, and its end clears the floating New
    // button, which sits over the panel's bottom edge (the Settings tools' 72 px rule).
    phone: {
      paddingBlock: 1,
      '& button': { minHeight: 'tap', minWidth: 'tap' },
      'body:has(#phone-nav:not([data-phone-dock]) [data-phone-new]) &': { paddingInlineEnd: '72px' },
    },
  }),
  marksCount: css.class({ fontWeight: 'medium', fontVariantNumeric: 'tabular-nums', fontSize: 'sm' }),
  marksReason: css.class({ flex: '1 1 160px', minWidth: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  refusedLine: css.class({ display: 'flex', alignItems: 'baseline' }),
  refusedTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  marksActions: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, marginInlineStart: 'auto' }),
  age: css.class({
    flex: 'none',
    width: '32px',
    marginLeft: 'auto',
    textAlign: 'right',
    color: 'fg-subtle',
    fontSize: '3xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  detailRow: css.class({ display: 'flex', backgroundColor: 'bg-raised' }),
  detail: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-raised',
  }),
  description: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'sm', lineHeight: 'code', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  meta: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono', overflowWrap: 'anywhere' }),
  files: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.25 }),
  fileItem: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  file: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '26px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  fileName: css.class({ fontWeight: 'medium', overflowWrap: 'anywhere' }),
  fileFolder: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  folder: css.class({ paddingInline: 0.5, paddingTop: 0.5, color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  counts: css.class({ marginLeft: 'auto', flex: 'none', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  added: css.class({ color: 'success-ink' }),
  removed: css.class({ color: 'danger-ink' }),
  detailActions: css.class({ display: 'flex', gap: 0.5, flexWrap: 'wrap' }),
  filesHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 'sm' }),
  filesTitle: css.class({ fontWeight: 'medium' }),
  segmented: css.class({ display: 'inline-flex', gap: 0.25, '& > [aria-pressed="true"]': { backgroundColor: 'bg-active' } }),
  fold: css.class({ fontSize: 'sm' }),
  menuEntry: css.class({ '&[aria-disabled="true"]': { opacity: 0.45, cursor: 'default' } }),
  draft: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, paddingBlock: 1, paddingInline: 2, backgroundColor: 'bg-raised' }),
  textarea: css.class({
    minHeight: '88px',
    paddingInline: 1,
    paddingBlock: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
    resize: 'vertical',
    phone: { fontSize: 'base' },
  }),
  pick: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    marginInline: 1.5,
    marginBlock: 0.5,
    paddingBlock: 0.5,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'md',
    fontSize: 'sm',
  }),
  foldSummary: css.class({ cursor: 'pointer', color: 'fg-muted', paddingBlock: 0.5, phone: { minHeight: 'tap', display: 'flex', alignItems: 'center' } }),
  fileStatus: css.class({
    flex: 'none',
    width: '1.5ch',
    color: 'fg-muted',
    '&[data-status="added"]': { color: 'success-ink' },
    '&[data-status="deleted"]': { color: 'danger-ink' },
  }),
}

/** A file's status as the one letter jj and git print. */
const statusLetter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C' } satisfies Record<VcsFileChange['status'], string>

/** The text search a person typed, over what a row shows and its ids. */
const matches = (revision: VcsRevision, query: string): boolean => {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return [
    revision.description,
    revision.changeId,
    revision.commitId,
    revision.author,
    ...revision.bookmarks.map(ref => ref.name),
    ...revision.workspaces.flatMap(workspace => [workspace.name, workspace.label]),
  ]
    .join('\n')
    .toLowerCase()
    .includes(needle)
}

const VcsHistoryModel = Schema.Struct({
  /** The repository the picker named; null reads the panel's own thread, else the focused thread's. */
  root: Schema.NullOr(Schema.String),
  /**
   * The page's project scope: `null` while it is off and the picker chooses; a project path reads that project and hides
   * the picker; `''` (All) names no one repository, so the panel follows its thread with the picker hidden.
   */
  scoped: Schema.NullOr(Schema.String),
  /** Opened on a project page's History tab: its `project` param pins the root and page scope is ignored. */
  pinned: Schema.Boolean,
  /** The layout's bubble projects (VP12, VP18): the picker offers only these; `null` when the layout names none. */
  layoutProjects: Schema.NullOr(Schema.Array(Schema.String)),
  /** The panel's own thread (`threadId`), `''` for one that follows the focused thread. */
  ownThread: Schema.String,
  /** The page's focused thread, `''` for none. */
  followed: Schema.String,
  /** The project the server was started with (an explicit `--project`): read when no thread names a repository. */
  serverProject: Schema.NullOr(Schema.String),
  /** `Opened` came: nothing is read before the panel knows its pick and its thread. */
  opened: Schema.Boolean,
  log: Schema.NullOr(Log),
  /** When the log was read: every row's age is measured from it, so a redraw never changes one. */
  now: Schema.Number,
  /** When the repository last fetched (`vcs.lastFetch`), `null` when it never did; `fetchedKnown` is false before one read. */
  fetchedAt: Schema.NullOr(Schema.Int),
  fetchedKnown: Schema.Boolean,
  /** The repository's pull requests, for the `#N` chip on their revisions. */
  pulls: Schema.Array(PullRequestRowSchema),
  roots: Schema.Array(RootOption),
  loading: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  selected: Schema.NullOr(Schema.String),
  /** The revisions marked for the bar's one verb (Shift or Cmd/Ctrl on a row), by change id, in the order marked. */
  marked: Schema.Array(Schema.String),
  /**
   * Where Shift's range starts: the row the last mark press named, so a range after a Cmd press grows from that row
   * rather than from the open revision (Linear's anchor).
   */
  markAnchor: Schema.NullOr(Schema.String),
  /** Select mode (⋯ Select revisions): a plain press marks a row instead of opening it, until Done or Clear. */
  selecting: Schema.Boolean,
  /** The bar's confirmation is open: the next press abandons the marked revisions. */
  abandoning: Schema.Boolean,
  /** The bar's Describe… form is open with this text: Save gives every marked revision this description. */
  describing: Schema.NullOr(Schema.String),
  cursor: Schema.String,
  detail: Schema.NullOr(Detail),
  detailProblem: Schema.NullOr(Problem),
  searching: Schema.Boolean,
  query: Schema.String,
  filtering: Schema.Boolean,
  revset: Schema.String,
  /** Push asked for its confirmation: nothing is sent until the person confirms. */
  confirmingPush: Schema.Boolean,
  writing: Schema.NullOr(Write),
  notice: Schema.String,
  /** The revision the panel was opened on, until a log that holds it selects it; `''` once done or for none. */
  focus: Schema.String,
  hideEmpty: Schema.Boolean,
  showAvatars: Schema.Boolean,
  /** The trunk's landed revisions are shown, not the default: VisualJJ's work-in-progress view hides everything the trunk holds. */
  showLanded: Schema.Boolean,
  /** How many revisions the view reads: grows a page at a time as the list's end comes into view. */
  limit: Schema.Number,
  /** The patches open under the selected revision, each read once when opened. */
  patches: Schema.Array(Patch),
  /** Changed files as a folder tree instead of a flat list. */
  tree: Schema.Boolean,
  rowMenu: Schema.NullOr(Schema.Struct({ changeId: Schema.String, x: Schema.Number, y: Schema.Number })),
  draft: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(['describe', 'bookmark', 'tag']), changeId: Schema.String, text: Schema.String })),
  /** Rebase branch onto…: the revision whose branch moves, until a destination row is pressed. */
  picking: Schema.NullOr(Schema.String),
  rewriting: Schema.Boolean,
  /** A rewrite that moves history, shown as a card under its row until the person confirms or cancels it. */
  pending: Schema.NullOr(Rewrite),
  /** The row a drag is over, drawn as the drop's destination. */
  dropOver: Schema.NullOr(Schema.String),
  draggedRevision: Schema.NullOr(Schema.String),
  /** The landmark picker's menu is open, and the landmark last picked from it (`''` for none). */
  targetOpen: Schema.Boolean,
  actionsOpen: Schema.Boolean,
  target: Schema.String,
})
type VcsHistoryModel = typeof VcsHistoryModel.Type

/** One mount value for every draw: a fresh one each render would observe again. `ReachEdge` reads ahead of the end. */
const reachEnd = ReachEdge({ edge: 'end' }).pipe(Mount.map(() => VcsHistoryMessage.ReachedEnd()))

const VcsHistoryDef = Html.component({ name: 'VcsHistory', model: VcsHistoryModel, message: VcsHistoryMessage, events: IslandEvents })

const rowRef = (commitId: string) => Html.ref(`VcsRow-${commitId}`, 'button')
const searchRef = Html.ref('VcsSearch', 'input')
const searchButtonRef = Html.ref('VcsSearchButton', 'button')
const visibleRevisions = (model: VcsHistoryModel) => (model.log?.revisions ?? []).filter(revision => matches(revision, model.query))
/** The confirm card's verb: focused when the card opens, so Enter confirms and Escape cancels. */
const confirmRef = Html.ref('VcsConfirmRewrite', 'button')

const escapeCancels = ({ key }: { readonly key: string }) => (key === 'Escape' ? VcsHistoryMessage.CancelledRewrite() : undefined)

/** DSH's inline confirm (r11-img8): what will happen in words, the revisions it takes along, then Cancel and the verb. */
const confirmCard = VcsHistoryDef.fragment((h, model: VcsHistoryModel, preview: RewritePreview) => {
  const ref = (named: RewritePreview['from']) => (named === null ? null : h.code.class(styles.cardRef).children(`${named.id} · ${named.description}`))
  return h.section
    .attr('role', 'group')
    .attr('aria-label', `Confirm: ${preview.summary}`)
    .attr('data-vcs-confirm-rewrite', preview.kind)
    .attr('data-tone', preview.tone)
    .class(styles.card)
    .on('keydown', escapeCancels)
    .children(
      h.p
        .class(styles.cardHead)
        .children(
          h.strong.class(styles.cardTitle).children(preview.title),
          !(preview.from === null || preview.onto === null) && h.span.class(styles.cardWord).children('from'),
          ref(preview.from),
          preview.onto !== null && h.span.class(styles.cardWord).children('onto'),
          ref(preview.onto),
        ),
      preview.revisions.length !== 0 &&
        h.ol
          .attr('aria-label', 'Revisions that move')
          .attr('data-vcs-moving', String(preview.revisions.length + preview.more))
          .class(styles.cardList)
          .children(
            ...preview.revisions.map(revision =>
              h.li
                .key(revision.id)
                .class(styles.cardItem)
                .children(
                  h.span.class(styles.cardItemText).children(revision.description),
                  h.code.class(classes(styles.cardItemId, idText)).children(revision.id),
                ),
            ),
            preview.more !== 0 && h.li.key('more').class(styles.cardWord).children(`and ${preview.more} more`),
          ),
      h.p.attr('role', 'status').class(styles.cardSummary).children(preview.summary),
      preview.moved.length !== 0 && h.p.attr('data-vcs-moved', preview.moved.join(' ')).class(styles.cardWarn).children(movedWords(preview.moved)),
      h.pre.class(styles.cardNote).children(preview.note),
      h.div.class(styles.cardActions).children(
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledRewrite() })
          .attr('data-vcs-action', 'cancel-rewrite')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
        Button(h, { props: { type: 'button', disabled: model.rewriting }, onPress: VcsHistoryMessage.ConfirmedRewrite() })
          .ref(confirmRef)
          .attr('data-vcs-action', 'confirm-rewrite')
          .class(preview.tone === 'danger' ? buttonClasses.danger : buttonClasses.primarySm)
          .children(preview.verb),
      ),
    )
})

/** The card under this row, when the pending rewrite anchors here. */
const pendingCard = VcsHistoryDef.fragment((h, model: VcsHistoryModel, changeId: string) => {
  const pending = model.pending
  if (pending === null || RewriteConfirm.anchor(pending) !== changeId) return null
  const preview = RewriteConfirm.preview(model.log?.revisions ?? [], pending, model.log?.vcs ?? 'jj')
  return !(preview === null || typeof preview === 'string') && confirmCard(h, model, preview)
})

/** The revisions around one: what the panel reads when the revision it was opened on is not in the current view. */
const aroundRevset = (vcs: VcsKind, revision: string) => (vcs === 'jj' ? `ancestors(${revision}, 8) | descendants(${revision}, 8)` : revision)

const focusedOn = (revision: VcsRevision, focus: string) => revision.changeId.startsWith(focus) || revision.commitId.startsWith(focus)

/** A file's place in the tree view: its folder, and the name the row shows. */
const splitPath = (path: string) => {
  const shown = path.split(' => ').at(-1) ?? path
  const slash = shown.lastIndexOf('/')
  return { folder: slash === -1 ? '' : shown.slice(0, slash), name: shown.slice(slash + 1) }
}

const patchOf = (model: VcsHistoryModel, changeId: string, path: string) => model.patches.find(patch => patch.changeId === changeId && patch.path === path)

const openPatch = VcsHistoryDef.fragment((h, _model: VcsHistoryModel, patch: Patch, label: string) => {
  if (patch.problem !== null) return h.p.attr('role', 'alert').class(inlineError).children(patch.problem.message)
  if (patch.patch === null) return PanelParts.loading(h, { label: 'Reading the patch…', rows: 4, marker: 'data-vcs-patch-loading' })
  return patchView(h, { patch: patch.patch, truncated: patch.truncated, label })
})

const fileRow = VcsHistoryDef.fragment((h, model: VcsHistoryModel, changeId: string, file: VcsFileChange) => {
  const where = splitPath(file.path)
  const open = patchOf(model, changeId, file.path)
  return h.li
    .key(file.path)
    .attr('data-vcs-file', file.path)
    .class(styles.fileItem)
    .children(
      h.button
        .attr('type', 'button')
        .attr('aria-expanded', String(open !== undefined))
        .attr('data-tip', file.path)
        .attr('data-tip-side', 'bottom')
        .class(styles.file)
        .on('click', () => VcsHistoryMessage.ToggledPatch({ path: file.path }))
        .children(
          h.span.attr('data-status', file.status).class(styles.fileStatus).children(statusLetter[file.status]),
          h.span.class(styles.fileName).children(where.name),
          !(model.tree || where.folder === '') && h.span.class(styles.fileFolder).children(where.folder),
          file.additions !== null &&
            h.span
              .attr('data-vcs-counts', `+${file.additions} -${file.deletions ?? 0}`)
              .class(styles.counts)
              .children(h.span.class(styles.added).children(`+${file.additions}`), ' ', h.span.class(styles.removed).children(`-${file.deletions ?? 0}`)),
        ),
      open !== undefined && openPatch(h, model, open, `Patch of ${file.path}`),
    )
})

/** The tree view: each folder once, then its files, in the order the revision lists them. */
const treeRows = VcsHistoryDef.fragment((h, model: VcsHistoryModel, changeId: string, files: ReadonlyArray<VcsFileChange>) => {
  const folders = [...new Set(files.map(file => splitPath(file.path).folder))].toSorted()
  return folders.flatMap(folder => [
    h.li
      .key(`folder:${folder}`)
      .attr('data-vcs-folder', folder)
      .class(styles.folder)
      .children(folder === '' ? '(root)' : `${folder}/`),
    ...files.filter(file => splitPath(file.path).folder === folder).map(file => fileRow(h, model, changeId, file)),
  ])
})

const detailView = VcsHistoryDef.fragment((h, model: VcsHistoryModel, revision: VcsRevision) => {
  const detail = model.detail?.changeId === revision.changeId ? model.detail : null
  const problem = model.detailProblem
  const whole = patchOf(model, revision.changeId, '')
  const files = detail?.files ?? []
  const totals = files.every(file => file.additions !== null)
    ? { additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0), deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0) }
    : null
  return h.div
    .attr('data-vcs-detail', revision.changeId)
    .attr('aria-busy', String(detail === null && problem === null))
    .class(styles.detail)
    .children(
      problem === null ? [] : h.p.attr('role', 'alert').class(inlineError).children(problem.message),
      detail === null
        ? h.p.class(settingsNote).children(problem === null ? 'Reading the revision…' : problem.hint)
        : [
            h.pre
              .attr('data-vcs-description', '')
              .class(styles.description)
              .children(detail.description === '' ? 'No description' : detail.description),
            h.p
              .class(styles.meta)
              .children(
                `${revision.author === '' ? 'no author' : revision.author} · Changed ${TextKit.age({ now: model.now, at: revision.timestamp, style: 'detail' })} · `,
                h.span.class(idText).children(revision.commitId.slice(0, 12)),
              ),
            h.div.class(styles.detailActions).children(
              Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledPatch({ path: '' }) })
                .attr('data-vcs-action', 'full-diff')
                .attr('aria-pressed', String(whole !== undefined))
                .class(buttonClasses.secondarySm)
                .children('All changes'),
              // The plugins' revision entries as buttons too: a phone has no right click.
              ...(model.log === null ? [] : revisionEntries(model.log, revision)).map(entry =>
                Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.PickedRevisionEntry(pageMenuItems.runArgs(entry)) })
                  .key(entry.value)
                  .attr('data-vcs-entry', entry.value)
                  .class(buttonClasses.secondarySm)
                  .children(entry.label),
              ),
            ),
            h.div.class(styles.filesHead).children(
              h.span.class(styles.filesTitle).children('Changed files'),
              h.span.attr('data-vcs-file-count', String(files.length)).class(styles.fileFolder).children(String(files.length)),
              h.span
                .attr('role', 'group')
                .attr('aria-label', 'File list')
                .class(styles.segmented)
                .children(
                  Button(h, { props: { type: 'button' }, onPress: model.tree ? VcsHistoryMessage.ToggledTree() : undefined })
                    .attr('data-vcs-files-view', 'flat')
                    .attr('aria-pressed', String(!model.tree))
                    .class(buttonClasses.ghostSm)
                    .children('Flat'),
                  Button(h, { props: { type: 'button' }, onPress: model.tree ? undefined : VcsHistoryMessage.ToggledTree() })
                    .attr('data-vcs-files-view', 'tree')
                    .attr('aria-pressed', String(model.tree))
                    .class(buttonClasses.ghostSm)
                    .children('Tree'),
                ),
              totals !== null &&
                h.span
                  .class(styles.counts)
                  .children(h.span.class(styles.added).children(`+${totals.additions}`), ' ', h.span.class(styles.removed).children(`-${totals.deletions}`)),
            ),
            files.length === 0
              ? h.p.attr('data-vcs-files', '0').class(settingsNote).children('No files changed')
              : h.ul
                  .attr('data-vcs-files', String(files.length))
                  .class(styles.files)
                  .children(...(model.tree ? treeRows(h, model, revision.changeId, files) : files.map(file => fileRow(h, model, revision.changeId, file)))),
            h.details
              .attr('data-vcs-patch-fold', '')
              .attr('open', whole === undefined ? undefined : '')
              .class(styles.fold)
              .children(
                h.summary
                  .class(styles.foldSummary)
                  .on('click', () => VcsHistoryMessage.ToggledPatch({ path: '' }), { preventDefault: true })
                  .children('Patch'),
                whole !== undefined && openPatch(h, model, whole, `Patch of ${revision.shortId}`),
              ),
          ],
    )
})

/** A verb a row offers on hover, its glyph and whether the guard has a say about it. */
interface QuickAction {
  readonly action: string
  readonly label: string
  readonly glyph: string
  readonly rewrite: boolean
}

/**
 * The verbs a row offers without a menu, the most used of the menu's second group (jj-view's hover bar): the one that
 * changes the revision, the one that starts work on it, and the one that drops it. `new` only adds a revision, so the
 * guard never refuses it.
 */
const quickActions: ReadonlyArray<QuickAction> = [
  { action: 'describe', label: 'Describe…', glyph: glyphs.describe, rewrite: true },
  { action: 'new', label: 'New change here', glyph: glyphs.newChange, rewrite: false },
  { action: 'abandon', label: 'Abandon…', glyph: glyphs.abandon, rewrite: true },
]

/**
 * A row's own actions, in the row's box so showing them moves nothing and changes no height. One the guard refuses is
 * not drawn as a button: the words that say why take its place, so a revision on main or held by another workspace never
 * shows a verb that would be refused. A touch screen shows none of it: the row menu stays the way in there.
 *
 * Only the row that holds the list's one tab stop keeps its verbs in the tab order: the others answer the pointer, so a
 * long history costs one Tab per row instead of four.
 */
const quickBar = VcsHistoryDef.fragment((h, _model: VcsHistoryModel, revision: VcsRevision, tabbable: boolean) => {
  const refusal = rewriteRefusal(revision)
  return h.span
    .attr('data-vcs-quick-bar', '')
    .attr('aria-label', `Actions for ${revision.shortId}`)
    .class(styles.quickBar)
    .children(
      refusal === '' ? [] : h.span.attr('data-vcs-quick-reason', '').attr('data-tip', refusal).class(styles.quickReason).children(refusal),
      ...quickActions
        .filter(action => !action.rewrite || refusal === '')
        .map(action =>
          Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.PickedQuickAction({ changeId: revision.changeId, action: action.action }) })
            .attr('data-vcs-quick', action.action)
            .attr('tabindex', tabbable ? '0' : '-1')
            .attr('aria-label', action.label)
            .attr('data-tip', action.label)
            .attr('data-tip-side', 'bottom')
            .class(buttonClasses.iconSm)
            .children(h.span.attr('aria-hidden', 'true').class(action.glyph)),
        ),
    )
})

const oneRevision = (count: number) => (count === 1 ? 'revision' : 'revisions')

/** The marked revisions the view lists, in its own order: a mark a filtered view leaves out acts on nothing. */
const markedRevisions = (model: VcsHistoryModel): ReadonlyArray<VcsRevision> =>
  visibleRevisions(model).flatMap(revision => (model.marked.includes(revision.changeId) ? [revision] : []))

/** The bar's verb, focused when the confirmation opens, so Enter confirms and Escape cancels. */
const abandonRef = Html.ref('VcsMarksAbandon', 'button')

/** The bar's Describe… field, focused when its form opens. */
const describeRef = Html.ref('VcsMarksDescribe', 'textarea')

/** The most revisions one press may carry: `vcs.abandon.set` takes 20, and the bar says so before the press. */
const mostMarks = 20

/**
 * The confirmation over a selection: exactly which revisions leave the history, in words, then Cancel and the verb. The
 * same second press the row's card asks for, and the same Undo in the toolbar afterwards.
 */
const abandonSetCard = VcsHistoryDef.fragment((h, model: VcsHistoryModel, marked: ReadonlyArray<VcsRevision>) => {
  const moved = workspacesOnTop(
    model.log?.revisions ?? [],
    marked.map(revision => revision.changeId),
  )
  return h.section
    .attr('role', 'group')
    .attr('aria-label', `Confirm: abandon ${marked.length} ${oneRevision(marked.length)}`)
    .attr('data-vcs-confirm-abandon-set', String(marked.length))
    .class(styles.card)
    .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.CancelledMarksAbandon() : undefined))
    .children(
      h.p.class(styles.cardHead).children(h.strong.class(styles.cardTitle).children(`Abandon ${marked.length} ${oneRevision(marked.length)}`)),
      h.ol
        .attr('aria-label', 'Revisions that leave')
        .class(styles.cardList)
        .children(
          ...marked.map(revision =>
            h.li
              .key(revision.changeId)
              .class(styles.cardItem)
              .children(
                h.span.class(styles.cardItemText).children(revision.description === '' ? (revision.empty ? 'wip' : 'No description') : revision.description),
                h.code.class(classes(styles.cardItemId, idText)).children(revision.shortId),
              ),
          ),
        ),
      moved.length !== 0 && h.p.attr('data-vcs-moved', moved.join(' ')).class(styles.cardWarn).children(movedWords(moved)),
      h.p.class(styles.cardSummary).children('They leave the history and their children move onto their parents. Undo in the toolbar brings them back.'),
      h.div.class(styles.cardActions).children(
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledMarksAbandon() })
          .attr('data-vcs-action', 'cancel-abandon-set')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
        Button(h, { props: { type: 'button', disabled: model.rewriting }, onPress: VcsHistoryMessage.ConfirmedMarksAbandon() })
          .ref(abandonRef)
          .attr('data-vcs-action', 'confirm-abandon-set')
          .class(buttonClasses.danger)
          .children(`Abandon ${marked.length}`),
      ),
    )
})

/**
 * The bar's Describe…: one description for every marked revision, the row's Describe… field and Save, Cancel and Escape.
 * The list says which revisions take it, as the abandon card does, so Save is never a guess.
 */
const describeSetForm = VcsHistoryDef.fragment((h, model: VcsHistoryModel, marked: ReadonlyArray<VcsRevision>, text: string) =>
  h.form
    .attr('aria-label', `Describe ${marked.length} ${oneRevision(marked.length)}`)
    .attr('data-vcs-describe-set', String(marked.length))
    .class(styles.card)
    .on('submit', () => VcsHistoryMessage.SubmittedMarksDescribe())
    .children(
      h.p.class(styles.cardHead).children(h.strong.class(styles.cardTitle).children(`Describe ${marked.length} ${oneRevision(marked.length)}`)),
      h.ol
        .attr('aria-label', 'Revisions that take this description')
        .class(styles.cardList)
        .children(
          ...marked.map(revision =>
            h.li
              .key(revision.changeId)
              .class(styles.cardItem)
              .children(
                h.span.class(styles.cardItemText).children(revision.description === '' ? (revision.empty ? 'wip' : 'No description') : revision.description),
                h.code.class(classes(styles.cardItemId, idText)).children(revision.shortId),
              ),
          ),
        ),
      h.textarea
        .ref(describeRef)
        .attr('rows', '3')
        .attr('aria-label', 'Description')
        .class(styles.textarea)
        .value(text)
        .on('input', ({ value }) => VcsHistoryMessage.TypedMarksDescribe({ text: value })),
      h.p.class(styles.cardSummary).children('Each one’s whole description is replaced. Undo in the toolbar brings the old ones back.'),
      h.div.class(styles.cardActions).children(
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledMarksDescribe() })
          .attr('data-vcs-action', 'cancel-describe-set')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
        Button(h, { props: { type: 'submit', disabled: model.rewriting } })
          .attr('data-vcs-action', 'save-describe-set')
          .class(buttonClasses.primarySm)
          .children(`Describe ${marked.length}`),
      ),
    ),
)

/** Escape in the bar closes what is open first: the confirmation, then the description form, then the marks. */
const marksEscape = (model: VcsHistoryModel) => {
  if (model.abandoning) return VcsHistoryMessage.CancelledMarksAbandon()
  if (model.describing !== null) return VcsHistoryMessage.CancelledMarksDescribe()
  return VcsHistoryMessage.ClearedMarks()
}

/**
 * The bar over a selection (Linear's bulk bar): how many revisions are marked, the one verb every one of them allows,
 * and the way out. A revision the guard refuses keeps the verb off the bar, and the bar says which one and why.
 */
const marksBar = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const marked = markedRevisions(model)
  if (marked.length === 0 && !model.selecting) return null
  const refused = marked.flatMap(revision => {
    const why = rewriteRefusal(revision)
    return why === '' ? [] : [{ revision, why }]
  })
  const allowed = marked.length > 0 && refused.length === 0 && marked.length <= mostMarks
  const reason = allowed
    ? undefined
    : h.span
        .attr('data-vcs-marks-reason', '')
        .class(styles.marksReason)
        .children(
          ...(marked.length === 0
            ? ['Tap the revisions to change.']
            : refused.length === 0
              ? [`Change at most ${mostMarks} revisions at once.`]
              : refused.map(({ revision, why }) =>
                  h.span
                    .key(revision.changeId)
                    .class(styles.refusedLine)
                    .children('Can’t rewrite “', h.span.class(styles.refusedTitle).children(revision.description || 'No description'), `”: ${why}`),
                )),
        )
  const describe = allowed
    ? Button(h, { props: { type: 'button', disabled: model.rewriting }, onPress: VcsHistoryMessage.AskedMarksDescribe() })
        .attr('data-vcs-marks-action', 'describe')
        .class(buttonClasses.ghostSm)
        .children(`Describe ${marked.length}…`)
    : undefined
  const abandon = allowed
    ? Button(h, { props: { type: 'button', disabled: model.rewriting }, onPress: VcsHistoryMessage.AskedMarksAbandon() })
        .attr('data-vcs-marks-action', 'abandon')
        .class(buttonClasses.dangerGhost)
        .children(`Abandon ${marked.length}`)
    : undefined
  const clear = Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ClearedMarks() })
    .attr('data-vcs-marks-action', 'clear')
    .class(buttonClasses.ghostSm)
    .children(model.selecting ? 'Done' : 'Clear')
  return h.div
    .attr('role', 'toolbar')
    .attr('aria-label', 'Selected revisions')
    .attr('data-vcs-marks', String(marked.length))
    .class(styles.marks)
    .on('keydown', ({ key }) => (key === 'Escape' ? marksEscape(model) : undefined))
    .children(
      h.span.class(styles.marksCount).children(`${marked.length} ${oneRevision(marked.length)}`),
      ...(model.abandoning
        ? [abandonSetCard(h, model, marked)]
        : model.describing !== null
          ? [describeSetForm(h, model, marked, model.describing)]
          : [
              ...(reason === undefined ? [] : [reason]),
              h.span.class(styles.marksActions).children(...(describe === undefined ? [] : [describe]), ...(abandon === undefined ? [] : [abandon]), clear),
            ]),
    )
})

const rowView = VcsHistoryDef.fragment((h, model: VcsHistoryModel, revision: VcsRevision, tabbable: boolean) => {
  const movable = model.log?.vcs === 'jj' && !revision.immutable
  const rebaseHere = model.dropOver === revision.changeId && model.draggedRevision !== null && model.draggedRevision !== revision.changeId
  const selected = model.selected === revision.changeId
  const pullRequest = pullRequestNumberOf(revision, model.pulls)
  const marked = model.marked.includes(revision.changeId)
  return h.li
    .key(revision.commitId)
    .attr('data-vcs-revision', revision.changeId)
    .attr('data-drop-over', model.dropOver === revision.changeId ? 'true' : undefined)
    .attr('data-confirming', model.pending !== null && RewriteConfirm.anchor(model.pending) === revision.changeId ? 'true' : undefined)
    .class(styles.item)
    .dropTarget({ accepts: [dragTypes.bookmark, dragTypes.tag, dragTypes.revision], dropEffect: 'move' })
    .on('dragenter', () => VcsHistoryMessage.DragEntered({ changeId: revision.changeId }))
    .on('dragleave', () => VcsHistoryMessage.DragLeft({ changeId: revision.changeId }))
    .on('drop', ({ data }) => VcsHistoryMessage.Dropped({ changeId: revision.changeId, data }))
    .children(
      h.button
        .ref(rowRef(revision.commitId))
        .attr('type', 'button')
        .attr('tabindex', tabbable ? '0' : '-1')
        .attr('role', 'option')
        // A marked row is a selected option of a multi-select list; the open one is current, so both are announced.
        .attr('aria-selected', String(marked || selected))
        .attr('aria-current', selected ? 'true' : undefined)
        .attr('data-marked', String(marked))
        .attr('data-empty', String(revision.empty))
        .attr('data-working-copy', String(revision.workingCopy))
        .attr('data-tip', revision.description === '' ? revision.shortId : `${revision.shortId} ${revision.description}`)
        .attr('data-vcs-picking', model.picking === null ? undefined : String(model.picking === revision.changeId))
        .class(styles.row)
        .on('focus', () => VcsHistoryMessage.FocusedRow({ commitId: revision.commitId }))
        .on(
          'keydown',
          ({ key, shift }) => {
            if (key === 'ArrowUp' || key === 'ArrowDown') {
              const direction = key === 'ArrowUp' ? 'up' : 'down'
              return shift
                ? VcsHistoryMessage.ExtendedMark({ commitId: revision.commitId, direction })
                : VcsHistoryMessage.MoveRowFocus({ commitId: revision.commitId, direction })
            }
            if (key === ' ') return VcsHistoryMessage.ToggledMark({ changeId: revision.changeId, range: false })
            if (key === 'Escape') return VcsHistoryMessage.ClearedMarks()
            return undefined
          },
          { preventDefault: true },
        )
        // Shift marks a range, Cmd or Ctrl marks this one, and a plain click opens the revision as it always did.
        // In select mode (a phone's ⋯ Select revisions) a plain press marks the row too.
        .on('click', ({ shift, meta, ctrl }) =>
          shift || meta || ctrl || model.selecting
            ? VcsHistoryMessage.ToggledMark({ changeId: revision.changeId, range: shift })
            : VcsHistoryMessage.ClickedRow({ changeId: revision.changeId }),
        )
        // DSH's right-click menu, opened at the pointer.
        .on('contextmenu', ({ x, y }) => VcsHistoryMessage.OpenedRowMenu({ changeId: revision.changeId, x, y }), { preventDefault: true })
        // A mutable revision drags onto another row: its whole branch moves there (`vcs.rebase` branch).
        .draggable({ [dragTypes.revision]: revision.changeId }, { effectAllowed: movable ? 'move' : 'none' })
        .attr('draggable', movable ? 'true' : 'false')
        .on('dragstart', () => (movable ? VcsHistoryMessage.DraggedRevision({ changeId: revision.changeId }) : undefined))
        .on('dragend', () => VcsHistoryMessage.DraggedRevision({ changeId: null }))
        .children(
          // With the landed revisions left out, a lane into one would trail off into nothing: the lanes end at the last row.
          RevisionRow.graph(h, revision, { stubs: model.showLanded || model.revset.trim() !== '' }),
          model.showAvatars && authorAvatar(h, revision.author),
          h.span.class(styles.body).children(
            rebaseHere ? h.span.attr('data-vcs-rebase-here', '').class(styles.rebaseLabel).children('Rebase here') : [],
            // Local bookmarks (git: branches) and tags drag onto another row on either tool.
            RevisionRow.badges(h, revision, {
              draggable: model.log !== null,
              noun: refNoun(model.log?.vcs ?? 'jj'),
              ...(pullRequest === undefined ? {} : { pullRequest }),
            }),
            RevisionRow.summary(h, revision),
            h.span
              .attr('data-age', '')
              .attr('data-tip', TextKit.timestamp({ at: revision.timestamp }))
              .class(styles.age)
              .children(TextKit.age({ now: model.now, at: revision.timestamp, style: 'row' })),
            RevisionRow.changeId(h, revision),
          ),
        ),
      standsInForReads(model.log) ? [] : quickBar(h, model, revision, tabbable),
      model.draft?.changeId === revision.changeId && draftForm(h, model, model.draft),
      pendingCard(h, model, revision.changeId),
      selected ? h.div.class(styles.detailRow).children(RevisionRow.graph(h, revision, { continuation: true }), detailView(h, model, revision)) : [],
    )
})

/** Who wrote a revision: their initial in the tint of their name, the name on hover and to a screen reader. Nothing without a name. */
const authorAvatar = VcsHistoryDef.fragment((h, author: string) => {
  if (author === '') return []
  const who = Identity.of(author)
  return h.span
    .attr('role', 'img')
    .attr('aria-label', author)
    .attr('data-vcs-author', '')
    .attr('data-tip', author)
    .class(who.className, styles.avatar)
    .children(who.initial)
})

/** jj's bookmark is git's branch: the word every label and tooltip uses for a ref. */
const refNoun = (vcs: VcsKind) => (vcs === 'git' ? 'branch' : 'bookmark')

/** Describe…, Set bookmark… (Set branch…) and Set tag… under their row: the text, Save and Cancel; Escape cancels. */
const draftForm = VcsHistoryDef.fragment((h, model: VcsHistoryModel, draft: NonNullable<VcsHistoryModel['draft']>) => {
  const describe = draft.kind === 'describe'
  const noun = draft.kind === 'tag' ? 'tag' : refNoun(model.log?.vcs ?? 'jj')
  const Noun = `${noun.slice(0, 1).toUpperCase()}${noun.slice(1)}`
  const typed = ({ value }: { readonly value: string }) => VcsHistoryMessage.TypedDraft({ text: value })
  const escape = ({ key }: { readonly key: string }) => (key === 'Escape' ? VcsHistoryMessage.CancelledDraft() : undefined)
  const field = describe
    ? h.textarea
        .attr('rows', '4')
        .attr('aria-label', 'Description')
        .attr('autofocus', '')
        .class(styles.textarea)
        .value(draft.text)
        .on('input', typed)
        .on('keydown', escape)
    : h.input
        .attr('type', 'text')
        .attr('aria-label', `${Noun} name`)
        .attr('placeholder', `${Noun} name`)
        .attr('autofocus', '')
        .class(styles.field)
        .value(draft.text)
        .on('input', typed)
        .on('keydown', escape)
  return h.form
    .attr('data-vcs-draft', draft.kind)
    .class(styles.draft)
    .on('submit', () => VcsHistoryMessage.SubmittedDraft())
    .children(
      field,
      h.span.class(styles.detailActions).children(
        Button(h, { props: { type: 'submit', disabled: model.rewriting } })
          .attr('data-vcs-action', 'save-draft')
          .class(buttonClasses.primarySm)
          .children(describe ? 'Save description' : `Set ${noun}`),
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledDraft() })
          .attr('data-vcs-action', 'cancel-draft')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
      ),
    )
})

interface MenuEntry {
  readonly value: string
  readonly label: string
  readonly disabled: boolean
}

/**
 * DSH's row menu. On jj, a write an immutable revision cannot take stays listed, dimmed. On git, only what git can do
 * is listed (VS Code's Git Graph and GitHub Desktop offer branch, tag and revert on a commit): jj's rewrites are left
 * out, not dimmed, and the uncommitted row offers its diff only.
 */
const rowMenuEntries = (log: Log, revision: VcsRevision): ReadonlyArray<ReadonlyArray<MenuEntry>> => {
  const entry = (value: string, label: string, disabled = false): MenuEntry => ({ value, label, disabled })
  // The project stands in for a removed workspace's reads alone: it is never rewritten from here.
  if (standsInForReads(log))
    return [
      [entry('full-diff', 'Show all changes'), entry('focus', 'Focus history leading here')],
      [entry('copy', log.vcs === 'git' ? 'Copy commit ID' : 'Copy revision ID')],
    ]
  if (log.vcs === 'git') {
    if (revision.changeId === uncommittedId) return [[entry('full-diff', 'Show all changes')]]
    return [
      [entry('full-diff', 'Show all changes'), entry('focus', 'Focus history leading here')],
      [entry('bookmark', 'Set branch…'), entry('tag', 'Set tag…'), entry('revert', 'Revert onto HEAD')],
      [entry('copy', 'Copy commit ID')],
    ]
  }
  const mutable = !revision.immutable
  // The two verbs that rewrite this revision answer the same guard the hover bar does, and say its words: a revision on
  // main or held by another workspace is dimmed with the reason instead of being offered and then refused.
  const refusal = rewriteRefusal(revision)
  const rewritten = (label: string) => (refusal === '' ? label : `${label} (${refusal})`)
  return [
    [entry('full-diff', 'Show all changes'), entry('focus', 'Focus history leading here')],
    [
      entry('describe', rewritten('Describe…'), refusal !== ''),
      entry('edit', mutable ? 'Edit this change' : rewritten('Edit this change'), !mutable),
      entry('new', 'New change here'),
      entry('duplicate', 'Duplicate'),
      entry('revert', 'Revert onto @'),
      entry('rebase', mutable ? 'Rebase branch onto…' : rewritten('Rebase branch onto…'), !mutable),
      entry('bookmark', 'Set bookmark…'),
      entry('tag', 'Set tag…'),
    ],
    [entry('copy', 'Copy revision ID'), entry('abandon', rewritten('Abandon…'), refusal !== '')],
  ]
}

/**
 * What a plugin's revision entry is filled from: the commit, the repository, and the commit a branch's changes are
 * counted from (the remote trunk's head, else the local trunk's) when it is another revision, so the range is never
 * empty. git's uncommitted row has no commit to name, so it offers none.
 */
const revisionFacts = (log: Log, revision: VcsRevision) => {
  const trunk = trunkCommit(log) ?? ''
  return { revision: revision.commitId, root: log.root, trunk: trunk === revision.commitId ? '' : trunk }
}

/** The plugins' entries on a revision (VS Code's `scm/history/item/context`), after the history's own. */
const revisionEntries = (log: Log, revision: VcsRevision) =>
  log.vcs === 'git' && revision.changeId === uncommittedId ? [] : pageMenuItems.entries({ menu: 'revision', facts: revisionFacts(log, revision) })

/** The row menu's entries as data: what a right click on a revision offers, per tool. */
export class VcsRowMenu {
  static readonly entries = rowMenuEntries
  static readonly added = revisionEntries
}

const rowMenu = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const open = model.rowMenu
  const log = model.log
  const revision = open === null ? undefined : log?.revisions.find(each => each.changeId === open.changeId)
  const added = log === null || revision === undefined ? [] : revisionEntries(log, revision)
  const own = log === null || revision === undefined ? [] : rowMenuEntries(log, revision)
  const groups = added.length === 0 ? own : [...own, added.map(entry => ({ value: entry.value, label: entry.label, disabled: false }))]
  return Menu(h, {
    key: 'vcs-row-menu',
    props: {
      open: groups.length > 0,
      items: groups.flat().map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled })),
      anchor: { x: open?.x ?? 0, y: open?.y ?? 0, width: 0, height: 0 },
      side: 'bottom',
      align: 'start',
    },
    onEmit: {
      Picked: ({ value }) => VcsHistoryMessage.PickedRowAction({ action: value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      RequestedClose: () => VcsHistoryMessage.ClosedRowMenu(),
    },
    view: menu =>
      menu.positioner(h.div.class(headerChip.positioner)).children(
        menu
          .popup(h.div.class(headerChip.popup))
          .attr('data-vcs-row-menu', revision?.changeId ?? '')
          .attr('aria-label', revision === undefined ? 'Revision actions' : `Actions for ${revision.shortId}`)
          .children(
            ...groups.flatMap((group, index) => [
              index === 0 ? null : h.div.class(headerChip.separator),
              ...group.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(headerChip.entry, styles.menuEntry)
                  .attr('data-vcs-menu-item', entry.value)
                  .attr('aria-disabled', entry.disabled ? 'true' : undefined)
                  .children(entry.label),
              ),
            ]),
          ),
      ),
  })
})

const writeLabel = { fetch: 'Fetch', push: 'Push', undo: 'Undo' } satisfies Record<Write, string>

/**
 * The graph reads the thread's project because its workspace folder was removed (owner ask00050): the project stands in
 * for reads alone, so no write is offered here and the server refuses one aimed at it.
 */
const standsInForReads = (log: Log | null): boolean => log !== null && log.workspaceRemoved !== null

const writesFor = (log: Log | null): ReadonlyArray<Write> => (standsInForReads(log) ? [] : log?.vcs === 'git' ? ['fetch', 'push'] : ['fetch', 'push', 'undo'])
const isWrite = Schema.is(Write)

/**
 * ⋯: on every width the empty revisions' setting, a checked entry (owner round 8: hidden by default, the current one
 * kept); on a phone also the writes and Show landed, which the toolbar shows on a wider pane.
 */
const emptyToggleValue = 'empty'
const landedToggleValue = 'landed'
const selectValue = 'select'

interface ActionItem {
  readonly value: string
  readonly label: string
  readonly disabled: boolean
  /** Only on a phone: the toolbar shows it on a wider pane. */
  readonly phone: boolean
  /** A setting's state, drawn as a check; `null` for an action. */
  readonly checked: boolean | null
}

const actionsMenu = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const writes = writesFor(model.log)
  const disabled = model.writing !== null || model.log === null
  const hidden = landedHiddenLabel(model)
  const landedLabel = model.showLanded ? 'Hide landed revisions' : `Show landed revisions${hidden === '' ? '' : ` (${hidden} not shown)`}`
  const items: ReadonlyArray<ActionItem> = [
    ...writes.map(value => ({ value, label: writeLabel[value], disabled, phone: true, checked: null })),
    { value: landedToggleValue, label: landedLabel, disabled: model.revset.trim() !== '', phone: true, checked: null },
    { value: emptyToggleValue, label: 'Hide empty revisions', disabled: false, phone: false, checked: model.hideEmpty },
    // A touch has no Shift or Cmd: on a phone, select mode is the way to mark several (the thread list's Select).
    ...(writes.includes('undo') ? [{ value: selectValue, label: 'Select revisions', disabled: model.selecting, phone: true, checked: null }] : []),
  ]
  return Menu(h, {
    key: 'vcs-actions',
    props: { open: model.actionsOpen, items, side: 'bottom', align: 'end' },
    onEmit: {
      Picked: ({ value }) => {
        if (isWrite(value)) return VcsHistoryMessage.ClickedWrite({ write: value })
        if (value === emptyToggleValue) return VcsHistoryMessage.ToggledEmpty()
        if (value === selectValue) return VcsHistoryMessage.StartedSelecting()
        return value === landedToggleValue ? VcsHistoryMessage.ToggledLanded() : undefined
      },
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => VcsHistoryMessage.ToggledActions({ open: true }),
      RequestedClose: () => VcsHistoryMessage.ToggledActions({ open: false }),
    },
    view: menu =>
      h.span.class(styles.actionOverflow).children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-vcs-action', 'more')
          .attr('aria-label', 'More repository actions')
          .attr('data-tip', 'More')
          .attr('data-tip-side', 'bottom')
          .class(styles.square)
          .children(h.span.attr('aria-hidden', 'true').children('⋯')),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(headerChip.popup))
            .attr('aria-label', 'Repository actions')
            .children(
              ...items.map(item => {
                const entry = `${headerChip.entry} ${styles.menuEntry} ${item.phone ? styles.phoneEntry : ''}`
                if (item.checked === null)
                  return menu.item({ element: h.div, value: item.value }).attr('data-vcs-menu-action', item.value).class(entry).children(item.label)
                const indicator = menu.checkboxItemIndicator({ element: h.span.class(styles.check), value: item.value })
                return menu
                  .checkboxItem({ element: h.div, value: item.value, checked: item.checked })
                  .attr('data-vcs-menu-action', item.value)
                  .class(entry)
                  .children(
                    h.span.class(styles.checkLabel).children(item.label),
                    indicator === undefined ? h.span.class(styles.check) : indicator.children('✓'),
                  )
              }),
            ),
        ),
      ),
  })
})

/** The landed toggle's tooltip: what pressing it does now, or why a Filter revset leaves it off. */
const landedTip = (model: VcsHistoryModel): string => {
  if (model.revset.trim() !== '') return 'A Filter revset names the view: clear it to hide the landed revisions again'
  return model.showLanded ? 'Hide the revisions main already holds' : 'Show the revisions main already holds'
}

/** The phone header's count of the landed revisions left out; pressing it shows them. Nothing when none are. */
const landedChip = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const hidden = landedHiddenLabel(model)
  if (hidden === '') return null
  return Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledLanded() })
    .attr('data-vcs-action', 'landed-count')
    .attr('aria-label', `${hidden} landed revisions not shown: show them`)
    .attr('data-tip', 'Show the revisions main already holds')
    .attr('data-tip-side', 'bottom')
    .class(styles.landedChip)
    .children(`${hidden} not shown`)
})

/** Under the last row while the landed revisions are left out: how many, and the way back to them. */
const landedRow = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const hidden = landedHiddenLabel(model)
  if (hidden === '') return null
  return h.li
    .key('landed-hidden')
    .attr('data-vcs-landed-hidden', hidden)
    .class(styles.landedRow)
    .children(
      h.span.children(`${hidden} landed not shown ·`),
      Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledLanded() })
        .attr('data-vcs-action', 'show-landed')
        .attr('aria-label', 'Show landed revisions')
        .class(buttonClasses.ghostSm)
        .children('Show'),
    )
})

/** What the tool badge says on hover: the system, and which checkout of the repository the graph reads. */
const checkoutTip = (log: Log): string => {
  const system = log.vcs === 'git' ? 'git' : 'Jujutsu'
  if (log.checkout.kind === 'root') return `A ${system} repository`
  const what = log.checkout.kind === 'workspace' ? 'workspace' : 'worktree'
  return `${system} ${what} ${log.checkout.name} of ${log.checkout.repository}`
}

/** The repositories the picker offers: under a bubble list, only its projects (VP12); else every one it read. */
export const offeredRoots = (model: Pick<VcsHistoryModel, 'roots' | 'layoutProjects'>) => {
  const view = model.layoutProjects
  return view === null ? model.roots : model.roots.filter(option => view.includes(option.root))
}

const toolbar = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const log = model.log
  const root = log?.root ?? ''
  const checkout = log?.checkout
  // The repository's name, and the workspace or worktree the folder is when it is not the repository's own.
  const rootLabel =
    checkout === undefined || checkout.kind === 'root'
      ? (root.split('/').at(-1) ?? root)
      : `${checkout.repository.split('/').at(-1) ?? checkout.repository} · ${checkout.name}`
  // Unpicked, the trigger names the thread's repository; the first entry clears a pick (VS Code's "follow" toggles).
  const picked = model.root
  const follow = model.ownThread === '' ? 'Focused thread' : 'This thread'
  const pickedLabel = (pick: string) =>
    pick === root ? rootLabel : (model.roots.find(option => option.root === pick)?.label ?? pick.split('/').at(-1) ?? pick)
  const options = [
    {
      value: followValue,
      label: picked === null && root !== '' ? `${onServerProject(model) ? 'Server project' : follow} · ${rootLabel}` : `Follow ${follow.toLowerCase()}`,
    },
    ...(picked === null ? [] : [{ value: picked, label: pickedLabel(picked) }]),
    ...offeredRoots(model)
      .filter(option => option.root !== picked)
      .map(option => ({ value: option.root, label: option.label })),
  ]
  const busy = model.writing !== null || log === null
  const writeButton = (write: Write) =>
    Button(h, { props: { type: 'button', disabled: busy }, onPress: VcsHistoryMessage.ClickedWrite({ write }) })
      .attr('data-vcs-action', write)
      .attr('data-tip', writeLabel[write])
      .attr('data-tip-side', 'bottom')
      .attr('aria-busy', String(model.writing === write))
      .class(buttonClasses.ghostSm, styles.writeAction)
      .children(writeLabel[write])
  return h.div.class(styles.toolbar).children(
    h.div.class(styles.scope).children(
      // While the page's project scope is on, the rail's bubbles choose the repository: no picker of its own (VP7).
      model.scoped === null &&
        !model.pinned &&
        h.span
          .class(styles.picker)
          .attr('data-vcs-source', picked !== null ? 'pick' : onServerProject(model) ? 'server-project' : 'thread')
          .children(
            SelectField(h, {
              key: 'root',
              props: {
                id: 'vcs-history-root',
                label: 'Repository',
                value: picked ?? followValue,
                wide: true,
                disabled: options.length < 2,
                placeholder: model.loading ? 'Reading…' : 'No repository',
                options,
              },
              onEmit: ({ value }) => VcsHistoryMessage.PickedRoot({ root: value }),
            }),
          ),
      log !== null &&
        h.span
          .attr('data-vcs-kind', log.vcs)
          .attr('data-vcs-checkout', log.checkout.kind)
          .attr('data-tip', checkoutTip(log))
          .attr('data-tip-side', 'bottom')
          .class(styles.kind, styles.wideOnly)
          .children(log.vcs),
    ),
    h.div.class(styles.actions).children(
      ...writesFor(log).map(writeButton),
      Button(h, { props: { type: 'button', disabled: model.loading }, onPress: VcsHistoryMessage.ClickedRefresh() })
        .attr('data-vcs-action', 'refresh')
        .attr('aria-label', 'Refresh')
        .attr('data-tip', 'Refresh')
        .attr('data-tip-side', 'bottom')
        .attr('aria-busy', String(model.loading))
        .class(styles.square)
        .children(h.span.class(glyphs.refresh).attr('aria-hidden', 'true')),
      Button(h, { props: { type: 'button', disabled: model.revset.trim() !== '' }, onPress: VcsHistoryMessage.ToggledLanded() })
        .attr('data-vcs-action', 'landed')
        .attr('aria-pressed', String(model.showLanded))
        .attr('aria-label', model.showLanded ? 'Hide landed revisions' : 'Show landed revisions')
        .attr('data-tip', landedTip(model))
        .attr('data-tip-side', 'bottom')
        .class(styles.landed, styles.wideOnly)
        .children(model.showLanded ? 'Hide landed' : 'Show landed'),
      landedChip(h, model),
      actionsMenu(h, model),
    ),
  )
})

/**
 * The landmarks as one quiet target picker (owner round 13: four chips and a dead Compare read as noise): the locate
 * glyph and the landmark the selection is on, else Current, opening a menu of Current, the remote trunk, the trunk and
 * Default; one the view does not hold is listed, dimmed.
 */
const targetPicker = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const landmarks = model.log?.landmarks ?? []
  // Two landmarks on one revision (main and main@origin) name the one picked, else the first.
  const onSelected = landmarks.filter(landmark => landmark.changeId !== null && landmark.changeId === model.selected)
  const on = onSelected.find(landmark => landmark.id === model.target) ?? onSelected[0]
  return Menu(h, {
    key: 'vcs-target',
    props: {
      open: model.targetOpen,
      items: landmarks.map(landmark => ({ value: landmark.id, label: landmark.label, disabled: landmark.changeId === null })),
      side: 'bottom',
      align: 'start',
    },
    onEmit: {
      Picked: ({ value }) => VcsHistoryMessage.PickedLandmark({ id: value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => VcsHistoryMessage.ToggledTarget({ open: true }),
      RequestedClose: () => VcsHistoryMessage.ToggledTarget({ open: false }),
    },
    view: menu =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-vcs-target', on?.id ?? '')
          .attr('aria-label', `Go to a landmark: ${on?.label ?? 'Current'}`)
          .attr('data-tip', 'Go to Current, the trunk or Default')
          .attr('data-tip-side', 'bottom')
          .attr('disabled', landmarks.length === 0 ? '' : undefined)
          .class(buttonClasses.ghostSm, styles.target)
          .children(
            h.span.class(glyphs.locate).attr('aria-hidden', 'true'),
            h.span.class(truncate).children(on?.label ?? 'Current'),
            h.span.class(styles.chevron).attr('aria-hidden', 'true').children('▾'),
          ),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(headerChip.popup))
            .attr('aria-label', 'Landmarks')
            .children(
              ...landmarks.map(landmark =>
                menu
                  .item({ element: h.div, value: landmark.id })
                  .class(headerChip.entry, styles.menuEntry)
                  .attr('data-vcs-landmark', landmark.id)
                  .attr('aria-disabled', landmark.changeId === null ? 'true' : undefined)
                  .attr('data-tip', landmark.changeId === null ? `${landmark.label} is not in this view` : undefined)
                  .children(landmark.label),
              ),
            ),
        ),
      ),
  })
})

const chipsRow = VcsHistoryDef.fragment((h, model: VcsHistoryModel) =>
  h.div
    .attr('role', 'toolbar')
    .attr('aria-label', 'Landmarks')
    .class(styles.chips)
    .children(
      targetPicker(h, model),
      h.span.class(styles.chipsEnd).children(
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledFilter() })
          .attr('data-vcs-action', 'filter')
          .attr('aria-pressed', String(model.filtering))
          .attr('data-tip', 'Filter by revset')
          .attr('data-tip-side', 'bottom')
          .class(buttonClasses.ghostSm)
          .children(h.span.class(glyphs.filter).attr('aria-hidden', 'true'), 'Filter'),
        // Who wrote each revision, a press away (owner, 2026-12-27): the same square as the search beside it, its label
        // saying what the next press does.
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledAvatars() })
          .attr('data-vcs-action', 'avatars')
          .attr('aria-pressed', String(model.showAvatars))
          .attr('aria-label', model.showAvatars ? 'Hide contributor avatars' : 'Show contributor avatars')
          .attr('data-tip', model.showAvatars ? 'Hide contributor avatars' : 'Show contributor avatars')
          .attr('data-tip-side', 'bottom')
          .class(buttonClasses.iconSm)
          .children(h.span.class(glyphs.person).attr('aria-hidden', 'true')),
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledSearch() })
          .ref(searchButtonRef)
          .attr('data-vcs-action', 'search')
          .attr('aria-pressed', String(model.searching))
          .attr('aria-label', 'Search')
          .attr('data-tip', 'Search descriptions, ids and bookmarks')
          .attr('data-tip-side', 'bottom')
          .class(buttonClasses.iconSm)
          .children(h.span.class(glyphs.search).attr('aria-hidden', 'true')),
      ),
    ),
)

const fields = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => [
  model.filtering
    ? h.form
        .class(styles.fieldRow)
        .on('submit', () => VcsHistoryMessage.AppliedRevset())
        .children(
          h.input
            .attr('id', 'vcs-history-revset')
            .attr('type', 'text')
            .attr('aria-label', model.log?.vcs === 'git' ? 'Revisions' : 'Revset')
            .attr('placeholder', model.log?.revset ?? '')
            .class(styles.field)
            .value(model.revset)
            .on('input', ({ value }) => VcsHistoryMessage.TypedRevset({ revset: value })),
          Button(h, { props: { type: 'submit' } })
            .class(buttonClasses.secondarySm)
            .children('Apply'),
        )
    : null,
  model.searching
    ? h.div.class(styles.fieldRow).children(
        h.input
          .ref(searchRef)
          .attr('id', 'vcs-history-search')
          .attr('type', 'search')
          .attr('aria-label', 'Search revisions')
          .attr('placeholder', 'Search descriptions, ids, bookmarks')
          .class(styles.field)
          .value(model.query)
          .on('input', ({ value }) => VcsHistoryMessage.TypedSearch({ query: value }))
          .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.ToggledSearch() : undefined), { preventDefault: true }),
      )
    : null,
])

/** Git's uncommitted changes: the top row `vcs.log` lists when the working tree is dirty. */
const uncommittedId = '@'

type Step = Component.Step<VcsHistoryModel, typeof VcsHistoryMessage.Type, IslandEvents, any, any>

/** The repository the panel reads: its pick, else its own thread's, else the focused thread's; null for none. */
const targetOf = (model: VcsHistoryModel): { readonly root: string; readonly thread: string } | null => {
  if (model.scoped !== null && model.scoped !== '') return { root: model.scoped, thread: '' }
  if (model.root !== null && model.scoped === null) return { root: model.root, thread: '' }
  const thread = model.ownThread === '' ? model.followed : model.ownThread
  if (thread !== '') return { root: '', thread }
  return model.serverProject === null ? null : { root: model.serverProject, thread: '' }
}

/** The panel reads the focused thread: no project scoped (All scopes none and ignores a pick), no pick, no thread of its own. */
const followsFocus = (model: VcsHistoryModel) => model.ownThread === '' && (model.scoped === null ? model.root === null : model.scoped === '')

/** Following, with no thread to follow: the panel reads the server's own project. */
const onServerProject = (model: VcsHistoryModel) =>
  model.scoped === null && model.root === null && model.ownThread === '' && model.followed === '' && model.serverProject !== null

/** Reads the log the Model names (its repository, revset, empties and page size); with no repository, shows none. */
const reading = (step: Step): Step => {
  const model = step.model
  const target = targetOf(model)
  if (target === null) return step.evolve({ loading: false, log: null, problem: null, selected: null, detail: null })
  return step.evolve({ loading: true }).run(
    LoadLog.make({
      root: target.root,
      thread: target.thread,
      revset: model.revset,
      hideEmpty: model.hideEmpty,
      hideLanded: !model.showLanded,
      limit: model.limit,
    }),
  )
}

/** Another repository: the selection, the notice and the page size were the previous one's. */
const moved = {
  selected: null,
  marked: [],
  markAnchor: null,
  selecting: false,
  abandoning: false,
  describing: null,
  detail: null,
  detailProblem: null,
  patches: [],
  notice: '',
  limit: pageSize,
}

const clearRevision = (step: Step) =>
  step.model.selected === null && step.model.focus === '' ? step : step.evolve({ focus: '' }).run(vcsUrl.save({ revision: '' }))

/**
 * What a drop on a row means (DSH's drag and drop): a local bookmark or a tag moves there, a revision moves there with
 * its whole branch (`jj rebase -b`, as Rebase branch onto… does). A drop that changes nothing (onto itself, a bookmark already there) does nothing.
 */
const droppedChange = (log: Log, onto: string, data: Readonly<Record<string, string>>): Rewrite | null => {
  const target = log.revisions.find(revision => revision.changeId === onto)
  // Git's uncommitted changes have no commit for a ref to point at.
  if (target === undefined || (log.vcs === 'git' && onto === uncommittedId)) return null
  const bookmark = data[dragTypes.bookmark] ?? ''
  if (bookmark !== '')
    return target.bookmarks.some(ref => ref.remote === null && ref.name === bookmark) ? null : { _tag: 'Bookmark', name: bookmark, revision: onto }
  const tag = data[dragTypes.tag] ?? ''
  if (tag !== '') return target.tags.includes(tag) ? null : { _tag: 'Tag', name: tag, revision: onto }
  const moved = data[dragTypes.revision] ?? ''
  return moved === '' || moved === onto ? null : { _tag: 'Rebase', revision: moved, onto, what: 'branch' }
}

/** Runs one rewrite, once at a time: a second pick while jj works waits for its answer. */
const rewrite = (step: Step, root: string, change: Rewrite): Step =>
  step.model.rewriting
    ? step
    : step.evolve({ rewriting: true, notice: '', problem: null }).run(RunRewrite.make({ root, thread: targetOf(step.model)?.thread ?? '', rewrite: change }))

/**
 * A rewrite that moves history waits under its row as DSH's inline confirm, its verb focused so Enter confirms and
 * Escape cancels; one that moves nothing runs at once; one that would do nothing useful says why instead.
 */
const ask = (step: Step, root: string, change: Rewrite): Step => {
  const preview = RewriteConfirm.preview(step.model.log?.revisions ?? [], change, step.model.log?.vcs ?? 'jj')
  if (typeof preview === 'string') return step.evolve({ notice: preview, pending: null })
  if (preview === null) return rewrite(step, root, change)
  return step.evolve({ pending: change, notice: '', problem: null }).run(HtmlCommand.focus(confirmRef, () => VcsHistoryMessage.Focused()))
}

/** What a pick in the row menu does: a read, a form under the row, a pick of the destination, or a write. */
const rowAction = (step: Step, root: string, revision: VcsRevision, action: string): Step => {
  const changeId = revision.changeId
  switch (action) {
    case 'full-diff':
      return step
        .evolve({ selected: changeId, detail: null, detailProblem: null, patches: [{ changeId, path: '', patch: null, truncated: false, problem: null }] })
        .run(vcsUrl.save({ revision: changeId }), ShowRevision.make({ root, changeId }), ReadPatch.make({ root, changeId, path: '' }))
    case 'focus': {
      // jj's ancestors revset; git lists a commit's ancestors when named alone.
      const revset = step.model.log?.vcs === 'git' ? changeId : `::${changeId}`
      return reading(step.evolve({ revset, filtering: true }))
    }
    case 'describe': {
      const whole = step.model.detail?.changeId === changeId ? step.model.detail.description : revision.description
      return step.evolve({ draft: { kind: 'describe', changeId, text: whole } })
    }
    case 'bookmark':
      return step.evolve({ draft: { kind: 'bookmark', changeId, text: '' } })
    case 'tag':
      return step.evolve({ draft: { kind: 'tag', changeId, text: '' } })
    case 'rebase':
      return step.evolve({ picking: changeId, notice: '' })
    case 'copy':
      return step.run(CopyId.make({ id: changeId }))
    case 'abandon':
      return ask(step, root, { _tag: 'Abandon', revision: changeId })
    case 'edit':
      return rewrite(step, root, { _tag: 'Edit', revision: changeId })
    case 'new':
      return rewrite(step, root, { _tag: 'New', revision: changeId })
    case 'duplicate':
      return rewrite(step, root, { _tag: 'Duplicate', revision: changeId })
    case 'revert':
      return rewrite(step, root, { _tag: 'Revert', revision: changeId })
    default:
      return step
  }
}

/**
 * Selects the revision the panel was opened on, reads it and scrolls to it. One the current view leaves out reads the
 * revisions around it instead (the Filter shows that revset); a revision that view still lacks says so.
 */
const focusOn = (step: Step, focus: string): Step => {
  const model = step.model
  const log = model.log
  if (log === null) return step
  const found = log.revisions.find(revision => focusedOn(revision, focus))
  if (found !== undefined) {
    const reveal = model.query !== '' && !matches(found, model.query)
    return step.evolve({ focus: '', selected: found.changeId, detail: null, detailProblem: null, query: reveal ? '' : model.query }).run(
      ...(reveal ? [vcsUrl.save({ q: '' })] : []),
      ShowRevision.make({ root: log.root, changeId: found.changeId }),
      HtmlCommand.scrollIntoView(rowRef(found.commitId), () => VcsHistoryMessage.Scrolled(), { block: 'center' }),
    )
  }
  const around = aroundRevset(log.vcs, focus)
  if (model.revset === around) return step.evolve({ focus: '', notice: `Revision ${focus} is not in this repository` })
  return reading(step.evolve({ revset: around, filtering: true }))
}

export const VcsHistoryNoDeps = VcsHistoryDef.make({
  init: $ =>
    $.set({
      root: null,
      scoped: null,
      pinned: false,
      layoutProjects: null,
      ownThread: '',
      followed: '',
      serverProject: null,
      opened: false,
      log: null,
      now: 0,
      fetchedAt: null,
      fetchedKnown: false,
      pulls: [],
      roots: [],
      loading: true,
      problem: null,
      selected: null,
      marked: [],
      markAnchor: null,
      selecting: false,
      abandoning: false,
      describing: null,
      cursor: '',
      detail: null,
      detailProblem: null,
      searching: false,
      query: '',
      filtering: false,
      revset: '',
      confirmingPush: false,
      writing: null,
      notice: '',
      focus: '',
      hideEmpty: true,
      showAvatars: true,
      showLanded: false,
      limit: pageSize,
      patches: [],
      tree: false,
      rowMenu: null,
      draft: null,
      picking: null,
      rewriting: false,
      pending: null,
      dropOver: null,
      draggedRevision: null,
      targetOpen: false,
      actionsOpen: false,
      target: '',
    }).run(ReadOpening.make(), LoadRoots.make()),
  update: {
    Loaded: ($, { log, now }) => {
      const selected = log.revisions.some(revision => revision.changeId === $.model.selected) ? $.model.selected : null
      const rootChanged = $.model.log?.root !== log.root
      // The tab keeps the kind's own title (VCS graph): the header's badge names the tool. A layout saved while this panel
      // named its tab "Jujutsu" (before owner round 12) still holds that title: the first read hands the kind's back.
      const evolved = $.evolve({
        log,
        now,
        ...(rootChanged ? { fetchedAt: null, fetchedKnown: false, pulls: [] } : {}),
        loading: false,
        problem: null,
        selected,
        detail: selected === null ? null : $.model.detail,
      })
      const next = $.model.log === null ? evolved.emit(IslandEvents.TitleChanged({ title: '' })) : evolved
      const after =
        $.model.focus !== '' ? focusOn(next, $.model.focus) : selected === null && $.model.selected !== null ? next.run(vcsUrl.save({ revision: '' })) : next
      return after.run(LoadLastFetch.make({ root: log.root }), LoadLogPullRequests.make({ root: log.root }))
    },
    LastFetchLoaded: ($, { root, at }) => (root === $.model.log?.root ? $.evolve({ fetchedAt: at, fetchedKnown: true }) : $.evolve({})),
    LastFetchFailed: $ => $.evolve({}),
    PullRequestsLoaded: ($, { root, rows }) => (root === $.model.log?.root ? $.evolve({ pulls: [...rows] }) : $.evolve({})),
    PullRequestsFailed: $ => $.evolve({}),
    Opened: ($, { revision, thread, pick, query, landed, avatars, focused, scoped, pinned, view }) =>
      reading(
        $.evolve({
          opened: true,
          scoped: scoped ?? null,
          pinned: pinned === true,
          layoutProjects: view ?? null,
          focus: revision,
          ownThread: thread,
          root: pick === '' ? null : pick,
          followed: focused,
          query,
          searching: query !== '',
          showLanded: landed === 'show',
          showAvatars: avatars !== 'hide',
        }),
      ),
    FollowedThread: ($, { threadId }) => {
      if (threadId === $.model.followed) return $.evolve({})
      const next = $.evolve({ followed: threadId })
      // A scoped project, a pick or the panel's own thread holds it: only a panel that follows reads the newly focused thread.
      if (!$.model.opened || !followsFocus($.model)) return next
      return reading(clearRevision(next).evolve(moved))
    },
    ScopedProject: ($, { project }) => {
      if ($.model.pinned) return $.evolve({})
      const scoped = project ?? null
      if (scoped === $.model.scoped) return $.evolve({})
      const next = $.evolve({ scoped })
      return $.model.opened ? reading(clearRevision(next).evolve(moved)) : next
    },
    LayoutProjects: ($, { projects }) => $.evolve({ layoutProjects: projects ?? null }),
    LoadFailed: ($, { problem }) => $.evolve({ loading: false, problem }),
    RootsLoaded: ($, { roots, serverProject }) => {
      const next = $.evolve({ roots, serverProject })
      // The server's project is the last fallback: it changes what the panel reads only when nothing else named one.
      return $.model.opened && targetOf($.model) === null && serverProject !== null ? reading(next) : next
    },
    ClickedRefresh: $ => reading($.evolve({})),
    PickedRoot: ($, { root }) => {
      const picked = root === followValue ? null : root
      if (picked === $.model.root) return $.evolve({})
      // A history entry, so Back returns to the last pick.
      return reading($.evolve({ ...moved, root: picked, focus: '' }).run(vcsUrl.save({ root: picked ?? '', revision: '' }, 'push')))
    },
    PickedByUrl: ($, { root, q, landed, avatars, revision }) => {
      const picked = root === '' ? null : root
      const showLanded = landed === 'show'
      const landedChanged = showLanded !== $.model.showLanded
      const searched = $.evolve({ query: q, searching: q !== '' || $.model.searching, showLanded, showAvatars: avatars !== 'hide' })
      if (!$.model.opened) return searched
      const focus = revisionFromUrl(revision)
      if (!$.model.pinned && picked !== $.model.root) return reading(searched.evolve({ ...moved, root: picked, focus }))
      if (focus === ($.model.selected ?? $.model.focus)) return landedChanged ? reading(searched) : searched
      const next = searched.evolve({ focus, selected: null, detail: null, detailProblem: null, patches: [] })
      if (landedChanged) return reading(next)
      return focus === '' || $.model.loading ? next : focusOn(next, focus)
    },
    ClickedRow: ($, { changeId }) => {
      const root = $.model.log?.root
      const picking = $.model.picking
      if (picking !== null && root !== undefined)
        return picking === changeId
          ? $.evolve({ picking: null, notice: 'A branch cannot be rebased onto itself: pick another revision.' })
          : ask($.evolve({ picking: null }), root, { _tag: 'Rebase', revision: picking, onto: changeId, what: 'branch' })
      // A plain click is one revision: it opens that one and lets go of a selection.
      if ($.model.selected === changeId || root === undefined)
        return $.evolve({
          selected: null,
          marked: [],
          markAnchor: null,
          selecting: false,
          abandoning: false,
          describing: null,
          detail: null,
          detailProblem: null,
          patches: [],
        }).run(vcsUrl.save({ revision: '' }))
      return $.evolve({
        selected: changeId,
        marked: [],
        markAnchor: null,
        selecting: false,
        abandoning: false,
        describing: null,
        detail: null,
        detailProblem: null,
        patches: [],
      }).run(vcsUrl.save({ revision: changeId }), ShowRevision.make({ root, changeId }))
    },
    FocusedRow: ($, { commitId }) => $.evolve({ cursor: commitId }),
    MoveRowFocus: ($, { commitId, direction }) => {
      const revisions = visibleRevisions($.model)
      const index = revisions.findIndex(revision => revision.commitId === commitId)
      const next = index === -1 ? undefined : revisions[index + (direction === 'up' ? -1 : 1)]
      return next === undefined ? $.evolve({}) : $.run(HtmlCommand.focus(rowRef(next.commitId), () => VcsHistoryMessage.Focused()))
    },
    // Shift marks the range from the last marked row, else from the open one; Cmd or Ctrl marks or unmarks one (Linear's
    // selection). Every press moves the anchor, so a Shift after a Cmd press grows from the row that press named.
    ToggledMark: ($, { changeId, range }) => {
      if (standsInForReads($.model.log)) return $.evolve({})
      const mark = (ids: ReadonlyArray<string>) => (ids.includes(changeId) ? ids.filter(id => id !== changeId) : [...ids, changeId])
      const anchor = $.model.markAnchor ?? $.model.selected
      const revisions = visibleRevisions($.model)
      const from = anchor === null ? -1 : revisions.findIndex(revision => revision.changeId === anchor)
      const to = revisions.findIndex(revision => revision.changeId === changeId)
      if (!range || from === -1 || to === -1) return $.evolve({ marked: mark($.model.marked), markAnchor: changeId, abandoning: false, describing: null })
      const span = revisions.slice(Math.min(from, to), Math.max(from, to) + 1).map(revision => revision.changeId)
      return $.evolve({ marked: [...new Set([...$.model.marked, ...span])], markAnchor: changeId, abandoning: false, describing: null })
    },
    ExtendedMark: ($, { commitId, direction }) => {
      if (standsInForReads($.model.log)) return $.evolve({})
      const revisions = visibleRevisions($.model)
      const index = revisions.findIndex(revision => revision.commitId === commitId)
      const next = index === -1 ? undefined : revisions[index + (direction === 'up' ? -1 : 1)]
      const here = revisions[index]
      if (next === undefined || here === undefined) return $.evolve({})
      // The row it leaves from joins the selection too: a range the keyboard draws has no other anchor.
      const marked = [...new Set([...$.model.marked, here.changeId, next.changeId])]
      return $.evolve({ marked, markAnchor: next.changeId, abandoning: false, describing: null }).run(
        HtmlCommand.focus(rowRef(next.commitId), () => VcsHistoryMessage.Focused()),
      )
    },
    ClearedMarks: $ => $.evolve({ marked: [], markAnchor: null, selecting: false, abandoning: false, describing: null }),
    StartedSelecting: $ => (standsInForReads($.model.log) ? $.evolve({ actionsOpen: false }) : $.evolve({ selecting: true, actionsOpen: false })),
    // A row's hover verb runs the same pick the menu runs, so its confirmation and its guard are the same ones.
    PickedQuickAction: ($, { changeId, action }) => {
      if (standsInForReads($.model.log)) return $.evolve({})
      const log = $.model.log
      const revision = log?.revisions.find(each => each.changeId === changeId)
      if (log === null || log === undefined || revision === undefined) return $.evolve({})
      return rowAction($.evolve({}), log.root, revision, action)
    },
    AskedMarksAbandon: $ =>
      $.evolve({ abandoning: true, describing: null, notice: '', problem: null }).run(HtmlCommand.focus(abandonRef, () => VcsHistoryMessage.Focused())),
    CancelledMarksAbandon: $ => $.evolve({ abandoning: false, describing: null }),
    ConfirmedMarksAbandon: $ => {
      if (standsInForReads($.model.log)) return $.evolve({})
      const root = $.model.log?.root
      const marked = markedRevisions($.model)
      if (root === undefined || marked.length === 0 || $.model.rewriting) return $.evolve({ abandoning: false, describing: null })
      return $.evolve({ abandoning: false, describing: null, rewriting: true, notice: '', problem: null }).run(
        RunAbandonSet.make({ root, thread: targetOf($.model)?.thread ?? '', revisions: marked.map(revision => revision.changeId) }),
      )
    },
    // What left the history, and which revision stayed with why: the ones that left are not listed again, the rest are.
    AbandonedSet: ($, { abandoned, failed }) => {
      const done = abandoned.length === 0 ? '' : `${abandoned.length} ${oneRevision(abandoned.length)} abandoned`
      return reading(
        $.evolve({
          marked: [],
          markAnchor: null,
          abandoning: false,
          describing: null,
          rewriting: false,
          notice: done,
          problem:
            failed.length === 0 ? null : { message: failed.map(each => each.message).join('\n'), hint: failed.find(each => each.hint !== '')?.hint ?? '' },
        }),
      )
    },
    AskedMarksDescribe: $ => {
      const marked = markedRevisions($.model)
      // One revision's own words start the form, as the row's Describe… does; several start empty, since no one text is theirs.
      const [only] = marked
      const text = marked.length === 1 && only !== undefined ? only.description : ''
      return $.evolve({ describing: text, abandoning: false, notice: '', problem: null }).run(HtmlCommand.focus(describeRef, () => VcsHistoryMessage.Focused()))
    },
    TypedMarksDescribe: ($, { text }) => ($.model.describing === null ? $.evolve({}) : $.evolve({ describing: text })),
    CancelledMarksDescribe: $ => $.evolve({ describing: null }),
    SubmittedMarksDescribe: $ => {
      if (standsInForReads($.model.log)) return $.evolve({})
      const root = $.model.log?.root
      const message = $.model.describing
      const marked = markedRevisions($.model)
      if (root === undefined || message === null || marked.length === 0 || $.model.rewriting) return $.evolve({ describing: null })
      return $.evolve({ describing: null, rewriting: true, notice: '', problem: null }).run(
        RunDescribeSet.make({ root, thread: targetOf($.model)?.thread ?? '', revisions: marked.map(revision => revision.changeId), message }),
      )
    },
    // The marks stay: the same revisions are often what the next verb is for, and the graph shows their new words.
    DescribedSet: ($, { described, failed }) =>
      reading(
        $.evolve({
          rewriting: false,
          notice: described.length === 0 ? '' : `${described.length} ${oneRevision(described.length)} described`,
          problem:
            failed.length === 0 ? null : { message: failed.map(each => each.message).join('\n'), hint: failed.find(each => each.hint !== '')?.hint ?? '' },
        }),
      ),
    ToggledTarget: ($, { open }) => $.evolve({ targetOpen: open }),
    ToggledActions: ($, { open }) => $.evolve({ actionsOpen: open }),
    PickedLandmark: ($, { id }) => {
      const root = $.model.log?.root
      const changeId = $.model.log?.landmarks.find(landmark => landmark.id === id)?.changeId ?? null
      const revision = $.model.log?.revisions.find(row => row.changeId === changeId)
      if (root === undefined || changeId === null || revision === undefined) return $.evolve({ targetOpen: false })
      return $.evolve({ targetOpen: false, target: id, selected: changeId, cursor: revision.commitId, detail: null, detailProblem: null, query: '' }).run(
        vcsUrl.save({ revision: changeId, q: '' }),
        ShowRevision.make({ root, changeId }),
        HtmlCommand.scrollIntoView(rowRef(revision.commitId), () => VcsHistoryMessage.Scrolled(), { block: 'nearest' }),
      )
    },
    Shown: ($, { detail }) => ($.model.selected === detail.changeId ? $.evolve({ detail, detailProblem: null }) : $.evolve({})),
    ShowFailed: ($, { changeId, problem }) => ($.model.selected === changeId ? $.evolve({ detailProblem: problem }) : $.evolve({})),
    Scrolled: $ => $.evolve({}),
    ClickedWrite: ($, { write }) => {
      const root = $.model.log?.root
      if (root === undefined || $.model.writing !== null) return $.evolve({ actionsOpen: false })
      // Push reaches everyone with access to the remote: it asks once before anything leaves the machine.
      if (write === 'push' && !$.model.confirmingPush) return $.evolve({ actionsOpen: false, confirmingPush: true, notice: '' })
      return $.evolve({ actionsOpen: false, writing: write, confirmingPush: false, notice: '', problem: null }).run(
        RunWrite.make({ write, root, thread: targetOf($.model)?.thread ?? '' }),
      )
    },
    CancelledPush: $ => $.evolve({ confirmingPush: false }),
    Wrote: ($, { write, output }) => reading($.evolve({ writing: null, notice: output === '' ? `${writeLabel[write]} done` : output })),
    WriteFailed: ($, { problem }) => $.evolve({ writing: null, problem }),
    ToggledSearch: $ =>
      $.evolve({ searching: !$.model.searching, query: '' }).run(
        vcsUrl.save({ q: '' }),
        $.model.searching
          ? HtmlCommand.focus(searchButtonRef, () => VcsHistoryMessage.Focused())
          : HtmlCommand.focus(searchRef, () => VcsHistoryMessage.Focused()),
      ),
    TypedSearch: ($, { query }) => $.evolve({ query }).run(vcsUrl.save({ q: query })),
    ClearedSearch: $ =>
      $.evolve({ query: '' }).run(
        vcsUrl.save({ q: '' }),
        HtmlCommand.focus(searchRef, () => VcsHistoryMessage.Focused()),
      ),
    ToggledFilter: $ => $.evolve({ filtering: !$.model.filtering }),
    TypedRevset: ($, { revset }) => $.evolve({ revset }),
    ToggledPatch: ($, { path }) => {
      const root = $.model.log?.root
      const changeId = $.model.selected
      if (root === undefined || changeId === null) return $.evolve({})
      const open = $.model.patches.some(patch => patch.changeId === changeId && patch.path === path)
      if (open) return $.evolve({ patches: $.model.patches.filter(patch => !(patch.changeId === changeId && patch.path === path)) })
      return $.evolve({ patches: [...$.model.patches, { changeId, path, patch: null, truncated: false, problem: null }] }).run(
        ReadPatch.make({ root, changeId, path }),
      )
    },
    Patched: ($, { changeId, path, patch, truncated }) =>
      $.evolve({ patches: $.model.patches.map(open => (open.changeId === changeId && open.path === path ? { ...open, patch, truncated } : open)) }),
    PatchFailed: ($, { changeId, path, problem }) =>
      $.evolve({ patches: $.model.patches.map(open => (open.changeId === changeId && open.path === path ? { ...open, problem } : open)) }),
    ToggledTree: $ => $.evolve({ tree: !$.model.tree }),
    OpenedRowMenu: ($, { changeId, x, y }) => $.evolve({ rowMenu: { changeId, x, y } }),
    ClosedRowMenu: $ => $.evolve({ rowMenu: null }),
    PickedRowAction: ($, { action }) => {
      const changeId = $.model.rowMenu?.changeId
      const log = $.model.log
      const closed = $.evolve({ rowMenu: null })
      const revision = log?.revisions.find(each => each.changeId === changeId)
      if (log === null || revision === undefined) return closed
      // A removed workspace leaves the project to reads: a write never starts on what stands in for it.
      if (standsInForReads(log) && !['full-diff', 'focus', 'copy'].includes(action)) return closed
      const added = revisionEntries(log, revision).find(entry => entry.value === action)
      if (added !== undefined) return closed.emit(IslandEvents.RunCommand(pageMenuItems.runArgs(added)))
      return rowAction(closed, log.root, revision, action)
    },
    PickedRevisionEntry: ($, { command, input }) => $.evolve({}).emit(IslandEvents.RunCommand({ command, input })),
    TypedDraft: ($, { text }) => ($.model.draft === null ? $.evolve({}) : $.evolve({ draft: { ...$.model.draft, text } })),
    CancelledDraft: $ => $.evolve({ draft: null }),
    SubmittedDraft: $ => {
      const draft = $.model.draft
      const root = $.model.log?.root
      if (draft === null || root === undefined) return $.evolve({})
      const name = draft.text.trim()
      const noun = draft.kind === 'tag' ? 'tag' : refNoun($.model.log?.vcs ?? 'jj')
      if (draft.kind !== 'describe' && name === '') return $.evolve({ notice: `Name the ${noun} first.` })
      const step = $.evolve({ draft: null })
      if (draft.kind === 'describe') return rewrite(step, root, { _tag: 'Describe', revision: draft.changeId, message: draft.text })
      return ask(step, root, draft.kind === 'tag' ? { _tag: 'Tag', name, revision: draft.changeId } : { _tag: 'Bookmark', name, revision: draft.changeId })
    },
    CancelledPick: $ => $.evolve({ picking: null }),
    DraggedRevision: ($, { changeId }) => $.evolve({ draggedRevision: changeId }),
    DragEntered: ($, { changeId }) => $.evolve({ dropOver: changeId }),
    DragLeft: ($, { changeId }) => ($.model.dropOver === changeId ? $.evolve({ dropOver: null }) : $.evolve({})),
    Dropped: ($, { changeId, data }) => {
      const log = $.model.log
      const step = $.evolve({ dropOver: null, draggedRevision: null })
      if (log === null || standsInForReads(log)) return step
      const change = droppedChange(log, changeId, data)
      return change === null ? step : ask(step, log.root, change)
    },
    ConfirmedRewrite: $ => {
      const pending = $.model.pending
      const root = $.model.log?.root
      if (pending === null || root === undefined) return $.evolve({})
      return rewrite($.evolve({ pending: null }), root, pending)
    },
    CancelledRewrite: $ => $.evolve({ pending: null }),
    Focused: $ => $.evolve({}),
    Rewrote: ($, { output }) => reading($.evolve({ rewriting: false, notice: output === '' ? 'Done' : output })),
    RewriteFailed: ($, { problem }) => $.evolve({ rewriting: false, problem }),
    Copied: ($, { id, copied }) => {
      if (copied) {
        toasts.show({ message: `Copied ${id}` })
        return $.evolve({ notice: '' })
      }
      return $.evolve({ problem: { message: 'The browser refused the clipboard here.', hint: id } })
    },
    ToggledAvatars: $ => {
      const showAvatars = !$.model.showAvatars
      return $.evolve({ showAvatars }).run(vcsUrl.save({ avatars: showAvatars ? '' : 'hide' }))
    },
    ToggledEmpty: $ => {
      return reading($.evolve({ hideEmpty: !$.model.hideEmpty }))
    },
    ToggledLanded: $ => {
      const showLanded = !$.model.showLanded
      // The choice is this panel's URL state: written before the read it asks for, which waits out the one it replaces.
      return reading($.evolve({ showLanded }).run(vcsUrl.save({ landed: showLanded ? 'show' : '' })))
    },
    ReachedEnd: $ => {
      const log = $.model.log
      if (log === null || !log.truncated || $.model.loading || $.model.limit >= mostRevisions) return $.evolve({})
      return reading($.evolve({ limit: Math.min(mostRevisions, $.model.limit + pageSize) }))
    },
    AppliedRevset: $ =>
      reading(
        clearRevision($.evolve({})).evolve({
          selected: null,
          marked: [],
          markAnchor: null,
          selecting: false,
          abandoning: false,
          describing: null,
          detail: null,
        }),
      ),
  },
  view: (h, model) => {
    const log = model.log
    const problem = model.problem
    const revisions = visibleRevisions(model)
    const cursor = revisions.find(revision => revision.commitId === model.cursor)?.commitId ?? revisions[0]?.commitId
    return h.section
      .attr('id', 'vcs-history-panel')
      .attr('data-vcs', log?.vcs ?? '')
      .attr('data-vcs-root', log?.root ?? '')
      .attr('aria-busy', String(model.loading))
      .class(`${styles.panel} ${phoneTargets}`)
      .children(
        h.div.class(styles.head).children(
          // The tab names the panel: the heading is for screen readers only (owner round 8).
          h.h1.attr('data-vcs-title', '').class(srOnly).children('VCS'),
          toolbar(h, model),
        ),
        model.confirmingPush
          ? h.div
              .attr('role', 'alertdialog')
              .attr('aria-label', 'Push to the remote')
              .attr('data-vcs-confirm', 'push')
              .class(styles.card)
              .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.CancelledPush() : undefined))
              .children(
                h.p.class(styles.cardHead).children(h.strong.class(styles.cardTitle).children(log?.vcs === 'git' ? 'Push branch' : 'Push bookmarks')),
                h.p
                  .class(styles.cardSummary)
                  .children(
                    log?.vcs === 'git'
                      ? 'Push the current branch to its upstream? Everyone with access to the remote sees it.'
                      : 'Push the tracked bookmarks that moved? Everyone with access to the remote sees them.',
                  ),
                h.div.class(styles.cardActions).children(
                  Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledPush() })
                    .attr('data-vcs-action', 'cancel-push')
                    .class(buttonClasses.secondarySm)
                    .children('Cancel'),
                  Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ClickedWrite({ write: 'push' }) })
                    .attr('data-vcs-action', 'confirm-push')
                    .attr('autofocus', '')
                    .class(buttonClasses.primarySm)
                    .children('Push'),
                ),
              )
          : [],
        problem === null
          ? []
          : [
              h.p.attr('role', 'alert').attr('data-vcs-problem', '').class(`${inlineError} ${styles.status}`).children(problem.message),
              problem.hint === '' ? false : h.p.attr('data-vcs-hint', '').class(styles.hint).children(problem.hint),
            ],
        model.notice === '' ? [] : h.p.attr('role', 'status').attr('data-vcs-notice', '').class(styles.status).children(model.notice),
        // One plain line, no button: the project's graph instead of an error about a folder that is gone (ask00050).
        log === null || log.workspaceRemoved === null
          ? []
          : h.p
              .attr('role', 'status')
              .attr('data-vcs-removed', log.workspaceRemoved)
              .class(styles.status)
              .children("This thread's workspace folder was removed, so this is the project's graph."),
        model.fetchedKnown &&
          h.p
            .attr('data-vcs-fetched', model.fetchedAt === null ? 'never' : 'fetched')
            .class(styles.fetched)
            .children(model.fetchedAt === null ? 'never fetched' : `Fetched ${TextKit.age({ now: model.now, at: model.fetchedAt, style: 'detail' })}`),
        chipsRow(h, model),
        fields(h, model),
        model.picking !== null &&
          h.div
            .attr('role', 'status')
            .attr('data-vcs-pick', model.picking)
            .class(styles.pick)
            .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.CancelledPick() : undefined))
            .children(
              h.span.children(`Press the revision to rebase ${model.picking.slice(0, 8)}'s branch onto.`),
              Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledPick() })
                .attr('data-vcs-action', 'cancel-pick')
                .class(buttonClasses.secondarySm)
                .children('Cancel'),
            ),
        rowMenu(h, model),
        log === null
          ? model.loading
            ? PanelParts.loading(h, { label: 'Reading the history…', marker: 'data-vcs-loading' })
            : targetOf(model) === null && model.opened
              ? h.p.attr('data-vcs-empty', 'no-thread').class(styles.status).children('No thread open: open a thread or pick a project')
              : null
          : h.ul
              .attr('role', 'listbox')
              .attr('aria-label', 'Revisions')
              .attr('aria-multiselectable', 'true')
              .attr('data-vcs-rows', String(revisions.length))
              .class(styles.list)
              .children(
                ...revisions.map(revision => rowView(h, model, revision, revision.commitId === cursor)),
                revisions.length === 0
                  ? h.li.class(styles.empty).children(
                      model.query === '' ? 'No revisions in this view' : 'No revision matches the search',
                      model.query !== '' &&
                        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ClearedSearch() })
                          .class(buttonClasses.ghostSm)
                          .children('Clear search'),
                    )
                  : [],
                // The list's end asks for the next page two screens ahead; keyed by the rows drawn, each page observes afresh.
                // At the cap it says how to narrow the view.
                log.truncated && model.limit < mostRevisions
                  ? h.li.key(`more:${revisions.length}`).attr('data-vcs-more', '').class(styles.sentinel).onMount(reachEnd)
                  : log.truncated
                    ? h.li.class(`${styles.status} ${truncate}`).children('Older revisions are not listed: narrow the list with Filter')
                    : [],
                landedRow(h, model),
              ),
        // The bar over a selection sits outside the list's scroll box, so it never covers the row it acts on.
        standsInForReads(model.log) ? [] : marksBar(h, model),
      )
  },
  subscriptions: () => [
    Subscription.make(
      'vcsFocusedThread',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes))).pipe(Stream.map(threadId => VcsHistoryMessage.FollowedThread({ threadId }))),
    ),
    Subscription.make(
      'vcsScopedProject',
      Stream.unwrap(
        ScopedProject.use(scope =>
          Effect.succeed(scope.changes.pipe(Stream.map(project => VcsHistoryMessage.ScopedProject(project === undefined ? {} : { project })))),
        ),
      ),
    ),
    // The layout's bubble projects (VP12, VP18): the picker offers only them.
    Subscription.make(
      'vcsLayoutProjects',
      pageScope.layoutProjectsChanges.pipe(Stream.map(projects => VcsHistoryMessage.LayoutProjects(projects === undefined ? {} : { projects }))),
    ),
    // Back and Forward: this panel's pick and search are what the address bar names now.
    Subscription.make('vcsPickUrl', vcsUrl.changes.pipe(Stream.map(values => VcsHistoryMessage.PickedByUrl(values)))),
  ],
})

export const VcsHistoryEvents = IslandEvents

/** The VCS graph on Effect UI: its Commands read and write through the page's own connection. */
export const VcsHistory = VcsHistoryNoDeps.pipe(
  Component.provide(
    [
      LoadLog.layer,
      LoadLastFetch.layer,
      LoadLogPullRequests.layer,
      LoadRoots.layer,
      ReadOpening.layer.pipe(Layer.provide([FocusedThread.layer, ScopedProject.layer])),
      ShowRevision.layer,
      ReadPatch.layer,
      RunWrite.layer,
      RunRewrite.layer,
      RunAbandonSet.layer,
      RunDescribeSet.layer,
      CopyId.layer,
      FocusedThread.layer,
      ScopedProject.layer,
    ],
    {
      local: true,
    },
  ),
)

export default {
  component: VcsHistory,
  events: VcsHistoryEvents,
  // The thread as this plugin's URL parameter (`p.vcs-history.threadId`): a link opens on that thread's workspace.
  // `revision`: the revision a link opens the panel on, selected once the log holds it.
  urlParams,
} satisfies IslandModule
