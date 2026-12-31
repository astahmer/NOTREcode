import { TextKit } from '@notrecode/runtime-contracts/text'
import { fleetHostOf } from '@notrecode/web-plugin/fleet-link'
import { waitingWords } from '@notrecode/web-plugin/hovered-row'
import type { Thread } from '../contracts.ts'
import { Option } from 'effect'
import { type CreatorRef, ListScope, type ThreadFilter } from './list-url.ts'
import type { ThreadSort } from '../thread-sort.ts'
import { projectName, projectNames } from './project-names.ts'

/** A project group's key: the project path, or `''` for threads that carry none. */
const projectKey = (thread: Pick<Thread, 'project'>): string => thread.project ?? ''

/** The folder name a project group is headed with; the path stays in the button's title. */
const projectLabel = (project: string | null): string => (project === null ? 'No project' : projectName(project).name)

/**
 * What each named project group is headed with when they must be told apart (VISION §10.17). A folder name nobody
 * shares stays short (`notrecode`); only the groups whose last segment repeats grow a parent, and only as far as the
 * labels stay the same string. `projectNames` names the folder, so a header and a picker row tell two namesakes apart
 * the same way; here the suffix leads, because a header has no room for a muted second run. The keys are untouched: a
 * collapse still remembers the path, never the label.
 */
const distinguishingLabels = (projects: ReadonlyArray<string>): ReadonlyMap<string, string> =>
  new Map([...projectNames(projects)].map(([project, { name, suffix }]) => [project, suffix === '' ? name : `${suffix}/${name}`]))

/** One project's threads, newest first: what a collapsible header in the list draws. */
export interface ThreadProjectGroup {
  readonly key: string
  readonly label: string
  readonly threads: ReadonlyArray<Thread>
  readonly collapsed: boolean
}

/** A `notre://<key>/thread/<id>` row another installation hosts: the did of that owner. */
const sharedOwnerOf = (threadId: string): string | undefined => {
  const match = /^notre:\/\/(z[1-9A-HJ-NP-Za-km-z]+)\/thread\//.exec(threadId)
  return match === null ? undefined : `did:key:${match[1]}`
}

/**
 * Who reads the list (`viewer`): the participant the page speaks for, and this installation's did. Both stay empty until
 * the connection answers; the did stays empty without federation.
 */
interface ListReader {
  readonly participant: Option.Option<string>
  readonly installation: Option.Option<string>
}

/**
 * Who started a row, as this installation names them (multiplayer M77), the way the server's `StartedBy.keeps` reads a
 * shared row in its owner's frame: a row another installation hosts names its creators as its owner does, so its own
 * person (`installation: null` there) is that owner's, and our own person who started it there (our did, `self`) is
 * ours. A paired server's row (`server:…`) belongs to the same owner, so it reads as this installation's.
 */
const creatorRef = (thread: Pick<Thread, 'id' | 'createdBy'>, self: Option.Option<string>): CreatorRef => {
  const owner = sharedOwnerOf(thread.id)
  const installation = owner !== undefined && thread.createdBy.installation === null ? owner : thread.createdBy.installation
  return ListScope.localRef({ id: thread.createdBy.id, installation }, self)
}

/** Who started a row, as `p.threads.by` keys them: `ListScope.creatorKey` of `creatorRef`. */
const creatorKey = (thread: Pick<Thread, 'id' | 'createdBy'>, self: Option.Option<string> = Option.none()): string =>
  ListScope.creatorKey(creatorRef(thread, self))

/** Whether the reader started this row: their participant, on this installation (a shared row's included). */
const mine = (thread: Pick<Thread, 'id' | 'createdBy'>, reader: ListReader): boolean =>
  Option.contains(reader.participant, creatorKey(thread, reader.installation))

/**
 * Who started a thread, when that is not the person looking at it. Without a reader (the served page before its session
 * loads, the dev transport) only another installation is labelled, so a row never names the person reading it. Chunk F
 * adds the client and host an origin row records.
 */
