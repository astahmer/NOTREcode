import type { BoardChangelogEntry, BoardGroup, BoardRow, BoardStage } from './contracts.ts'
import type { BoardFilter } from './filters.ts'
import type { AskLine, WorkFile, WorkId } from './markdown.ts'
import { WorkstreamFilters } from './filters.ts'
import { WorkstreamHeadline } from './headline.ts'
import { WorkstreamRecap } from './recap.ts'
import { WorkstreamStale } from './stale.ts'
import { WorkstreamTrailers } from './trailers.ts'

/**
 * The Work board as a pure projection (plugins/workstream/README.md): every item and canonical ask of one
 * repository with a stage derived from evidence, what the person owes it, the handoff that stalled, its threads and its
 * landing-queue place, and the landed `Changelog:` lines of the window. The same inputs give the same rows.
 */

export interface BoardRevision {
  readonly change: string
  readonly commit: string
  readonly onTrunk: boolean
  /** Committer time in ms. */
  readonly at: number
  readonly description: string
}

interface ThreadRef {
  readonly id: string
  readonly title: string
}

interface QueuePlace {
  readonly position: number
  readonly status: string
}

/**
 * The fleet landing queue's places, keyed by thread: a line's bookmark finds the thread whose workspace carries it, so a
 * built row shows the place of the fleet line that will land it. A thread with no branch, or a branch no line names,
 * gets no place — the fleet queue is listed on its own panel either way.
 */
const fleetPlaces = (input: {
  readonly queue: ReadonlyArray<{ readonly bookmark: string; readonly position: number; readonly status: string }>
  readonly branches: ReadonlyArray<{ readonly thread: string; readonly branch: string | null }>
}): ReadonlyMap<string, QueuePlace> => {
  const placeOf = new Map(input.queue.map(entry => [entry.bookmark, { position: entry.position, status: entry.status }]))
  const places = new Map<string, QueuePlace>()
  for (const each of input.branches) {
    if (each.branch === null) continue
    const place = placeOf.get(each.branch)
    if (place !== undefined) places.set(each.thread, place)
  }
  return places
}

const changelogArea = (title: string) => {
  const scope = /^[a-z]+\(([^)]+)\)!?:\s/u.exec(title)?.[1]?.trim().replaceAll(/[-_]+/gu, ' ')
  return scope ? scope.replace(/^\p{Ll}/u, first => first.toUpperCase()) : 'Other changes'
}

const askStage = (ask: AskLine, commits: ReadonlyArray<{ readonly onTrunk: boolean }>, threaded: boolean): BoardStage => {
  if (ask.state === 'closed-by-owner' || ask.state === 'declined') return 'closed'
  if (commits.some(commit => commit.onTrunk)) return 'landed'
  if (commits.length > 0 || ask.state === 'built' || ask.state === 'landed') return 'built'
  if (ask.state === 'answered' || ask.state === 'decided' || threaded) return 'in-progress'
  return 'queued'
}

const itemStage = (input: { readonly doneOnTrunk: boolean; readonly built: boolean; readonly started: boolean }): BoardStage => {
  if (input.doneOnTrunk) return 'landed'
  if (input.built) return 'built'
  return input.started ? 'in-progress' : 'queued'
}

const itemState = (input: { readonly doneOnTrunk: boolean; readonly advancedOnTrunk: boolean; readonly checked: boolean }) => {
  if (input.doneOnTrunk) return 'done'
  if (input.advancedOnTrunk) return 'partial'
  return input.checked ? 'claimed' : 'open'
}

const stageWords = { queued: 'Queued', 'in-progress': 'In progress', built: 'Built', landed: 'Landed', closed: 'Closed' } as const satisfies Record<
  BoardStage,
  string
>

const marks = { queued: 'idle', 'in-progress': 'running', built: 'waiting', landed: 'done', closed: 'idle' } as const satisfies Record<
  BoardStage,
  BoardRow['mark']
>

