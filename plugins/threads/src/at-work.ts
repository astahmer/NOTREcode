import { Kernel } from '@notrecode/kernel/kernel-service'
import { type RunSummary, runsList } from '@notrecode/runs/contracts'
import type { StatusRow, StatusRows } from '@notrecode/runtime-contracts/status-rows'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { uiContributionsId } from '@notrecode/runtime-contracts/ui'
import { Array, Effect, Schema } from 'effect'
import { threadsTitles } from './contracts.ts'
import { type ThreadFacts, threadsFacts, threadsPlacementFacts } from './facts-contracts.ts'
import { reviewWait, reviewWaitWords } from './thread-sections.ts'

/**
 * `threads.atWork`: the rows behind the status bar's "N at work". The threads are the ones `threads.counts` counts, read
 * from the same `threads.placementFacts`, so the list and the number cannot disagree; their words come from
 * `threads.facts`, as the thread list's do.
 */

/** The most threads `threads.facts` and `threads.titles` answer in one call. */
const pageSize = 100

const goingStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const

type RowState = Exclude<StatusRow['state'], 'running'>

/** What this list reads of a declared `ToolView`; read by id, so the threads plugin does not load every contribution's Schema. */
const Declared = Schema.TaggedStruct('ToolView', {
  tool: Schema.String,
  label: Schema.String,
  activity: Schema.optionalKey(Schema.Struct({ verb: Schema.String })),
})
type Views = ReadonlyMap<string, typeof Declared.Type>

const decodeEntries = Schema.decodeUnknownEffect(Schema.Array(Schema.Json))
const decodeDeclared = Schema.decodeUnknownOption(Declared)

/** The tool rows the plugins declare, by tool; a server without the layout plugin has none, and a tool reads by its own name. */
const toolViews = Effect.gen(function* () {
  const entries = yield* decodeEntries(yield* (yield* Kernel).invokeEncoded(uiContributionsId, {}))

  return new Map(Array.getSomes(entries.map(entry => decodeDeclared(entry))).map(view => [view.tool, view] as const))
}).pipe(Effect.orElseSucceed((): Views => new Map()))

/** The verb a tool's view declares for what it did (`ToolView.activity`), as what it does now and what it asks to do. */
const deeds = new Map([
  ['Ran', { now: 'Running a command', ask: 'run a command' }],
  ['Read', { now: 'Reading files', ask: 'read a file' }],
  ['Wrote', { now: 'Writing a file', ask: 'write a file' }],
  ['Edited', { now: 'Editing files', ask: 'edit a file' }],
  ['Searched', { now: 'Searching', ask: 'search' }],
])

const deedOf = (tool: string, views: Views) => {
  const view = views.get(tool)
  const deed = deeds.get(view?.activity?.verb ?? '')
  if (deed !== undefined) return deed
  // An MCP tool's server prefix says nothing here.
  const label = view?.label ?? ToolViews.label(undefined, tool.replace(/^mcp__.+?__/u, ''))
  return { now: `Using ${label}`, ask: `use ${label}` }
}

/** A group's name: one of the row states, or `failed` for the last turns that ended red (`includeFailed`). */
type GroupId = RowState | 'failed'

/** The list's groups in the order they are drawn: what needs the person, what works, what will. */
const groups: ReadonlyArray<{ readonly id: GroupId; readonly title: string }> = [
  { id: 'asks', title: 'Needs you' },
  // A failed last turn asks for the person like a question does (the thread list's own rule), and its own group says why.
  { id: 'failed', title: 'Failed' },
  { id: 'working', title: 'Working' },
  { id: 'inLine', title: 'In line' },
  { id: 'waiting', title: 'Waiting' },
]

/** The words a failed thread's row says instead of what it waits for: nothing runs, and the last turn ended red. */
const failedWords = 'The last turn failed'

/**
 * Whether a thread's last turn failed and nobody answered it yet: not marked done, not settled by the settle delay, and
 * not an empty draft, so the list of what needs a person holds it until a message or a mark takes it out. It reads the
 * four fields a placement fact also carries, so a read that only placed the threads needs no facts page to ask it.
 */
const failedSince = (facts: Pick<ThreadFacts, 'state' | 'done' | 'settled' | 'empty'>): boolean =>
  facts.state === 'failed' && !facts.done && !facts.settled && !facts.empty

const stateOf = (facts: ThreadFacts): RowState => {
  if (facts.state === 'working') return 'working'
  // A turn on a spent quota goes on by itself at the reset: nobody has to act.
  if (facts.waitingOn !== '' && facts.waitingOn !== 'quota') return 'asks'
  return facts.inLine ? 'inLine' : 'waiting'
}

const asksFor = (waitingOn: string, views: Views): string => {
  if (waitingOn === 'question') return 'Asks you a question'
  if (waitingOn === 'held') return 'Run it in its project'
  if (waitingOn === 'approval') return 'Asks for your approval'
  if (waitingOn === reviewWait) return reviewWaitWords
  return `Asks to ${deedOf(waitingOn, views).ask}`
}

