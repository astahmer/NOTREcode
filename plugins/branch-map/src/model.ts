/* oxlint-disable antislop/no-export-bag -- the one graph-reading seam: the read operation derives branches and windows them, and the tests drive each step by name. */
import { type Branch, type BranchMapCounts, type BranchMapSnapshot, type BranchRevision, type BranchState, liveStates } from './contracts.ts'

/**
 * From a jj revision graph to the map's branches, pure. A branch ends at a marker: a revision a local bookmark names or a
 * workspace has checked out. It holds that revision and its first-parent ancestors down to main (an immutable revision)
 * or to another branch, which it is then stacked on. A workspace's fresh working copy (empty, with no description
 * or jj's configured `wip` placeholder) is not work: the workspace marks its parent instead. Of two branches sharing an unmarked base, the shallower one claims it and the
 * other stacks on that one.
 */

/** The fields of a `vcs.log` revision this derivation reads. */
export interface GraphRevision {
  readonly changeId: string
  readonly uniquePrefix: string
  readonly commitId: string
  readonly description: string
  readonly timestamp: number
  readonly parents: ReadonlyArray<string>
  readonly bookmarks: ReadonlyArray<{ readonly name: string; readonly remote: string | null }>
  readonly workspaces: ReadonlyArray<{ readonly name: string; readonly label: string; readonly thread: string | null }>
  readonly empty: boolean
  readonly conflict: boolean
  readonly immutable: boolean
}

/** What the other plugins said about each thread and bookmark; a `null` source did not answer. */
export interface ThreadFacts {
  /** Threads with a run queued or in progress, or a subagent at work in their folder. */
  readonly working: ReadonlySet<string> | null
  /** Threads waiting on the person, with the open question's text. */
  readonly waiting: ReadonlyMap<string, string> | null
  /** Bookmarks in the landing queue, and when a landed one settled. */
  readonly landing: ReadonlyMap<string, { readonly status: 'queued' | 'landed'; readonly at: number }> | null
}

const trunkNames = new Set(['main', 'master', 'trunk'])

interface Marker {
  readonly commit: string
  readonly bookmarks: ReadonlyArray<string>
  readonly workspace: { readonly name: string; readonly label: string; readonly thread: string | null } | null
}

/** What a revision nobody described yet says: nothing, or the `wip` that `templates.new_description` writes. */
const placeholders = new Set(['', 'wip'])
const isFresh = (revision: GraphRevision) => revision.empty && placeholders.has(revision.description.trim().toLowerCase())

const stateOf = (input: {
  readonly thread: string | null
  readonly bookmarks: ReadonlyArray<string>
  readonly conflict: boolean
  readonly tipAt: number
  readonly facts: ThreadFacts
}): BranchState => {
  const thread = input.thread
  if (thread !== null && input.facts.waiting?.has(thread) === true) return 'question'
  if (input.conflict) return 'conflict'
  const entries = input.bookmarks.flatMap(bookmark => {
    const entry = input.facts.landing?.get(bookmark)
    return entry === undefined ? [] : [entry]
  })
  const landing = entries.find(entry => entry.status === 'queued') ?? entries[0]
  if (landing?.status === 'queued') return 'landing'
  if (thread !== null && input.facts.working?.has(thread) === true) return 'working'
  if (landing?.status === 'landed' && landing.at >= input.tipAt) return 'landed'
  return 'idle'
}

/**
 * Main and everything under it. jj's `immutable` flag cannot say this: a repository that makes every other workspace's
 * working copy immutable (`working_copies() ~ @` in `immutable_heads()`) would hide all agents' work.
 */
const trunkOf = (revisions: ReadonlyArray<GraphRevision>): ReadonlySet<string> => {
  const byCommit = new Map(revisions.map(revision => [revision.commitId, revision]))
  const trunk = new Set<string>()
  const pending = revisions.filter(revision => revision.bookmarks.some(bookmark => trunkNames.has(bookmark.name))).map(revision => revision.commitId)
  for (let commit = pending.pop(); commit !== undefined; commit = pending.pop()) {
    if (trunk.has(commit)) continue
    trunk.add(commit)
    pending.push(...(byCommit.get(commit)?.parents ?? []))
  }
  return trunk
}