const creator = (thread: Pick<Thread, 'id' | 'createdBy'>, reader: ListReader): Option.Option<string> => {
  const theirs = Option.isSome(reader.participant) ? !mine(thread, reader) : creatorRef(thread, reader.installation).installation !== null
  return theirs ? Option.some(thread.createdBy.id) : Option.none()
}

/** How the list heads and ranks one creator: Me first (`'0'`), then people, then agents and clients, each by name. */
interface CreatorName {
  readonly key: string
  readonly label: string
  readonly rank: string
}

/** Names the list knows for a creator key (the faces it read), and who reads the list. */
interface CreatorNames {
  readonly reader: ListReader
  readonly names: Readonly<Record<string, string>>
}

export type CreatorNaming = (thread: Thread) => CreatorName

/** A client's or agent's id without the `mcp:` or `agent:` its participant carries: `mcp:claude-code` reads `claude-code`. */
const bareId = (id: string): string => id.replace(/^(mcp|agent):/, '')

/**
 * How the list names each row's creator for the creator order and groups: Me for the reader's own, the name the list
 * knows, or the id. The rank sorts Me first, then people by name, then everyone else (agents, clients) by name; the key
 * closes it so two namesakes never merge.
 */
const creatorNaming =
  ({ reader, names }: CreatorNames): CreatorNaming =>
  thread => {
    const key = creatorKey(thread, reader.installation)
    if (Option.contains(reader.participant, key)) return { key, label: 'Me', rank: '0' }
    const label = names[key] ?? bareId(thread.createdBy.id)
    const tier = thread.createdBy.kind === 'human' ? '1' : '2'
    return { key, label, rank: `${tier}${label.toLocaleLowerCase()}\u0000${key}` }
  }

/** Whether a row stays under `by` (live upserts the server did not filter): every row with none picked, Me as the reader. */
const startedByKeeps = (thread: Pick<Thread, 'id' | 'createdBy'>, by: string, reader: ListReader): boolean => {
  const creators = ListScope.creators(by)
  if (creators.length === 0) return true
  const key = creatorKey(thread, reader.installation)
  return creators.some(each =>
    each === ListScope.me ? Option.contains(reader.participant, key) : ListScope.creatorKey(ListScope.creatorRef(each, reader.installation)) === key,
  )
}

type ThreadOrder = (left: Thread, right: Thread) => number
const byTitle: ThreadOrder = (left, right) => left.title.localeCompare(right.title)
const byTitleDesc: ThreadOrder = (left, right) => right.title.localeCompare(left.title)
/** Without a naming every creator ranks the same: the creator order is the newest first. */
const unnamed: CreatorNaming = () => ({ key: '', label: '', rank: '' })
const byCreator =
  (naming: CreatorNaming, within: ThreadOrder): ThreadOrder =>
  (left, right) => {
    const l = naming(left).rank
    const r = naming(right).rank
    return l < r ? -1 : l > r ? 1 : within(left, right)
  }

const newestUpdated: ThreadOrder = (left, right) => right.updatedAt - left.updatedAt

/** The rows in the order the list's `sort` asks for: newest first, oldest first, by title either way, or by creator. */
const threadOrders = (naming: CreatorNaming) =>
  ({
    recent: newestUpdated,
    oldest: (left, right) => left.updatedAt - right.updatedAt,
    title: byTitle,
    'title-desc': byTitleDesc,
    creator: byCreator(naming, newestUpdated),
    // Needs you first puts the rows waiting on the person or failed ahead of the rest in the list's own order, newest first.
    'needs-you': newestUpdated,
  }) satisfies Record<ThreadSort, ThreadOrder>
const orderThreads = (threads: ReadonlyArray<Thread>, sort: ThreadSort, naming: CreatorNaming = unnamed): ReadonlyArray<Thread> =>
  [...threads].sort(threadOrders(naming)[sort])

