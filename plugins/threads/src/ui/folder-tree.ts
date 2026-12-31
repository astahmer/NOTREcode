import type { Thread } from '../contracts.ts'
import { type FolderPlacement, FolderRules, type ThreadFolder } from '../folder-rules.ts'
import type { ThreadProjectGroup } from './thread-list-helpers.ts'

/**
 * The thread list grouped by the person's own folders: which headers it draws, in which order, and what a drop on one
 * does. Pure: the list draws these groups with its own rows and reads what a drop or the Move menu offers from here.
 */

/** The deepest level a header is indented to: past it the names would leave a phone's row, so deeper folders line up. */
const deepestIndent = 4

/** One folder's header and the threads directly in it, or the rest of the list under No folder (`folder: null`). */
export interface FolderGroup extends ThreadProjectGroup {
  readonly folder: ThreadFolder | null
  /** How far its header is indented: 0 at the top level, never past `deepestIndent`. */
  readonly depth: number
  /** The threads in it and in every folder inside it that this list draws: what a folded header stands for. */
  readonly held: number
}

/** A group's key among the folds: prefixed, so a folded folder never folds a project, machine or creator of that name. */
const keyOf = (folder: string | null): string => `folder:${folder ?? ''}`

/** The folder each thread is in, by thread id. */
const placesOf = (placements: ReadonlyArray<FolderPlacement>): ReadonlyMap<string, string> => new Map(placements.map(each => [each.thread, each.folder]))

/**
 * Every folder in tree order with its own threads, then No folder with the rest. A folder keeps its header while it is
 * empty; those inside a folded one are left out with it. No folder is drawn while it holds a thread, or while something is
 * carried.
 */
const groups = (input: {
  readonly folders: ReadonlyArray<ThreadFolder>
  readonly placements: ReadonlyArray<FolderPlacement>
  readonly threads: ReadonlyArray<Thread>
  readonly collapsed: ReadonlyArray<string>
  /** A drag is under way: No folder is drawn even empty, as the place that takes a thread or a folder back to the top level. */
  readonly carrying?: boolean
  readonly order: (threads: ReadonlyArray<Thread>) => ReadonlyArray<Thread>
}): ReadonlyArray<FolderGroup> => {
  const { folders, collapsed } = input
  const known = new Set(folders.map(folder => folder.id))
  const places = placesOf(input.placements)
  const inside = Map.groupBy(input.threads, thread => {
    const folder = places.get(thread.id)
    return folder !== undefined && known.has(folder) ? folder : null
  })
  const isFolded = (folder: string | null) => collapsed.includes(keyOf(folder))
  const drawn = FolderRules.inTreeOrder(folders).flatMap((folder): ReadonlyArray<FolderGroup> => {
    const above = FolderRules.ancestors(folders, folder.id)
    if (above.some(isFolded)) return []
    const held = folders.reduce((sum, each) => sum + (FolderRules.holds(folders, folder.id, each.id) ? (inside.get(each.id)?.length ?? 0) : 0), 0)
    return [
      {
        key: keyOf(folder.id),
        label: folder.name,
        threads: input.order(inside.get(folder.id) ?? []),
        collapsed: isFolded(folder.id),
        folder,
        depth: Math.min(above.length, deepestIndent),
        held,
      },
    ]
  })
  const loose = inside.get(null) ?? []
  if (loose.length === 0 && input.carrying !== true) return drawn
  return [
    ...drawn,
    { key: keyOf(null), label: 'No folder', threads: input.order(loose), collapsed: isFolded(null), folder: null, depth: 0, held: loose.length },
  ]
}

/**
 * Each group's place counted from a phone's bottom edge, where the list starts (`--at`). The first folder stays nearest the
 * thumb, and what is inside a folder still reads below it: counted one by one, a folder would stand over the wrong parent.
 */
const fromBottom = (drawn: ReadonlyArray<FolderGroup>): ReadonlyArray<number> => {
  const starts = drawn.flatMap((group, at) => (group.depth === 0 ? [at] : []))
  return drawn.map((_, at) => {
    const start = starts.findLast(each => each <= at) ?? 0
    const end = (starts.find(each => each > at) ?? drawn.length) - 1
    return start + end - at
  })
}

/** What is being dragged: a thread's row or a folder's header. */
export type FolderCarry = { readonly _tag: 'Thread'; readonly thread: string } | { readonly _tag: 'Folder'; readonly folder: string }

/** Whether `to` (a folder, or the top level as `null`) takes what is carried: never where it already is, nor a folder into itself. */
const takes = (
  input: { readonly folders: ReadonlyArray<ThreadFolder>; readonly placements: ReadonlyArray<FolderPlacement> },
  carry: FolderCarry,
  to: string | null,
): boolean => {
  if (to !== null && !input.folders.some(folder => folder.id === to)) return false
  if (carry._tag === 'Thread') return (placesOf(input.placements).get(carry.thread) ?? null) !== to
  const folder = input.folders.find(each => each.id === carry.folder)
  return folder !== undefined && folder.parent !== to && FolderRules.moveProblem(input.folders, folder.id, to) === undefined
}

/** Where the Move menu offers to take it: every folder that takes it, by path in tree order, then the top level. */
const destinations = (
  input: { readonly folders: ReadonlyArray<ThreadFolder>; readonly placements: ReadonlyArray<FolderPlacement> },
  carry: FolderCarry,
): ReadonlyArray<{ readonly folder: string | null; readonly label: string }> => [
  ...FolderRules.inTreeOrder(input.folders)
    .filter(folder => takes(input, carry, folder.id))
    .map(folder => ({ folder: folder.id, label: folder.path })),
  ...(takes(input, carry, null) ? [{ folder: null, label: 'Top level' }] : []),
]

/** The threads the folders hold that a page of the list may not have brought: archived ones stay in the Archived view. */
const placedThreads = (placements: ReadonlyArray<FolderPlacement>): ReadonlyArray<string> => placements.flatMap(each => (each.archived ? [] : [each.thread]))

export class FolderTree {
  static readonly keyOf = keyOf
  static readonly groups = groups
  static readonly fromBottom = fromBottom
  static readonly takes = takes
  static readonly destinations = destinations
  static readonly placedThreads = placedThreads
}