export const deriveBranches = (input: { readonly revisions: ReadonlyArray<GraphRevision>; readonly facts: ThreadFacts }): ReadonlyArray<Branch> => {
  const trunk = trunkOf(input.revisions)
  const isWork = (revision: GraphRevision) => (trunk.size === 0 ? !revision.immutable : !trunk.has(revision.commitId))
  const work = new Map(input.revisions.filter(isWork).map(revision => [revision.commitId, revision]))
  const firstParent = (revision: GraphRevision) => {
    const parent = revision.parents[0]
    return parent === undefined ? undefined : work.get(parent)
  }

  const markers = new Map<string, { bookmarks: Array<string>; workspace: Marker['workspace'] }>()
  const mark = (commit: string) => {
    const found = markers.get(commit) ?? { bookmarks: [], workspace: null }
    markers.set(commit, found)
    return found
  }
  const isLive = (thread: string | null) => thread !== null && (input.facts.working?.has(thread) === true || input.facts.waiting?.has(thread) === true)
  // A workspace whose working copy the land queue already put on main is no work of its own, but while its thread works
  // or waits it is live work all the same: it shows as a branch of that one revision.
  const landedUnder = new Map<string, GraphRevision>()
  for (const revision of input.revisions) {
    if (work.has(revision.commitId)) continue
    const workspace = revision.workspaces.find(each => isLive(each.thread))
    if (workspace === undefined) continue
    landedUnder.set(revision.commitId, revision)
    mark(revision.commitId).workspace = workspace
  }
  const tipOf = (commit: string) => work.get(commit) ?? landedUnder.get(commit)
  for (const revision of work.values()) {
    const bookmarks = revision.bookmarks.filter(bookmark => bookmark.remote === null && !trunkNames.has(bookmark.name)).map(bookmark => bookmark.name)
    if (bookmarks.length > 0) mark(revision.commitId).bookmarks.push(...bookmarks)
    for (const workspace of revision.workspaces) {
      // A workspace's fresh working copy is where the next edit goes, not work: it marks the revision under it, and
      // marks nothing when that is main (a workspace with no work yet) unless its thread works or waits: a subagent that
      // just started, or whose edits jj has not snapshotted from another workspace, is live work all the same.
      let at: GraphRevision | undefined = revision
      while (at !== undefined && isFresh(at) && at.bookmarks.length === 0) at = firstParent(at)
      const thread = workspace.thread
      const tip = at ?? (isLive(thread) ? revision : undefined)
      if (tip === undefined) continue
      const marker = mark(tip.commitId)
      if (marker.workspace === null || (marker.workspace.thread === null && workspace.thread !== null)) marker.workspace = workspace
    }
  }

  const depthOf = (commit: string) => {
    let depth = 0
    for (let at = work.get(commit); at !== undefined; at = firstParent(at)) depth++
    return depth
  }
  const ordered = [...markers.keys()].sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b))

  const owner = new Map<string, string>()
  const chains = new Map<string, { readonly revisions: ReadonlyArray<GraphRevision>; readonly parent: string | null }>()
  for (const tip of ordered) {
    const revisions: Array<GraphRevision> = []
    let parent: string | null = null
    for (let at = tipOf(tip); at !== undefined; at = firstParent(at)) {
      const claimed = owner.get(at.commitId)
      if (claimed !== undefined) {
        parent = claimed
        break
      }
      if (at.commitId !== tip && markers.has(at.commitId)) {
        parent = at.commitId
        break
      }
      if (isFresh(at) && at.commitId !== tip) continue
      revisions.push(at)
    }
    for (const revision of revisions) owner.set(revision.commitId, tip)
    chains.set(tip, { revisions, parent })
  }

  const idOf = (commit: string) => tipOf(commit)?.changeId ?? commit
  return ordered.flatMap(tip => {
    const chain = chains.get(tip)
    const marker = markers.get(tip)
    const tipRevision = tipOf(tip)
    if (chain === undefined || marker === undefined || tipRevision === undefined || chain.revisions.length === 0) return []
    const revisions: ReadonlyArray<BranchRevision> = chain.revisions.map(revision => ({
      changeId: revision.changeId,
      uniquePrefix: revision.uniquePrefix,
      commitId: revision.commitId,
      title: revision.description,
      at: revision.timestamp,
      conflict: revision.conflict,
      empty: revision.empty,
    }))
    const times = revisions.map(revision => revision.at)
    const tipAt = Math.max(...times)
    const thread = marker.workspace?.thread ?? null
    const conflict = revisions.some(revision => revision.conflict)
    const name = marker.bookmarks[0] ?? marker.workspace?.label ?? marker.workspace?.name ?? tipRevision.changeId.slice(0, 8)
    const question = thread === null ? null : (input.facts.waiting?.get(thread) ?? null)
    return [
      {
        id: tipRevision.changeId,
        name,
        kind: marker.bookmarks.length > 0 ? 'bookmark' : 'workspace',
        parent: chain.parent === null ? null : idOf(chain.parent),
        forkAt: Math.min(...times),
        tipAt,
        state: stateOf({ thread, bookmarks: marker.bookmarks, conflict, tipAt, facts: input.facts }),
        thread: thread === null ? null : { id: thread, title: marker.workspace?.label ?? thread },
        question,
        revisions,
      },
    ]
  })
}

/** Parked branches untouched since `since` leave the map; a live one stays, and so does every branch stacked on a kept one's path. */
export const withinWindow = (branches: ReadonlyArray<Branch>, since: number): ReadonlyArray<Branch> => {
  const byId = new Map(branches.map(branch => [branch.id, branch]))
  const kept = new Set<string>()
  for (const branch of branches) {
    if (branch.tipAt < since && !liveStates.has(branch.state)) continue
    for (let at: typeof branch | undefined = branch; at !== undefined && !kept.has(at.id); at = at.parent === null ? undefined : byId.get(at.parent))
      kept.add(at.id)
  }
  return branches.filter(branch => kept.has(branch.id))
}

/** The live branches and the stacks they stand on: what the map draws while parked work is folded away. */
export const liveStacks = (branches: ReadonlyArray<Branch>): ReadonlyArray<Branch> => withinWindow(branches, Number.POSITIVE_INFINITY)

/** The map's counts as its chips show them: each live state, all live, and the rest parked. */
export const countsOf = (snapshot: BranchMapSnapshot): BranchMapCounts => {
  const count = (state: BranchState) => snapshot.branches.filter(branch => branch.state === state).length
  const live = snapshot.branches.filter(branch => liveStates.has(branch.state)).length
  const parked = snapshot.branches.length - live
  const states = [
    { label: 'Waiting on you', mark: 'waiting', branches: count('question') },
    { label: 'Conflicted', mark: 'failed', branches: count('conflict') },
    { label: 'Landing', mark: 'running', branches: count('landing') },
    { label: 'Working', mark: 'running', branches: count('working') },
    { label: 'Inactive', mark: 'idle', branches: parked },
  ] as const
  return {
    root: snapshot.root,
    question: count('question'),
    conflict: count('conflict'),
    landing: count('landing'),
    working: count('working'),
    live,
    parked,
    states: states.filter(each => each.branches > 0),
    readAt: snapshot.readAt,
  }
}