/**
 * The rows a run works on, in an order a message or a running/waiting flip never changes (owner, 2026-12-13): newest
 * started first, oldest started first, or by title. `updatedAt` moves on every message, so it would shuffle the rows a
 * person is watching; `createdAt` does not, so only a thread starting or ending its run moves a row.
 */
const newestStarted: ThreadOrder = (left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id)
const activeOrders = (naming: CreatorNaming) =>
  ({
    recent: newestStarted,
    oldest: (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
    title: byTitle,
    'title-desc': byTitleDesc,
    creator: byCreator(naming, newestStarted),
    'needs-you': newestStarted,
  }) satisfies Record<ThreadSort, ThreadOrder>
const orderActive = (threads: ReadonlyArray<Thread>, sort: ThreadSort, naming: CreatorNaming = unnamed): ReadonlyArray<Thread> =>
  [...threads].sort(activeOrders(naming)[sort])

/**
 * The threads the list draws for its `filter`: every unarchived one, the ones the caller has not read, or the archived
 * ones. An archived thread is read-only, so it is never in the others. Working and Done read the rows' facts, so the
 * list narrows those itself; here they are every unarchived thread.
 */
const drawnThreads = (threads: ReadonlyArray<Thread>, filter: ThreadFilter, unread: ReadonlyArray<{ readonly thread: string | null }>): ReadonlyArray<Thread> =>
  filter === 'archived'
    ? threads.filter(thread => thread.archivedAt !== null)
    : filter === 'unread'
      ? threads.filter(thread => thread.archivedAt === null && unread.some(row => row.thread === thread.id))
      : threads.filter(thread => thread.archivedAt === null)

/** What the order of the projects reads besides their rows. */
interface ProjectStanding {
  /** When each project was last used, by path (`projects.list`'s `lastUsedAt`): its rows may not all be loaded. */
  readonly usedAt: Readonly<Record<string, number>>
  /** Whether a row is at work. */
  readonly works: (thread: Thread) => boolean
  /** Whether a row waits on the person: Needs you first puts its project first. */
  readonly needsYou: (thread: Thread) => boolean
}
const noStanding: ProjectStanding = { usedAt: {}, works: () => false, needsYou: () => false }

/**
 * The projects in the order the list's `sort` asks for (owner, 2026-12-28): the last updated first, the reverse under
 * Oldest first, by name under Title. The projects a run works in lead by when that thread was created, never by its last
 * message, so two busy projects do not trade places while a person reads them (owner, 2026-12-13). A project with no
 * thread and no recorded use follows the others, and the projectless group stays last.
 */
const orderProjects = (
  groups: ReadonlyArray<ThreadProjectGroup>,
  sort: ThreadSort,
  { usedAt, works, needsYou }: ProjectStanding,
): ReadonlyArray<ThreadProjectGroup> => {
  const ranked = groups.map(group => ({
    group,
    needed: sort === 'needs-you' && group.threads.some(needsYou) ? 1 : 0,
    started: Math.max(0, ...group.threads.filter(works).map(thread => thread.createdAt)),
    updated: Math.max(usedAt[group.key] ?? 0, ...group.threads.map(thread => thread.updatedAt)),
  }))
  type Ranked = (typeof ranked)[number]
  const byName = (left: Ranked, right: Ranked) => left.group.label.localeCompare(right.group.label) || left.group.key.localeCompare(right.group.key)
  const newest = (left: Ranked, right: Ranked) =>
    right.needed - left.needed || right.started - left.started || (left.started > 0 ? 0 : right.updated - left.updated)
  const order = (left: Ranked, right: Ranked): number => {
    if (sort === 'title') return byName(left, right)
    if (sort === 'title-desc') return byName(right, left)
    return (sort === 'oldest' ? newest(right, left) : newest(left, right)) || byName(left, right)
  }
  // Last, in this order: the projectless group, then a project nothing dates (no thread yet and no recorded use).
  const trails = (each: Ranked) => (each.group.key === '' ? 2 : each.group.threads.length === 0 && usedAt[each.group.key] === undefined ? 1 : 0)
  return ranked.toSorted((left, right) => trails(left) - trails(right) || order(left, right)).map(({ group }) => group)
}

/**
 * Threads by project, the projects in the order `sort` names (`orderProjects`) and the projectless group last (QA C: web threads carry
 * `project: null`, so one group holds them until the create path records a project). A collapsed key hides only its
 * own rows; rows are drawn in the order `sort` names inside a group. Two folders with the same name are told apart by
 * the shortest parent suffix that does it, and the key stays the path a collapse remembers. A `known` project with no
 * thread yet (t3code's sidebar: a folder just added) still gets its group, empty. Pinned projects lead the groups,
 * archived ones come after the active ones, and the projectless group is always last.
 */
const projectGroups = (
  threads: ReadonlyArray<Thread>,
  collapsed: ReadonlyArray<string>,
  sort: ThreadSort = 'recent',
  known: ReadonlyArray<string> = [],
  naming: CreatorNaming = unnamed,
  standing: ProjectStanding = noStanding,
  pinned: ReadonlyArray<string> = [],
  archived: ReadonlyArray<string> = [],
): ReadonlyArray<ThreadProjectGroup> => {
  const byKey = new Map<string, Array<Thread>>(known.map(project => [project, []]))
  for (const thread of threads) {
    const key = projectKey(thread)
    const group = byKey.get(key)
    if (group === undefined) byKey.set(key, [thread])
    else group.push(thread)
  }
  const labels = distinguishingLabels([...byKey.keys()].filter(key => key !== ''))
  const groups = [...byKey.entries()].map(([key, items]) => ({
    key,
    label: key === '' ? projectLabel(null) : (labels.get(key) ?? key),
    threads: orderThreads(items, sort, naming),
    collapsed: collapsed.includes(key),
  }))
  const ordered = orderProjects(groups, sort, standing)
  if (pinned.length === 0 && archived.length === 0) return ordered
  // Pinned projects lead, archived ones follow the active ones, the projectless group stays last.
  const rank = (key: string) => {
    if (key === '') return 3
    if (archived.includes(key)) return 2
    return pinned.includes(key) ? 0 : 1
  }
  return ordered.toSorted((left, right) => rank(left.key) - rank(right.key))
}

/**
 * Threads by the machine they live on (Tailscale's Machines, Linear's group by): this machine first, then each paired
 * server by name. Keys carry a `host:` prefix so a folded machine never folds a project of the same name.
 */
const hostGroups = (
  threads: ReadonlyArray<Thread>,
  collapsed: ReadonlyArray<string>,
  sort: ThreadSort = 'recent',
  naming: CreatorNaming = unnamed,
): ReadonlyArray<ThreadProjectGroup> => {
  const byHost = new Map<string, Array<Thread>>()
  for (const thread of threads) {
    const host = fleetHostOf(thread.id)
    const group = byHost.get(host)
    if (group === undefined) byHost.set(host, [thread])
    else group.push(thread)
  }
  return [...byHost.entries()]
    .sort(([left], [right]) => (left === '' ? -1 : right === '' ? 1 : left.localeCompare(right)))
    .map(([host, items]) => ({
      key: `host:${host}`,
      label: host === '' ? 'This machine' : host,
      threads: orderThreads(items, sort, naming),
      collapsed: collapsed.includes(`host:${host}`),
    }))
}

/**
 * Threads by who started them (multiplayer M77): Me first, then people by name, then agents and clients. Keys carry a
 * `by:` prefix so a folded creator never folds a project or a machine of the same name.
 */
const creatorGroups = (
  threads: ReadonlyArray<Thread>,
  collapsed: ReadonlyArray<string>,
  sort: ThreadSort,
  naming: CreatorNaming,
): ReadonlyArray<ThreadProjectGroup> => {
  const byCreatorKey = new Map<string, { readonly name: CreatorName; readonly threads: Array<Thread> }>()
  for (const thread of threads) {
    const name = naming(thread)
    const group = byCreatorKey.get(name.key)
    if (group === undefined) byCreatorKey.set(name.key, { name, threads: [thread] })
    else group.threads.push(thread)
  }
  return [...byCreatorKey.values()]
    .sort((left, right) => (left.name.rank < right.name.rank ? -1 : left.name.rank > right.name.rank ? 1 : 0))
    .map(({ name, threads: items }) => ({
      key: `by:${name.key}`,
      label: name.label,
      threads: orderThreads(items, sort, naming),
      collapsed: collapsed.includes(`by:${name.key}`),
    }))
}

/** The toast an archive shows: the thread's own title, then what else archiving it changed. Undo is the toast's action. */
const archiveToast = (title: string, also: ReadonlyArray<string> = []): string => [`Archived “${title}”`, ...also].join(' · ')

/** What a typed rename sends: the trimmed title, or `null` when the field is blank and the rename cancels. */
const renameTitle = (title: string): string | null => {
  const trimmed = title.trim()
  return trimmed === '' ? null : trimmed.slice(0, 200)
}

/** What a thread row reads from its thread: when the list reloads, who started it, where it sits. */
/**
 * Which of three quiet tones a project's avatar wears: a hash of its label, so a project has the same colour on every
 * row, in the picker and on its rail tile.
 */
const toneOf = (label: string): 0 | 1 | 2 => {
  let hash = 0
  for (const char of label) hash = (hash * 31 + char.charCodeAt(0)) % 997
  const tone = hash % 3
  return tone === 0 ? 0 : tone === 1 ? 1 : 2
}

/** A row whose latest run waits for a spent plan's reset (`waitingOn: 'quota'`) or on background commands: what it waits on. */
const quotaWords = (resumesAt: number | null, now: number): string =>
  resumesAt === null ? 'Quota spent' : `Quota spent · resumes ${TextKit.clock({ at: resumesAt, now })}`

/** A row whose latest run waits on background commands: the jobs by name where the run knows one, else how many. */
const backgroundWords = (wait: { readonly backgroundJobs: number; readonly waitReason: string }): string =>
  `Waiting · ${wait.waitReason || TextKit.plural({ count: wait.backgroundJobs, one: 'background command' })}`

/** A row whose thread sleeps until an armed wake: when a timer rings, else what it waits for. */
const wakeWords = (wake: { readonly on: string; readonly at: number | null; readonly detail?: string | undefined }, now: number): string =>
  wake.at === null ? waitingWords(wake) : `Waiting · wakes ${TextKit.until({ now, at: wake.at })}`

/** A row whose run only a person can go on with, in its own project (`waitingOn: 'held'`): its settings are not applied here. */
const heldWords = (untrusted: boolean | undefined): string => (untrusted ? 'Waits for you: project not trusted' : 'Waits for you: run it in its project')

export class ThreadRow {
  static readonly heldWords = heldWords
  static readonly wakeWords = wakeWords
  static readonly quotaWords = quotaWords
  static readonly backgroundWords = backgroundWords
  static readonly toneOf = toneOf
  static readonly creator = creator
  static readonly orderThreads = orderThreads
  static readonly orderActive = orderActive
  static readonly drawnThreads = drawnThreads
  static readonly projectGroups = projectGroups
  static readonly hostGroups = hostGroups
  static readonly hostOf = fleetHostOf
  static readonly creatorGroups = creatorGroups
  static readonly creatorKey = creatorKey
  static readonly creatorNaming = creatorNaming
  static readonly mine = mine
  static readonly startedByKeeps = startedByKeeps
  static readonly projectLabel = projectLabel
  static readonly archiveToast = archiveToast
  static readonly renameTitle = renameTitle
}
