import { Command, Component } from '@effect/ui'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { StartedBy, type StartedByCreator } from '../follow-contracts.ts'
import { ThreadSort } from '../thread-sort.ts'

/**
 * The views that follow the list's state (the list, and what other plugins draw beside it): a pick in one writes the
 * address with `pushState`, which fires no `popstate`, so the page's other views hear it here.
 */
const pickListeners = new Set<() => void>()
const picks: Stream.Stream<void> = Stream.callback<void>(queue => {
  const listener = () => Queue.offerUnsafe(queue, undefined)
  pickListeners.add(listener)
  return Effect.addFinalizer(() => Effect.sync(() => pickListeners.delete(listener)))
})

/**
 * The order as the address and a saved view name it: `''` for no order named (the configured one, `threads.listSort`),
 * else one of ThreadSort. A picked Last activity is `'recent'`, written to the address so a link, Back and a reload
 * keep it rather than reading it as no order.
 */
export const SortChoice = Schema.Union([Schema.Literal(''), ThreadSort])
export type SortChoice = typeof SortChoice.Type

/** The order a list draws with: the one the address names, else the configured one (`threads.listSort`). */
export const sortOrder = (choice: SortChoice, configured: ThreadSort): ThreadSort => (choice === '' ? configured : choice)

/**
 * One kind of thread the View menu's Show can tick (owner 2026-12-18: "done + settled + archived", every part of the
 * filter customizable): the ones waiting on the person (a question, an approval, a failed last turn), the ones a turn
 * works on, the ones that only wait (a background job, a wake, a free slot), the unread ones, the idle ones not done, the ones marked done, the ones settled by themselves (no write for
 * `threads.settleAfterHours`, not marked), or the archived ones. Any ticked ones combine: a row shows when it is any of them.
 */
export const ThreadFilter = Schema.Literals(['needs-you', 'working', 'waiting', 'unread', 'idle', 'done', 'settled', 'archived'])
export type ThreadFilter = typeof ThreadFilter.Type

/** Between the values of one URL field that holds several (`p.threads.filter`, `p.threads.project`, `p.threads.by`). */
const separator = '|'

const listOf = (value: string): ReadonlyArray<string> => [...new Set(value.split(separator).filter(each => each !== ''))]

const toggled = (list: ReadonlyArray<string>, value: string): string =>
  (list.includes(value) ? list.filter(each => each !== value) : [...list, value]).join(separator)

/** Who started a thread, as `threads.list`'s `startedBy` names them: `installation` `null` for this installation's. */
export interface CreatorRef {
  readonly id: string
  readonly installation: string | null
}

/** Between a creator's id and the installation it belongs to, in a `p.threads.by` key: installations are `did:` ids. */
const installationMark = '@did:'

/**
 * `ref` as this installation names it: its own did (`self`, once the page learned it) is this installation, `null`, as
 * the server reads a shared row's creator (`StartedBy.keeps` in the owner's frame). Our person who started a thread on a
 * peer is then the reader, not a stranger of the same name.
 */
const localRef = (ref: CreatorRef, self: Option.Option<string>): CreatorRef =>
  ref.installation !== null && Option.contains(self, ref.installation) ? { id: ref.id, installation: null } : ref

/** A `p.threads.by` key read back: the id, and the installation after the last `@did:` (`null`: this installation's). */
const refOf = (key: string, self: Option.Option<string>): CreatorRef => {
  const at = key.lastIndexOf(installationMark)
  return at <= 0 ? { id: key, installation: null } : localRef({ id: key.slice(0, at), installation: key.slice(at + 1) }, self)
}

/**
 * What the list's `filter`, `project` and `by` fields hold: several Show states, several projects and several creators,
 * `|`-separated, none for every unarchived thread of every project and every creator. An address written before (one
 * preset, `all`, one project, no `by`) reads the same.
 */
export class ListScope {
  /**
   * The creator `p.threads.by` names for whoever reads the list (multiplayer M77): a saved "Mine" or a link to it lists
   * each reader's own threads. The server reads the same word as its caller (`StartedBy.me`).
   */
  static readonly me = StartedBy.me

  /** The Show states ticked, in the menu's order; none shows every unarchived thread. */
  static states(filter: string): ReadonlyArray<ThreadFilter> {
    const ticked = listOf(filter)
    return ThreadFilter.literals.filter(state => ticked.includes(state))
  }