/** `Waits for 2 runs to finish`, `Until PR acme/app#12 merged`: the event alone would read as if it had come. */
const wakesOn = (words: string): string => (words.endsWith(' to finish') ? `Waits for ${words}` : `Until ${words}`)

/** `Waits for 2 background commands`, or `Waits for: Run the unit tests` when the job has a name, which alone would read as work. */
const jobsOf = ({ backgroundJobs, waitReason }: ThreadFacts): string => {
  if (waitReason !== '' && !/^\d+ background command/u.test(waitReason)) return `Waits for: ${waitReason}`
  return backgroundJobs === 1 ? 'Waits for a background command' : `Waits for ${String(backgroundJobs)} background commands`
}

/** What a waiting thread waits for; any other wait's own words are a sentence (`Waiting for sign-in`) and stand as they are. */
const waitsFor = (options: { readonly facts: ThreadFacts; readonly childrenMove: boolean }): Pick<StatusRow, 'detail' | 'at'> => {
  const { childrenMove, facts } = options
  if (facts.waitingOn === 'quota') return { detail: facts.resumesAt === null ? 'Quota spent' : 'Quota spent, resumes', at: facts.resumesAt }
  if (facts.wake?.dead !== undefined) return { detail: 'Nothing will wake it: send it a message', at: null }
  if (facts.backgroundJobs > 0) return { detail: jobsOf(facts), at: null }
  if (facts.waitReason !== '') return { detail: facts.waitReason, at: null }
  if (facts.wake !== null) return facts.wake.at === null ? { detail: wakesOn(facts.wake.on), at: null } : { detail: 'Wakes', at: facts.wake.at }
  return { detail: childrenMove ? 'Waits for its subagents' : 'Waits for an event', at: null }
}

const detailOf = (options: {
  readonly facts: ThreadFacts
  readonly state: RowState
  readonly childrenMove: boolean
  readonly views: Views
}): Pick<StatusRow, 'detail' | 'at'> => {
  const { facts, state, views } = options
  if (state === 'asks') return { detail: asksFor(facts.waitingOn, views), at: null }
  if (state === 'waiting') return waitsFor(options)
  if (state === 'inLine') {
    // `SlotWords.shortened`, without the module: it would load the shared text helpers into every test that boots threads.
    const words = facts.activity.replace(/^Waiting to start, /u, '')
    return { detail: words === 'next' ? 'Next to start' : words, at: null }
  }
  const using = /^Using (.+)$/u.exec(facts.activity)?.[1]
  return { detail: using === undefined ? facts.activity || 'Working' : deedOf(using, views).now, at: null }
}

/** The rows of one group with each subagent under its parent when both are in it; the order of `rows` holds otherwise. */
const nested = (rows: ReadonlyArray<StatusRow>, parentOf: (id: string) => string | null): ReadonlyArray<StatusRow> => {
  const inGroup = new Set(rows.map(row => row.id))
  const under = Map.groupBy(rows, row => {
    const parent = parentOf(row.id)
    return parent !== null && parent !== row.id && inGroup.has(parent) ? parent : ''
  })
  const place = (parent: string, depth: number): ReadonlyArray<StatusRow> =>
    (under.get(parent) ?? []).flatMap(row => [{ ...row, depth }, ...place(row.id, depth + 1)])

  return place('', 0)
}

const looseWords = (run: RunSummary): readonly [RowState, string] => {
  switch (run.state) {
    case 'running':
      return ['working', 'Running']
    case 'waitingApproval':
      return ['asks', 'Asks for your approval']
    case 'paused':
      return ['asks', 'Paused by you']
    case 'queued':
      return ['inLine', 'In line']
    default:
      return ['waiting', run.pendingWait?.reason?.label ?? 'Waits for an event']
  }
}

/** A run no thread owns (an trigger, a schedule), by what it is; the Runs panel opens on it. */
const looseRow = (run: RunSummary): StatusRow => {
  const [state, words] = looseWords(run)
  return {
    id: run.runId,
    title: ToolViews.label(undefined, run.kind),
    detail: words,
    at: null,
    since: state === 'working' ? run.createdAt : run.updatedAt,
    state,
    model: run.agent?.model ?? '',
    account: '',
    depth: 0,
    parent: '',
    command: { command: 'page.panel.open', input: { kind: 'runs', params: { runId: run.runId } } },
  }
}

/** A row and the group it stands in: a failed thread's state says what it asks (the person), its group says why. */
interface Bucket {
  readonly row: StatusRow
  readonly group: GroupId
}

/**
 * The order of the groups a folded rail draws from (Working and Failed): the threads a person started first, the
 * subagents that work under one after them (`row.parent` names a subagent's parent). The rail shows four tiles of each,
 * so ten subagents must not fill them while the thread they work for stands below the fold; they still count in its `+N`.
 */
const startedFirst = (rows: ReadonlyArray<StatusRow>): ReadonlyArray<StatusRow> =>
  rows.toSorted((left, right) => Number(left.parent !== '') - Number(right.parent !== ''))

