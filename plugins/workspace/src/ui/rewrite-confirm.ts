import { Match, Schema } from 'effect'
import type { VcsKind, VcsRevision } from '../vcs-contracts.ts'

/**
 * What the VCS graph asks before it moves history (owner round 11, DSH's inline confirm): a drop or a menu pick that
 * rebases, abandons or moves a bookmark (git: a branch) or a tag becomes a pending rewrite, drawn as a card under its
 * row in words — what moves, from where onto where, the revisions it takes along and the tool's own caveat — and nothing
 * runs until the person presses the verb. Pure: everything it says comes from the `vcs.log` answer the panel holds.
 */

/** One history rewrite the menu or a drop asks for, as the `vcs.*` write that runs it. */
export const Rewrite = Schema.Union([
  Schema.TaggedStruct('Describe', { revision: Schema.String, message: Schema.String }),
  Schema.TaggedStruct('Edit', { revision: Schema.String }),
  Schema.TaggedStruct('New', { revision: Schema.String }),
  Schema.TaggedStruct('Duplicate', { revision: Schema.String }),
  Schema.TaggedStruct('Revert', { revision: Schema.String }),
  Schema.TaggedStruct('Abandon', { revision: Schema.String }),
  Schema.TaggedStruct('Rebase', { revision: Schema.String, onto: Schema.String, what: Schema.Literals(['revision', 'source', 'branch']) }),
  Schema.TaggedStruct('Bookmark', { name: Schema.String, revision: Schema.String }),
  Schema.TaggedStruct('Tag', { name: Schema.String, revision: Schema.String }),
])
export type Rewrite = typeof Rewrite.Type

/** A revision as the card names it: its short id and first line. */
interface Named {
  readonly id: string
  readonly description: string
}

/**
 * The workspaces whose own working copy sits on top of one of `gone`: abandoning it moves their checkout too, so both
 * confirm cards name them before the press. A workspace that holds one of them outright is not here — `rewriteRefusal`
 * keeps that revision out of the selection — and neither is the checkout the panel reads in.
 */
export const workspacesOnTop = (revisions: ReadonlyArray<VcsRevision>, gone: ReadonlyArray<string>): ReadonlyArray<string> => {
  const losing = new Set(gone)
  const graph = graphOf(revisions)
  const moved = revisions.flatMap(revision =>
    revision.workspaces.length === 0 || revision.workingCopy
      ? []
      : [...graph.ancestors(revision.commitId)].flatMap(commitId => {
          const ancestor = revisions.find(each => each.commitId === commitId)
          return ancestor !== undefined && losing.has(ancestor.changeId) ? [revision.workspaces.map(each => each.label)] : []
        }),
  )
  return [...new Set(moved.flat())]
}

