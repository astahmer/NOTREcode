import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Queue, Schema, Stream } from 'effect'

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

/** The thread list's order: newest first (the default), oldest first, or by title. */
export const ThreadSort = Schema.Literals(['recent', 'oldest', 'title'])
export type ThreadSort = typeof ThreadSort.Type

/**
 * One kind of thread the View menu's Show can tick (owner 2026-12-18: "done + settled + archived", every part of the
 * filter customizable): the ones waiting on the person (a question, an approval, a failed last turn), the ones a turn
 * works on, the unread ones, the idle ones not done, the ones marked done, the ones settled by themselves (no write for
 * `threads.settleAfterHours`, not marked), or the archived ones. Any ticked ones combine: a row shows when it is any of them.
 */
export const ThreadFilter = Schema.Literals(['needs-you', 'working', 'unread', 'idle', 'done', 'settled', 'archived'])
export type ThreadFilter = typeof ThreadFilter.Type

/** Between the values of one URL field that holds several (`p.threads.filter`, `p.threads.project`). */
const separator = '|'

const listOf = (value: string): ReadonlyArray<string> => [...new Set(value.split(separator).filter(each => each !== ''))]

const toggled = (list: ReadonlyArray<string>, value: string): string =>
  (list.includes(value) ? list.filter(each => each !== value) : [...list, value]).join(separator)

/**
 * What the list's `filter` and `project` fields hold: several Show states and several projects, `|`-separated, none for
 * every unarchived thread of every project. An address written before (one preset, `all`, one project) reads the same.
 */
export class ListScope {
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

/** How the list groups its rows: by state (the default), one group per project, one per machine, or one plain list. */
export const ThreadGroup = Schema.Literals(['state', 'project', 'host', 'none'])
export type ThreadGroup = typeof ThreadGroup.Type

/**
 * The list's own URL state (`p.threads.q`, `.sort`, `.filter`, `.group`, `.project`): its search, order, Show states,
 * grouping and projects (`ListScope`, `''` for every one), so a link, a reload and Back land on the same list.
 */
export const listUrl = PanelUrl.make({
  plugin: 'threads',
  fields: { q: Schema.String, sort: ThreadSort, filter: Schema.String, group: ThreadGroup, project: Schema.String },
  defaults: { q: '', sort: 'recent', filter: '', group: 'state', project: '' },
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
  static pick(changes: Partial<Pick<ListUrlState, 'project' | 'filter'>>): void {
    listUrl.writeShared(changes, 'push')
    for (const listener of pickListeners) listener()
  }

  /** Back and Forward, and a project or a preset another view picked. */
  static readonly changes: Stream.Stream<unknown> = Stream.merge(listUrl.changes, picks)
}