  /** The projects picked (a path, or the projectless marker); none shows every project. */
  static projects(project: string): ReadonlyArray<string> {
    return listOf(project)
  }

  /** `filter` with `state` ticked or unticked. */
  static toggleState(filter: string, state: ThreadFilter): string {
    return toggled(ListScope.states(filter), state)
  }

  /** `project` with `path` picked or unpicked. */
  static toggleProject(project: string, path: string): string {
    return toggled(ListScope.projects(project), path)
  }

  /** The creators picked (`me`, or a `creatorKey`); none shows every creator's threads. */
  static creators(by: string): ReadonlyArray<string> {
    return listOf(by)
  }

  /** `by` with `key` picked or unpicked. */
  static toggleCreator(by: string, key: string): string {
    return toggled(ListScope.creators(by), key)
  }

  /**
   * A creator's key in `p.threads.by`: the id, then `@` and the installation for another installation's participant.
   * `self` is this installation's did (`viewer.installation`): a ref that names it keys as one of ours.
   */
  static creatorKey(ref: CreatorRef, self: Option.Option<string> = Option.none()): string {
    const local = localRef(ref, self)
    return local.installation === null ? local.id : `${local.id}@${local.installation}`
  }

  /** `ref` as this installation names it: a ref naming its own did (`self`) is one of ours, `installation: null`. */
  static localRef(ref: CreatorRef, self: Option.Option<string>): CreatorRef {
    return localRef(ref, self)
  }

  /** A `creatorKey` read back: who it names, and the installation (`null`: this one, `self` included). */
  static creatorRef(key: string, self: Option.Option<string> = Option.none()): CreatorRef {
    return refOf(key, self)
  }

  /**
   * The `startedBy` of `threads.list`, `threads.search` and `threads.counts` for `by`, `undefined` with none picked. Me
   * goes as `@me`: the server reads it as whoever calls, so the page need not know its reader to ask for their threads.
   * A key naming this installation's own did (`self`) goes as one of ours, as the server names them.
   */
  static startedBy(by: string, self: Option.Option<string> = Option.none()): ReadonlyArray<StartedByCreator> | undefined {
    const creators = ListScope.creators(by)
    if (creators.length === 0) return undefined
    return creators.map(key => (key === ListScope.me ? ListScope.me : refOf(key, self)))
  }

  /** Whether the list asks `threads.list` for archived threads: Archived is ticked. */
  static showsArchived(filter: string): boolean {
    return ListScope.states(filter).includes('archived')
  }

  /** Whether only archived threads show: nothing a batch can pick. */
  static onlyArchived(filter: string): boolean {
    const states = ListScope.states(filter)
    return states.length === 1 && states[0] === 'archived'
  }
}

/**
 * How the list groups its rows: by state (the default), one group per project, one per machine, one per creator
 * (multiplayer M77), or one plain list.
 */
export const ThreadGroup = Schema.Literals(['state', 'folder', 'project', 'host', 'creator', 'none'])
export type ThreadGroup = typeof ThreadGroup.Type

/**
 * How the list draws its rows: down one column with a header per group (the default), or as a board whose columns are
 * the state groups (Display › Layout, Linear's). The board is the state grouping whatever `group` says, because a
 * column is what a run does; it is a view of the same `threads.list` page.
 */
export const ThreadLayout = Schema.Literals(['list', 'board'])
export type ThreadLayout = typeof ThreadLayout.Type

/**
 * The list's layout in the address bar, under the panel that picked it (`p.threads.p3.layout`): two panels of the kind on
 * one page read one view each, as their search and filters would if the list read those per panel too. It is its own
 * declaration because the list reads its scope before any Command runs (`readShared`) and this one through a Command,
 * which is where a panel learns which panel it is.
 */
export const layoutUrl = PanelUrl.make({
  plugin: 'threads',
  fields: { layout: ThreadLayout },
  defaults: { layout: 'list' },
})

/**
 * This panel's layout now, and again after Back, Forward or a restore: `layoutUrl.changes` emits nothing first (no browser
 * event has happened yet), and the panel's own name is only known to an Effect, never to a view's `init`.
 */