/**
 * Each group's rows in the order its list draws them: who waits longest for the person first where a row queues for one,
 * what moved last first elsewhere, and in the two groups a folded rail draws from (Working and Failed) the threads a
 * person started before the subagents that work under one — the rail shows four tiles of each, and a subagent still counts
 * in its `+N`.
 */
const orderedRows = (buckets: ReadonlyArray<Bucket>, placeOf: ReadonlyMap<string, number>) => {
  const newestFirst = buckets.toSorted((left, right) => (right.row.since ?? 0) - (left.row.since ?? 0))
  const rowsIn = (group: GroupId) => newestFirst.filter(entry => entry.group === group).map(entry => entry.row)

  return {
    asks: rowsIn('asks').toReversed(),
    failed: startedFirst(rowsIn('failed')),
    working: startedFirst(rowsIn('working')),
    inLine: rowsIn('inLine').toSorted((left, right) => (placeOf.get(left.id) ?? Infinity) - (placeOf.get(right.id) ?? Infinity)),
    waiting: rowsIn('waiting'),
  } satisfies Record<GroupId, ReadonlyArray<StatusRow>>
}

const read = (input: { readonly includeFailed: boolean }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const placed = (yield* kernel.invoke(threadsPlacementFacts, {})).facts
    const parents = new Map(placed.map(fact => [fact.thread, fact.parent] as const))
    const moving = placed.filter(fact => fact.state === 'working' || fact.state === 'waiting')
    // Asked for a folded rail's list, the threads whose last turn failed come too: a folded sidebar has no thread list to
    // say so (the status bar's list asks without them, so it stays what runs now).
    const failing = input.includeFailed ? placed.filter(failedSince) : []
    const failedThreads = new Set(failing.map(fact => fact.thread))
    const listed = [...moving, ...failing]
    const pages = Array.chunksOf(
      listed.map(fact => fact.thread),
      pageSize,
    )
    // A parent that rests is not a row, and still names the subagent that works under it.
    const named = [...new Set(listed.flatMap(fact => (fact.parent === null ? [fact.thread] : [fact.thread, fact.parent])))]
    const [factPages, titlePages, runs, views] = yield* Effect.all(
      [
        Effect.forEach(pages, threads => kernel.invoke(threadsFacts, { threads }), { concurrency: 3 }),
        Effect.forEach(Array.chunksOf(named, pageSize), threads => kernel.invoke(threadsTitles, { threads }), { concurrency: 3 }),
        // Without the runs plugin nothing runs outside a thread.
        kernel.invoke(runsList, { states: goingStates, limit: 1000 }).pipe(Effect.orElseSucceed((): ReadonlyArray<RunSummary> => [])),
        toolViews,
      ],
      { concurrency: 4 },
    )
    yield* Effect.annotateCurrentSpan({ threads: listed.length })
    const titles = new Map(titlePages.flatMap(page => page.threads.map(thread => [thread.id, thread.title] as const)))
    const titleOf = (id: string) => titles.get(id)?.trim() || 'Untitled thread'
    const listedParents = new Set(listed.flatMap(fact => fact.parent ?? []))
    const parkedAt = new Map<string, number>()
    const placeOf = new Map<string, number>()
    for (const run of runs) {
      if (run.threadId === null || run.state === 'running') continue
      parkedAt.set(run.threadId, Math.max(run.updatedAt, parkedAt.get(run.threadId) ?? 0))
      if (run.place !== undefined) placeOf.set(run.threadId, run.place.at)
    }

    const buckets = factPages
      .flatMap(page => page.facts)
      // A thread that came to rest between the two reads is no row.
      .filter(facts => facts.state === 'working' || facts.state === 'waiting' || (input.includeFailed && failedSince(facts)))
      .map((facts): Bucket => {
        const failed = failedThreads.has(facts.thread)
        const state = failed ? 'asks' : stateOf(facts)
        const title = titleOf(facts.thread)
        return {
          group: failed ? 'failed' : state,
          row: {
            id: facts.thread,
            title,
            ...(failed ? { detail: failedWords, at: null } : detailOf({ facts, state, childrenMove: listedParents.has(facts.thread), views })),
            since: failed
              ? (facts.endedAt ?? facts.startedAt)
              : state === 'working'
                ? facts.startedAt
                : (parkedAt.get(facts.thread) ?? facts.endedAt ?? facts.startedAt),
            state,
            model: facts.model,
            account: facts.account,
            depth: 0,
            parent: facts.parent === null ? '' : titleOf(facts.parent),
            command: { command: 'page.thread.open', input: { threadId: facts.thread, title } },
          },
        }
      })
    const ordered = orderedRows(buckets, placeOf)
    const loose = runs.filter(run => run.threadId === null && run.held === undefined).map(looseRow)
    const answer: StatusRows = {
      groups: [
        ...groups.map(group => ({
          ...group,
          folded: false,
          rows: nested(ordered[group.id], id => parents.get(id) ?? null),
        })),
        { id: 'loose', title: 'Not in a thread', folded: true, rows: loose },
      ].filter(group => group.rows.length > 0),
    }

    return answer
  }).pipe(Effect.withSpan('threads at work read'))

export const AtWork = { read, failedSince, startedFirst, orderedRows }
