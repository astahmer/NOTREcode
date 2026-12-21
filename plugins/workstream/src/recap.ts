import type { ChangelogLine, RecapItem } from './contracts.ts'
import type { Audience, WorkFile, WorkId } from './markdown.ts'
import { type RevisionLinks, WorkstreamTrailers } from './trailers.ts'

/**
 * The recap of a window (plans/work/work-hierarchy.md §5, WH10–WH13), as a pure fold: every landed revision reachable
 * from `to`, oldest first, flagged when it is in `from..to`, and the work files read at both tips. Folding the whole
 * history, not only the window, gives the first recap a baseline and lets a revert inside the window cancel a link
 * from before it. The same inputs always give the same output.
 */

export interface LandedRevision {
  readonly change: string
  readonly commit: string
  readonly description: string
  /** True for the revisions in `from..to`. */
  readonly inWindow: boolean
}

type ItemState = RecapItem['state']

interface Recap {
  readonly items: ReadonlyArray<RecapItem>
  /** Revisions in the window that name no item and are not the lander's projection. */
  readonly unattributed: ReadonlyArray<string>
  /** Ids linked in the window that neither tip's work files know. */
  readonly unknown: ReadonlyArray<{ readonly id: string; readonly revisions: ReadonlyArray<string> }>
  /** The window's changelog lines (WH29) and the revisions that decided nothing. */
  readonly changelog: { readonly lines: ReadonlyArray<ChangelogLine>; readonly missing: ReadonlyArray<string> }
}

interface Linked {
  readonly commit: string
  readonly inWindow: boolean
}

interface ItemLinks {
  readonly advanced: ReadonlyArray<Linked>
  readonly done: ReadonlyArray<Linked>
}

interface Parsed {
  readonly revision: LandedRevision
  readonly links: RevisionLinks
}

/** Each revision's links, after whole-revision reverts: a revert cancels its target unless it is itself reverted. */
const effectiveRevisions = (cut: ReadonlyArray<Parsed>): ReadonlyArray<Parsed> => {
  const revertedBy = new Map<string, string>()
  for (const each of cut) if (each.links.revertsCommit !== null) revertedBy.set(each.links.revertsCommit, each.revision.commit)
  const effective = new Map<string, boolean>()
  for (const each of [...cut].reverse()) {
    const reverter = [...revertedBy].find(([target]) => each.revision.commit.startsWith(target))?.[1]
    effective.set(each.revision.commit, reverter === undefined || effective.get(reverter) !== true)
  }
  return cut.filter(each => effective.get(each.revision.commit) === true)
}

const fold = (cut: ReadonlyArray<Parsed>): ReadonlyMap<WorkId, ItemLinks> => {
  const links = new Map<WorkId, { advanced: Array<Linked>; done: Array<Linked>; changes: Set<string> }>()
  const entry = (id: WorkId) => {
    const found = links.get(id)
    if (found !== undefined) return found
    const created = { advanced: [], done: [], changes: new Set<string>() }
    links.set(id, created)
    return created
  }
  for (const each of effectiveRevisions(cut)) {
    if (each.links.projection) continue
    for (const id of each.links.reverts) links.delete(id)
    const linked = { commit: each.revision.commit, inWindow: each.revision.inWindow }
    const ids = [...new Set([...each.links.items, ...each.links.done])]
    for (const id of ids) {
      const target = entry(id)
      if (target.changes.has(each.revision.change)) continue
      target.changes.add(each.revision.change)
      if (each.links.done.includes(id)) target.done.push(linked)
      else target.advanced.push(linked)
    }
  }
  return links
}

const linkState = (links: ItemLinks | undefined): 'done' | 'partial' | 'open' => {
  if (links === undefined) return 'open'
  if (links.done.length > 0) return 'done'
  return links.advanced.length > 0 ? 'partial' : 'open'
}

interface Placed {
  readonly kind: RecapItem['kind']
  readonly item: { readonly id: WorkId; readonly text: string; readonly checked: boolean; readonly audience: Audience | null }
  /** The file the checklist or ask line is in. */
  readonly file: WorkFile
  readonly workstream: WorkFile | undefined
}

/**
 * Where each item or ask id sits: `workstream.link` takes asks, so the lander stamps their ids too. A checklist item
 * wins over an ask with its id, and files are visited by path, so an id duplicated across files (a `work.check` error)
 * resolves the same way every time.
 */
const placeAll = (files: ReadonlyArray<WorkFile>): ReadonlyMap<WorkId, Placed> => {
  const workstreams = new Map(files.filter(file => file.kind === 'workstream').map(file => [file.id, file]))
  const sorted = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const placed = new Map<WorkId, Placed>()
  for (const file of sorted)
    for (const item of file.items)
      if (item.id !== null && !placed.has(item.id))
        placed.set(item.id, {
          kind: 'item',
          item: { id: item.id, text: item.text, checked: item.checked, audience: item.audience },
          file,
          workstream: workstreams.get(file.workstream),
        })
  for (const file of sorted)
    for (const ask of file.asks)
      if (!placed.has(ask.id))
        placed.set(ask.id, {
          kind: 'ask',
          item: { id: ask.id, text: ask.text, checked: ask.checked, audience: null },
          file,
          workstream: workstreams.get(file.workstream),
        })
  return placed
}

const stateOf = (input: {
  readonly present: boolean
  readonly stateBefore: 'done' | 'partial' | 'open'
  readonly stateAfter: 'done' | 'partial' | 'open'
  readonly claimedNow: boolean
}): ItemState => {
  if (!input.present) return 'removed'
  if (input.stateBefore === 'done' && input.stateAfter !== 'done') return 'reverted'
  return input.claimedNow ? 'claimed' : input.stateAfter
}