const stageTextOf = (input: { readonly stage: BoardStage; readonly attention: BoardRow['attention']; readonly queue: BoardRow['queue'] }) => {
  if (input.attention !== null) return `${stageWords[input.stage]} · needs your decision`
  if (input.queue !== null) return `${stageWords[input.stage]} · #${String(input.queue.position)} to land`
  return stageWords[input.stage]
}

/** The one command that takes a needing row's next move: what the CLI prints under it, and the TUI's own action. */
const commandOf = (row: { readonly id: string; readonly attention: BoardRow['attention']; readonly questions: BoardRow['questions'] }) => {
  if (row.attention === null) return null
  if (row.questions.length > 0) return `notre workstream asks decide ${row.id} --option A --apply`
  return `notre workstream asks decide ${row.id} --words "…" --apply`
}

/** The stages a group can name, in the order a board reads them. */
const stageOrder = ['queued', 'in-progress', 'built', 'landed', 'closed'] as const

/** What the person owes first, then one group per stage; a row sits in exactly one group, so nothing is printed twice. */
const groups = (rows: ReadonlyArray<BoardRow>): ReadonlyArray<BoardGroup> => {
  const owed = rows.filter(row => row.attention !== null)
  const stageGroups = stageOrder.flatMap(stage => {
    const inStage = rows.filter(row => row.stage === stage && row.attention === null)
    return inStage.length === 0 ? [] : [{ id: stage, title: stageWords[stage], rows: inStage }]
  })
  return owed.length === 0 ? stageGroups : [{ id: 'needs-you', title: 'Needs you', rows: owed }, ...stageGroups]
}

interface BoardProjection {
  readonly rows: ReadonlyArray<BoardRow>
  readonly groups: ReadonlyArray<BoardGroup>
  readonly changelog: ReadonlyArray<BoardChangelogEntry>
  /** Each duplicate ask's id and the ask whose row stands for it: a duplicate has no row of its own. */
  readonly duplicates: ReadonlyMap<string, string>
}