export const layoutChanges: Stream.Stream<ThreadLayout> = Stream.concat(
  Stream.fromEffect(Effect.map(layoutUrl.read, values => values.layout)),
  layoutUrl.changes.pipe(Stream.map(values => values.layout)),
)

/**
 * The list's own URL state (`p.threads.q`, `.sort`, `.filter`, `.group`, `.project`, `.by`): its search, order, Show
 * states, grouping, projects and creators (`ListScope`, `''` for every one), so a link, a reload and Back land on the
 * same list.
 */
export const listUrl = PanelUrl.make({
  plugin: 'threads',
  fields: { q: Schema.String, sort: SortChoice, filter: Schema.String, group: ThreadGroup, project: Schema.String, by: Schema.String },
  defaults: { q: '', sort: '', filter: '', group: 'state', project: '', by: '' },
})

/** The list's URL state with every default filled in. */
export type ListUrlState = typeof listUrl.defaults

/**
 * The list is one per page (`multiple: false`) and draws its rows from its first `init`, before any Command could run,
 * so it reads and writes its panel-less names synchronously (`readShared`), through the same `PanelUrl` every plugin view declares.
 */
export class ListUrl {
  static read(): ListUrlState {
    return listUrl.readShared()
  }

  /**
   * `push` adds a history entry (a preset, a project), `replace` refines the current one (a keystroke in the search); a
   * default leaves the address bar.
   */
  static write(changes: Partial<ListUrlState>, mode: 'push' | 'replace' = 'replace'): void {
    listUrl.writeShared(changes, mode)
  }

  /**
   * Picks projects (`''` for every project) or Show states for every view that follows the list, the list included: a
   * history entry, as the list's own picker writes, then the views hear it through `changes`.
   */
  static pick(changes: Partial<ListScopeFields>): void {
    listUrl.writeShared(changes, 'push')
    for (const listener of pickListeners) listener()
  }

  /** Back and Forward, and a project or a preset another view picked. */
  static readonly changes: Stream.Stream<unknown> = Stream.merge(listUrl.changes, picks)
}

/**
 * What a saved view and the remembered scope hold: the Show states, the projects, the order, the grouping and the
 * creators, never the search. A view kept before Started by holds no `by`: every creator.
 */
const ScopeFields = Schema.Struct({
  filter: Schema.String,
  project: Schema.String,
  sort: SortChoice,
  group: ThreadGroup,
  by: Schema.optionalKey(Schema.String),
})
export type ListScopeFields = typeof ScopeFields.Type

/** A scope the person saved under a name, offered at the top of the View menu. */
export const SavedView = Schema.Struct({ name: Schema.String, ...ScopeFields.fields })
export type SavedView = typeof SavedView.Type

/**
 * The list's scope this device keeps (owner 2026-12-18, "everything customizable"): the last one the person picked or
 * went Back to, which the dock's list opened with none in its address starts on, and the saved views. Device-local like
 * the Display switches (`list-display.ts`); the address still carries the scope, so a link with a Show, a project, a
 * sort or a grouping lands on the list it names. Every thread with no order named is the address with none, so a link
 * to it starts on the remembered scope.
 *
 * Two keys, and the views read one by one: a view a later release no longer reads drops alone, and never takes the
 * others or the last scope with it.
 */
const lastKept = deviceStore('notrecode.thread-list.last-scope', Schema.NullOr(ScopeFields), null)
const viewsKept = deviceStore('notrecode.thread-list.views', Schema.Array(Schema.Unknown), [])
const isSavedView = Schema.is(SavedView)

/** The most views kept: the menu stays one screen tall. */
const mostViews = 12

/** The daily switch is "this project" (round 1 and 2 councils, 2026-12-18): the last three picked sit in the menu itself. */
const recentKept = deviceStore('notrecode.thread-list.recent-projects', Schema.Array(Schema.String), [])
const mostRecentProjects = 3

export class ListViews {
  /** The scope fields of a list state. */
  static scopeOf(state: ListScopeFields): ListScopeFields {
    const scope = { filter: state.filter, project: state.project, sort: state.sort, group: state.group }
    return (state.by ?? '') === '' ? scope : { ...scope, by: state.by ?? '' }
  }

