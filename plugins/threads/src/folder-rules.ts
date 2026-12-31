import { Schema } from 'effect'

/** The longest name a folder keeps: a row of the list, not a sentence. */
export const maxFolderName = 80

/**
 * A place in one person's thread list: it holds threads and other folders, to any depth, and nothing else. It has no
 * directory, machine, agent or model, so moving a thread into one never changes where or how the thread works.
 */
export const ThreadFolder = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The folder it is in; `null` at the top level. */
  parent: Schema.NullOr(Schema.String),
  /** Its name with the folders it is in before it: `Clients / Acme`. */
  path: Schema.String,
  /** The threads directly in it, archived ones left out. */
  threads: Schema.Int,
})
export type ThreadFolder = typeof ThreadFolder.Type

/** Which folder a thread is in. A thread at the top level has no placement. */
export const FolderPlacement = Schema.Struct({
  thread: Schema.String,
  folder: Schema.String,
  archived: Schema.Boolean,
})
export type FolderPlacement = typeof FolderPlacement.Type

/** What the rules read of a folder: enough to walk the tree, whoever holds the rest. */
interface FolderNode {
  readonly id: string
  readonly name: string
  /** The folder it is in; `null` at the top level. */
  readonly parent: string | null
}

const byName = (left: FolderNode, right: FolderNode) =>
  left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }) || left.id.localeCompare(right.id)

/** The folders a folder is in, the closest first. A parent that is gone or a loop ends the walk. */
const ancestors = (folders: ReadonlyArray<FolderNode>, folder: string): ReadonlyArray<string> => {
  const parents = new Map(folders.map(each => [each.id, each.parent]))
  const walked: Array<string> = []
  for (let at = parents.get(folder) ?? null; at !== null && parents.has(at) && at !== folder && !walked.includes(at); at = parents.get(at) ?? null)
    walked.push(at)

  return walked
}

/** Whether `inner` is `outer` or sits anywhere inside it. */
const holds = (folders: ReadonlyArray<FolderNode>, outer: string, inner: string): boolean => outer === inner || ancestors(folders, inner).includes(outer)

/** The folder's name with the folders it is in before it: `Clients / Acme`. */
const pathOf = (folders: ReadonlyArray<FolderNode>, folder: string): string => {
  const names = new Map(folders.map(each => [each.id, each.name]))

  return [folder, ...ancestors(folders, folder)]
    .toReversed()
    .map(id => names.get(id) ?? '')
    .join(' / ')
}

/** Every folder in the order a tree is read: by name, each followed by what it holds. One whose parent is gone counts as top level. */
const inTreeOrder = <Folder extends FolderNode>(folders: ReadonlyArray<Folder>): ReadonlyArray<Folder> => {
  const known = new Set(folders.map(folder => folder.id))
  const inside = Map.groupBy(folders, folder => (folder.parent !== null && known.has(folder.parent) ? folder.parent : null))
  const walk = (parent: string | null): ReadonlyArray<Folder> => (inside.get(parent) ?? []).toSorted(byName).flatMap(folder => [folder, ...walk(folder.id)])

  return walk(null)
}

/** Why a folder cannot go into `parent`, or `undefined` when it can. */
const moveProblem = (folders: ReadonlyArray<FolderNode>, folder: string, parent: string | null): 'itself' | 'inside-itself' | undefined => {
  if (parent === null) return undefined
  if (parent === folder) return 'itself'
  return holds(folders, folder, parent) ? 'inside-itself' : undefined
}

/** `New folder`, or the first `New folder 2`, `3`… no folder beside it has. */
const freeName = (folders: ReadonlyArray<FolderNode>, parent: string | null, wanted = 'New folder'): string => {
  const taken = new Set(folders.filter(folder => folder.parent === parent).map(folder => folder.name))
  if (!taken.has(wanted)) return wanted
  let count = 2
  while (taken.has(`${wanted} ${count}`)) count++

  return `${wanted} ${count}`
}

/** The rules of a person's thread folders, shared by the server that keeps them and the list that draws them. */
export class FolderRules {
  static readonly ancestors = ancestors
  static readonly holds = holds
  static readonly pathOf = pathOf
  static readonly inTreeOrder = inTreeOrder
  static readonly moveProblem = moveProblem
  static readonly freeName = freeName
}