/** "web-ux builds on this and will be moved", for one or for several workspaces. */
export const movedWords = (labels: ReadonlyArray<string>): string => {
  if (labels.length === 0) return ''
  const who = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`
  return `${who} ${labels.length === 1 ? 'builds' : 'build'} on ${labels.length === 1 ? 'this' : 'one of these'} and will be moved.`
}

export interface RewritePreview {
  readonly kind: 'rebase' | 'abandon' | 'bookmark' | 'tag'
  readonly title: string
  readonly from: Named | null
  readonly onto: Named | null
  /** The revisions the rewrite moves or drops, newest first, at most `listed` of them. */
  readonly revisions: ReadonlyArray<Named>
  /** How many more revisions move than the card lists. */
  readonly more: number
  /** The workspaces whose own checkout this rewrite moves along, named on the card. */
  readonly moved: ReadonlyArray<string>
  readonly summary: string
  readonly note: string
  readonly verb: string
  readonly tone: 'default' | 'danger'
}

const listed = 8

/** The row's own words for a revision without a description: `wip` for an empty one, else `No description`. */
const untitled = (revision: VcsRevision) => (revision.empty ? 'wip' : 'No description')
const named = (revision: VcsRevision): Named => ({ id: revision.shortId, description: revision.description === '' ? untitled(revision) : revision.description })

/** Every revision reachable from `start` through `next`, `start` included, by commit id. */
const reach = (start: string, next: (commitId: string) => ReadonlyArray<string>): Set<string> => {
  const seen = new Set<string>()
  const queue = [start]
  for (let commitId = queue.pop(); commitId !== undefined; commitId = queue.pop()) {
    if (seen.has(commitId)) continue
    seen.add(commitId)
    queue.push(...next(commitId))
  }
  return seen
}

const graphOf = (revisions: ReadonlyArray<VcsRevision>) => {
  const byCommit = new Map(revisions.map(revision => [revision.commitId, revision]))
  const children = new Map<string, Array<string>>()
  for (const revision of revisions) for (const parent of revision.parents) children.set(parent, [...(children.get(parent) ?? []), revision.commitId])
  return {
    ancestors: (commitId: string) => reach(commitId, each => byCommit.get(each)?.parents ?? []),
    descendants: (commitId: string) => reach(commitId, each => children.get(each) ?? []),
  }
}

/**
 * What `jj rebase -b <revision> -d <onto>` moves, as far as the listed revisions show it: `(onto..revision)::`, the
 * revision's ancestors that `onto` lacks and everything above them, without the immutable ones jj never rewrites.
 */
const branchMoved = (revisions: ReadonlyArray<VcsRevision>, moved: VcsRevision, onto: VcsRevision): ReadonlyArray<VcsRevision> => {
  const graph = graphOf(revisions)
  const kept = graph.ancestors(onto.commitId)
  const roots = [...graph.ancestors(moved.commitId)].filter(commitId => !kept.has(commitId))
  const moving = new Set(roots.flatMap(root => [...graph.descendants(root)]))
  return revisions.filter(revision => moving.has(revision.commitId) && !revision.immutable)
}

/** Where a local bookmark points now, if a listed revision holds it. */
const holderOf = (revisions: ReadonlyArray<VcsRevision>, name: string) =>
  revisions.find(revision => revision.bookmarks.some(ref => ref.remote === null && ref.name === name))

/** Which way a bookmark or tag moves between two listed revisions, in words. */
const direction = (revisions: ReadonlyArray<VcsRevision>, from: VcsRevision, to: VcsRevision): string => {
  const graph = graphOf(revisions)
  if (graph.ancestors(from.commitId).has(to.commitId)) return 'backwards'
  if (graph.descendants(from.commitId).has(to.commitId)) return 'forwards'
  return 'sideways'
}

const capped = (revisions: ReadonlyArray<VcsRevision>) => ({
  revisions: revisions.slice(0, listed).map(named),
  more: Math.max(0, revisions.length - listed),
})

const revisionOf = (rewrite: { readonly revision: string }) => rewrite.revision

export class RewriteConfirm {
  /**
   * The card for one rewrite, `null` for a rewrite that runs at once (it moves no history, or it creates a new bookmark),
   * or a refusal string when it would do nothing useful (a branch onto its own revisions).
   */
  static readonly preview = (revisions: ReadonlyArray<VcsRevision>, rewrite: Rewrite, vcs: VcsKind): RewritePreview | string | null => {
    const find = (changeId: string) => revisions.find(revision => revision.changeId === changeId)
    return Match.value(rewrite).pipe(
      Match.tag('Rebase', (rebase): RewritePreview | string | null => {
        const moved = find(rebase.revision)
        const onto = find(rebase.onto)
        if (moved === undefined || onto === undefined) return 'That revision is no longer in this view: refresh and drag again.'
        const branch = branchMoved(revisions, moved, onto)
        if (branch.length === 0 || branch.some(revision => revision.commitId === onto.commitId))
          return 'A branch cannot be rebased onto one of its own revisions: pick another revision.'
        return {
          kind: 'rebase',
          title: 'Rebase branch',
          from: named(moved),
          onto: named(onto),
          ...capped(branch),
          moved: [],
          summary: `Rebase ${moved.shortId} onto ${onto.shortId}`,
          note: 'Jujutsu will rebase this revision and its descendants. Conflicts remain recorded in the repository for review.',
          verb: 'Rebase branch',
          tone: 'default',
        }
      }),
      Match.tag('Abandon', (abandon): RewritePreview | string | null => {
        const revision = find(abandon.revision)
        if (revision === undefined) return 'That revision is no longer in this view: refresh and retry.'
        return {
          kind: 'abandon',
          title: 'Abandon revision',
          from: named(revision),
          onto: null,
          revisions: [],
          more: 0,
          moved: workspacesOnTop(revisions, [revision.changeId]),
          summary: `Abandon ${revision.shortId}`,
          note: 'The revision leaves the history and its children move onto its parent. Undo in the toolbar brings it back.',
          verb: 'Abandon',
          tone: 'danger',
        }
      }),
      Match.tag('Bookmark', (bookmark): RewritePreview | string | null => {
        const destination = find(bookmark.revision)
        const current = holderOf(revisions, bookmark.name)
        if (destination === undefined || current === undefined) return null
        if (current.commitId === destination.commitId) return `${bookmark.name} already points at ${destination.shortId}.`
        const noun = vcs === 'git' ? 'branch' : 'bookmark'
        return {
          kind: 'bookmark',
          title: `Move ${noun} “${bookmark.name}”`,
          from: named(current),
          onto: named(destination),
          revisions: [],
          more: 0,
          moved: [],
          summary: `Move ${bookmark.name} ${direction(revisions, current, destination)} to ${destination.shortId}`,
          note:
            vcs === 'git'
              ? 'git branch --force moves the branch backwards and sideways too. Moving a pushed branch back needs a forced push.'
              : 'Jujutsu moves the bookmark backwards and sideways too. The next push moves it on the remote.',
          verb: `Move ${noun}`,
          tone: 'default',
        }
      }),
      Match.tag('Tag', (tag): RewritePreview | string | null => {
        const destination = find(tag.revision)
        const current = revisions.find(revision => revision.tags.includes(tag.name))
        if (destination === undefined || current === undefined) return null
        if (current.commitId === destination.commitId) return `${tag.name} already points at ${destination.shortId}.`
        return {
          kind: 'tag',
          title: `Move tag “${tag.name}”`,
          from: named(current),
          onto: named(destination),
          revisions: [],
          more: 0,
          moved: [],
          summary: `Move ${tag.name} ${direction(revisions, current, destination)} to ${destination.shortId}`,
          note: 'A tag names one release: anyone who fetched it keeps the old revision until they fetch again.',
          verb: 'Move tag',
          tone: 'default',
        }
      }),
      Match.orElse(() => null),
    )
  }

  /** The row the card sits under: the destination of a move, the revision itself for Abandon. */
  static readonly anchor = (rewrite: Rewrite): string =>
    Match.valueTags(rewrite, {
      Rebase: rebase => rebase.onto,
      Describe: revisionOf,
      Edit: revisionOf,
      New: revisionOf,
      Duplicate: revisionOf,
      Revert: revisionOf,
      Abandon: revisionOf,
      Bookmark: revisionOf,
      Tag: revisionOf,
    })
}