const compute = (input: {
  readonly project: string
  readonly files: ReadonlyArray<WorkFile>
  readonly revisions: ReadonlyArray<BoardRevision>
  /** The threads that work on each node. */
  readonly threads: ReadonlyMap<string, ReadonlyArray<ThreadRef>>
  /** The threads each node was written in: shown as its source, never read for its stage, owner or queue place. */
  readonly writtenIn?: ReadonlyMap<string, ReadonlyArray<ThreadRef>> | undefined
  readonly queue: ReadonlyMap<string, QueuePlace>
  readonly now: number
  readonly since: number
  readonly filter?: BoardFilter | undefined
  /** When each line of a work file was last written, by path then line number. */
  readonly written?: ReadonlyMap<string, ReadonlyMap<number, number>> | undefined
}): BoardProjection => {
  const ordered = input.revisions.toSorted((left, right) => left.at - right.at || (left.commit < right.commit ? -1 : 1))
  const onTrunk = new Map(ordered.map(revision => [revision.commit, revision]))
  // A land that rewrites the commit (a git batch) leaves the pre-push copy visible off trunk; its trailers belong to the
  // landed copy, found by change id or, when the rewrite dropped jj's change header, by the same description.
  const trunkRevisions = ordered.filter(revision => revision.onTrunk)
  const trunkChanges = new Set(trunkRevisions.map(revision => revision.change))
  const trunkDescriptions = new Set(trunkRevisions.map(revision => revision.description))
  const superseded = (revision: BoardRevision) => !revision.onTrunk && (trunkChanges.has(revision.change) || trunkDescriptions.has(revision.description))
  const links = WorkstreamRecap.linksOf(ordered.filter(revision => !superseded(revision)).map(revision => ({ ...revision, inWindow: false })))
  const workstreams = new Map(input.files.filter(file => file.kind === 'workstream').map(file => [file.id, file]))
  const revisionOf = (rev: string) => ordered.find(revision => revision.commit.startsWith(rev))
  const queueOf = (threads: ReadonlyArray<ThreadRef>) => threads.map(thread => input.queue.get(thread.id)).find(place => place !== undefined) ?? null
  const writtenAt = (path: string, line: number) => input.written?.get(path)?.get(line) ?? null
  const asks = input.files.flatMap(file => file.asks)
  const duplicates = new Map(asks.flatMap(ask => (ask.dupe === null ? [] : [[ask.id, ask.dupe] as const])))
  const seenAt = new Map(asks.flatMap(ask => (/^#\d+$/u.test(ask.seen ?? '') ? [[ask.id, Number(ask.seen?.slice(1))] as const] : [])))
  /** A row's own id and the ids of its duplicates, which have no row. */
  const sameAs = (id: WorkId) => [id, ...[...duplicates].filter(([, canonical]) => canonical === id).map(([duplicate]) => duplicate)]
  /** The threads that work on a row, or on a duplicate of it, each once. */
  const threadsOf = (id: WorkId) => {
    const same = sameAs(id)
    return [...new Map(same.flatMap(each => input.threads.get(each) ?? []).map(thread => [thread.id, thread])).values()]
  }
  /** The threads a row or its duplicates were written in, each once and with its own message; one that works on the row is not repeated. */
  const writtenInOf = (id: WorkId, working: ReadonlyArray<ThreadRef>) => {
    const listed = new Set(working.map(thread => thread.id))
    const sources: Array<{ id: string; title: string; seq?: number }> = []
    for (const each of sameAs(id))
      for (const thread of input.writtenIn?.get(each) ?? []) {
        if (listed.has(thread.id)) continue
        listed.add(thread.id)
        const seq = seenAt.get(each)
        sources.push({ id: thread.id, title: thread.title, ...(seq === undefined ? {} : { seq }) })
      }
    return sources.length === 0 ? {} : { writtenIn: sources }
  }
  const stale = WorkstreamStale.compute({
    asks,
    messages: [],
    revs: asks.flatMap(ask => ask.revs.flatMap(rev => (revisionOf(rev) === undefined ? [] : [{ id: rev, at: revisionOf(rev)?.at ?? 0 }]))),
    now: input.now,
    answeredHours: 12,
    builtHours: 24,
    landedHours: 48,
    expireDays: 14,
    nudgeDays: 7,
    maxAgentLines: 5,
    maxNudges: 3,
  })
  const stalledOf = new Map(stale.flags.map(flag => [flag.id, { kind: flag.kind, since: flag.since }]))

  const rows: Array<BoardRow> = []
  for (const file of input.files) {
    const workstreamFile = workstreams.get(file.workstream)
    const crumb = {
      workstream: workstreamFile === undefined ? null : { id: workstreamFile.id, title: workstreamFile.title },
      plan: file.kind !== 'plan' ? null : file.short === undefined ? { id: file.id, title: file.title } : { id: file.id, title: file.title, short: file.short },
    }
    for (const item of file.items) {
      if (item.id === null) continue
      const linked = links.get(item.id)
      const headline = WorkstreamHeadline.of(item.text)
      const commits = [...(linked?.advanced ?? []), ...(linked?.done ?? [])].map(each => ({
        id: each.commit,
        onTrunk: onTrunk.get(each.commit)?.onTrunk === true,
        at: onTrunk.get(each.commit)?.at ?? null,
      }))
      const doneOnTrunk = (linked?.done ?? []).some(each => onTrunk.get(each.commit)?.onTrunk === true)
      const advancedOnTrunk = (linked?.advanced ?? []).some(each => onTrunk.get(each.commit)?.onTrunk === true)
      const threads = threadsOf(item.id)
      const stage = itemStage({
        doneOnTrunk,
        built: commits.some(commit => !commit.onTrunk),
        // The author's own `**IN FLIGHT**` says the work started before any trailer names it.
        started: advancedOnTrunk || threads.length > 0 || headline.label === 'In flight',
      })
      const state = itemState({ doneOnTrunk, advancedOnTrunk, checked: item.checked })
      const queue = stage === 'built' ? queueOf(threads) : null
      const itemRow: BoardRow = {
        key: `${input.project}:${item.id}`,
        project: input.project,
        id: item.id,
        kind: 'item',
        text: item.text,
        ...headline,
        stage,
        stageText: stageTextOf({ stage, attention: null, queue }),
        mark: marks[stage],
        state,
        ...crumb,
        threads: [...threads],
        ...writtenInOf(item.id, threads),
        commits,
        writtenAt: writtenAt(file.path, item.line),
        attention: null,
        questions: [],
        waitingQuestions: [],
        next: null,
        command: null,
        stalled: null,
        queue,
        path: file.path,
        line: item.line,
      }
      rows.push(item.body === undefined ? itemRow : { ...itemRow, body: item.body })
    }
    for (const ask of file.asks) {
      if (ask.dupe !== null) continue
      const written = ask.revs.map(rev => ({ id: rev, onTrunk: revisionOf(rev)?.onTrunk === true, at: revisionOf(rev)?.at ?? null }))
      // A landed `Work-Done: <ask id>` lands the ask without anyone writing `rev:` into the file.
      const done = (links.get(ask.id)?.done ?? [])
        .filter(each => !ask.revs.some(rev => each.commit.startsWith(rev)))
        .map(each => ({ id: each.commit, onTrunk: onTrunk.get(each.commit)?.onTrunk === true, at: onTrunk.get(each.commit)?.at ?? null }))
      const commits = [...written, ...done]
      const threads = threadsOf(ask.id)
      const stage = askStage(ask, commits, threads.length > 0)
      // A landed ask is done for the person (owner, 2026-12-18): only an open decision of theirs needs them.
      const attention =
        stage !== 'landed' && ask.owner === 'person' && (ask.state === 'open' || ask.state === 'answered') ? { action: 'decide' as const } : null
      const queue = stage === 'built' ? queueOf(threads) : null
      rows.push({
        key: `${input.project}:${ask.id}`,
        project: input.project,
        id: ask.id,
        kind: 'ask',
        text: ask.text,
        ...WorkstreamHeadline.of(ask.text),
        stage,
        stageText: stageTextOf({ stage, attention, queue }),
        mark: marks[stage],
        state: ask.state,
        ...crumb,
        threads: [...threads],
        ...writtenInOf(ask.id, threads),
        commits,
        writtenAt: writtenAt(file.path, ask.line),
        attention,
        questions: [...ask.questions],
        waitingQuestions: [],
        next: attention === null ? null : attention.action,
        command: commandOf({ id: ask.id, attention, questions: ask.questions }),
        stalled: stage === 'closed' ? null : (stalledOf.get(ask.id) ?? null),
        queue,
        path: file.path,
        line: ask.line,
      })
    }
  }

  const kept = WorkstreamFilters.apply(rows, input.filter ?? {})
  const changelog = ordered
    .filter(revision => revision.onTrunk && revision.at >= input.since)
    .flatMap(revision => {
      const links = WorkstreamTrailers.parse(revision.description)
      const changelog = links.changelog
      if (changelog._tag !== 'Lines') return []
      const title = revision.description.split(/\r?\n/u)[0] ?? ''
      const items = [...new Set([...links.items, ...links.done])]
      return [
        {
          project: input.project,
          commit: revision.commit,
          change: revision.change,
          title,
          area: changelogArea(title),
          at: revision.at,
          lines: [...changelog.lines],
          items,
        },
      ]
    })
    .toReversed()
  return { rows: kept, groups: groups(kept), changelog, duplicates }
}

const counts = (rows: ReadonlyArray<BoardRow>) => ({
  queued: rows.filter(row => row.stage === 'queued').length,
  inProgress: rows.filter(row => row.stage === 'in-progress').length,
  built: rows.filter(row => row.stage === 'built').length,
  landed: rows.filter(row => row.stage === 'landed').length,
  closed: rows.filter(row => row.stage === 'closed').length,
  needsYou: rows.filter(row => row.attention !== null).length,
})

export const WorkstreamBoard = { compute, counts, fleetPlaces, groups }