  /** Whether two scopes list the same threads the same way: the ticks compare as sets. */
  static same(left: ListScopeFields, right: ListScopeFields): boolean {
    const set = (values: ReadonlyArray<string>) => [...values].sort().join('\n')
    return (
      left.sort === right.sort &&
      left.group === right.group &&
      set(ListScope.states(left.filter)) === set(ListScope.states(right.filter)) &&
      set(ListScope.projects(left.project)) === set(ListScope.projects(right.project)) &&
      set(ListScope.creators(left.by ?? '')) === set(ListScope.creators(right.by ?? ''))
    )
  }

  /** Whether `scope` is the list's default one: every thread, no order named (the configured order), grouped by state. */
  static isDefault(scope: ListScopeFields): boolean {
    return ListViews.same(scope, ListViews.scopeOf(listUrl.defaults))
  }

  /** The views kept on this device, read again each time: another tab or list may have saved one since. */
  static read(): ReadonlyArray<SavedView> {
    return viewsKept.read().filter(isSavedView)
  }

  /**
   * Keeps the address's scope as the one a list with none starts on. Called by the person's own picks and by Back and
   * Forward, never by `ListUrl.write` itself: a write the list makes on its own (a new folder groups by project) or
   * another plugin's write is not a scope the person chose.
   */
  static remember(): void {
    lastKept.write(ListViews.scopeOf(ListUrl.read()))
  }

  /**
   * A list opened with no scope in its address starts on the last one picked on this device, written to the address so
   * a reload and a link keep it.
   */
  static restore(): void {
    const last = lastKept.read()
    if (last === null || !ListViews.isDefault(ListViews.scopeOf(ListUrl.read())) || ListViews.isDefault(last)) return
    listUrl.writeShared(last, 'replace')
  }

  /** `views` with `scope` added under `name`, unless the same scope is kept already or the list is full. */
  static saved(views: ReadonlyArray<SavedView>, scope: ListScopeFields, name: string): ReadonlyArray<SavedView> {
    if (views.some(view => ListViews.same(view, scope)) || ListViews.full(views)) return views
    return [...views, { name, ...ListViews.scopeOf(scope) }]
  }

  /** Whether no other view fits: the menu stays one screen tall. */
  static full(views: ReadonlyArray<SavedView>): boolean {
    return views.length >= mostViews
  }

  /**
   * `views` with the one named `name` listing `scope` instead, in its place; unchanged when none has that name or
   * another view lists `scope` already.
   */
  static updated(views: ReadonlyArray<SavedView>, name: string, scope: ListScopeFields): ReadonlyArray<SavedView> {
    if (!views.some(view => view.name === name) || views.some(view => view.name !== name && ListViews.same(view, scope))) return views
    return views.map(view => (view.name === name ? { name, ...ListViews.scopeOf(scope) } : view))
  }

  /** `views` with the one that lists `scope` named `name`, in its place. */
  static renamed(views: ReadonlyArray<SavedView>, scope: ListScopeFields, name: string): ReadonlyArray<SavedView> {
    return views.map(view => (ListViews.same(view, scope) ? { ...view, name } : view))
  }

  /** The projects last picked on this device, newest first: the View menu offers them one click away. */
  static recentProjects(): ReadonlyArray<string> {
    return recentKept.read()
  }

  /** Keeps `path` first among the recent projects and returns them. */
  static usedProject(path: string): ReadonlyArray<string> {
    const recent = [path, ...recentKept.read().filter(each => each !== path)].slice(0, mostRecentProjects)
    recentKept.write(recent)
    return recent
  }

  /** `views` with `view` put back at `index` (its Undo), unless its scope is kept again already or the list is full. */
  static restored(views: ReadonlyArray<SavedView>, view: SavedView, index: number): ReadonlyArray<SavedView> {
    if (views.some(each => ListViews.same(each, view)) || ListViews.full(views)) return views
    return [...views.slice(0, index), view, ...views.slice(index)]
  }

  /** `views` without the one that lists `scope`. */
  static removed(views: ReadonlyArray<SavedView>, scope: ListScopeFields): ReadonlyArray<SavedView> {
    return views.filter(view => !ListViews.same(view, scope))
  }
}

export const RememberListViews = Command.make('RememberThreadListViews', { args: { views: Schema.Array(SavedView) } }, ({ views }) =>
  Effect.sync(() => viewsKept.write(views)).pipe(Effect.as(Component.noop)),
)