const audienceOf = (placed: Placed): Audience => placed.item.audience ?? placed.file.audience ?? placed.workstream?.audience ?? 'internal'

const phasesOf = (file: WorkFile): ReadonlyArray<WorkId> => (file.kind === 'phase' ? [file.id] : file.phases)

const subjectPattern = /^(\w+)(?:\(([^)]*)\))?!?:\s*(.+)$/u
/** Subject types a person using the product sees; a revision of another type with no `Changelog:` line adds nothing. */
const userFacingTypes = new Set(['feat', 'fix', 'perf'])

/**
 * The changelog decided at landing (WH29): each revision's `Changelog:` sentences, else the subject of a user-facing
 * revision, never a reverted revision or the lander's projection. Grouped by area, in landing order inside an area.
 */
const changelogOf = (window: ReadonlyArray<Parsed>): Recap['changelog'] => {
  const lines: Array<ChangelogLine> = []
  const missing: Array<string> = []
  for (const each of effectiveRevisions(window)) {
    if (each.links.projection) continue
    const subject = subjectPattern.exec(each.revision.description.split(/\r?\n/u)[0]?.trim() ?? '')
    const area = subject?.[2]?.split(',')[0]?.trim() || 'other'
    const base = { area, commit: each.revision.commit, items: [...new Set([...each.links.items, ...each.links.done])].sort() }
    const decision = each.links.changelog
    if (decision._tag === 'Lines') for (const text of decision.lines) lines.push({ text, source: 'trailer', ...base })
    if (decision._tag !== 'Missing') continue
    missing.push(each.revision.commit)
    if (subject !== null && userFacingTypes.has(subject[1] ?? '') && each.links.revertsCommit === null)
      lines.push({ text: subject[3] ?? '', source: 'subject', ...base })
  }
  const order = new Map(lines.map((line, index) => [line, index]))
  lines.sort((left, right) => (left.area === right.area ? (order.get(left) ?? 0) - (order.get(right) ?? 0) : left.area < right.area ? -1 : 1))
  return { lines, missing }
}

const compute = (input: {
  readonly history: ReadonlyArray<LandedRevision>
  readonly before: ReadonlyArray<WorkFile>
  readonly after: ReadonlyArray<WorkFile>
}): Recap => {
  const parsed = input.history.map(revision => ({ revision, links: WorkstreamTrailers.parse(revision.description) }))
  const linksBefore = fold(parsed.filter(each => !each.revision.inWindow))
  const linksAfter = fold(parsed)
  const placedBefore = placeAll(input.before)
  const placedAfter = placeAll(input.after)
  const items: Array<RecapItem> = []
  const unknown: Array<{ id: string; revisions: ReadonlyArray<string> }> = []
  const ids = [...new Set([...placedBefore.keys(), ...placedAfter.keys(), ...linksAfter.keys()])].sort()
  for (const id of ids) {
    const links = linksAfter.get(id)
    const revisions = [...(links?.advanced ?? []), ...(links?.done ?? [])].filter(each => each.inWindow).map(each => each.commit)
    const ordered = input.history.map(each => each.commit).filter(commit => revisions.includes(commit))
    const before = placedBefore.get(id)
    const after = placedAfter.get(id)
    const stateBefore = linkState(linksBefore.get(id))
    const stateAfter = linkState(links)
    if (after === undefined && before === undefined) {
      if (ordered.length > 0) unknown.push({ id, revisions: ordered })
      continue
    }
    const placed = after ?? before
    if (placed === undefined) continue
    const movedFrom = before !== undefined && after !== undefined && before.file.id !== after.file.id ? before.file.id : null
    const claimedNow = after !== undefined && after.item.checked && stateAfter !== 'done' && before?.item.checked !== true
    const state = stateOf({ present: after !== undefined, stateBefore, stateAfter, claimedNow })
    const changed = after === undefined || state !== stateBefore || ordered.length > 0 || movedFrom !== null
    if (!changed) continue
    items.push({
      id,
      kind: placed.kind,
      text: placed.item.text,
      workstream: placed.file.workstream,
      workstreamTitle: placed.workstream?.title ?? placed.file.workstream,
      plan: placed.file.kind === 'plan' ? placed.file.id : null,
      planTitle: placed.file.kind === 'plan' ? placed.file.title : null,
      phases: phasesOf(placed.file),
      audience: audienceOf(placed),
      state,
      movedFrom,
      revisions: ordered,
    })
  }
  const key = (item: RecapItem) => [item.workstream, item.plan ?? '', item.id].join('\u0000')
  items.sort((left, right) => (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0))
  const unattributed = parsed
    .filter(each => each.revision.inWindow && !each.links.projection)
    .filter(each => each.links.items.length + each.links.done.length + each.links.reverts.length === 0 && each.links.revertsCommit === null)
    .map(each => each.revision.commit)
  return { items, unattributed, unknown, changelog: changelogOf(parsed.filter(each => each.revision.inWindow)) }
}

/** The changelog of the window: trailer lines first, subjects as the fallback (WH29). */
const changelog = (recap: Recap): Recap['changelog'] => recap.changelog

/** Each item's advancing and finishing commits over these revisions, oldest first, after reverts: what the board stages. */
const linksOf = (revisions: ReadonlyArray<LandedRevision>): ReadonlyMap<WorkId, ItemLinks> =>
  fold(revisions.map(revision => ({ revision, links: WorkstreamTrailers.parse(revision.description) })))

export const WorkstreamRecap = { compute, changelog, linksOf }
