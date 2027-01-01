import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { runsList, runsStatusLines, runsWatchLifecycle, type RunSummary } from '@notrecode/runs/contracts'
import { messagesList, StartedBy, type StartedByCreator, threadsGet, threadsList } from '@notrecode/threads/contracts'
import {
  type PlacementFacts,
  type ThreadFacts,
  threadsCounts,
  threadsCountsChanges,
  threadsFacts,
  threadsPlacementFacts,
  threadsReadable,
} from '@notrecode/threads/facts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Array, Effect, Stream } from 'effect'
import { turnRunKind } from './contracts.ts'
import { SlotWords } from '@notrecode/runs/slot-place'
import { questionsList } from './question-contracts.ts'

/** The thread list row's state and activity (`threads.facts`): what the thread's last turn is doing, in a few words. */

const working: ReadonlyArray<string> = ['running']
/** `queued`: a turn that has not started yet, in line for a slot or not. */
const waiting: ReadonlyArray<string> = ['queued', 'waitingApproval', 'waiting', 'paused']

/** What a row waits on while its turn is parked on a spent plan's reset (an external turn's `quota-reset:<n>` wait). */
const quotaWait = 'quota'

/** What a row waits on the person for while its run is held back for its project's own settings (`RunSummary.held`). */
const heldWait = 'held'

/** What a held run waits for while its project's settings are checked again by itself: nothing for a person to do. */
const settingsCheck = { on: "its project's settings are checked again by itself", at: null }

/** The event a CLI session's background work waits on (`agent.background:<keeper>:<line>`). */
const backgroundEventPrefix = 'agent.background:'

type BackgroundRun = {
  readonly kind: string
  readonly state: string
  readonly pendingWait?: { readonly kind: string; readonly event: string | null; readonly reason?: { readonly label: string } | null } | null
  readonly backgroundTasks?: number | undefined
}

interface BackgroundWait {
  readonly jobs: number
  readonly reason: string
}

/** The background jobs the thread's latest background-work run waits on, and its words for them; none when no run waits on its named event. */
const backgroundOf = (runs: ReadonlyArray<BackgroundRun>): BackgroundWait => {
  for (const run of runs) {
    if (!run.kind.endsWith('.background') || run.state !== 'waiting') continue
    const wait = run.pendingWait
    if (wait === null || wait === undefined || wait.kind !== 'event' || wait.event?.startsWith(backgroundEventPrefix) !== true) continue

    return { jobs: run.backgroundTasks ?? 1, reason: wait.reason?.label ?? '' }
  }

  return { jobs: 0, reason: '' }
}

/**
 * The reset a turn every account refused for quota waits for: its run is parked on a `quota-reset:<n>` timer (a strict
 * turn, or the follow-up `agent-runtimes.quotaResume` starts). `null` for any other run.
 */
const quotaResetOf = (run: { readonly state: string; readonly pendingWait?: { readonly key: string; readonly until: number | null } | null } | undefined) =>
  run === undefined ? null : QuotaWait.until(run)

/** `Using fs.read` while a tool call has no result yet, `Thinking` otherwise. */
const activityOf = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 4 })

    const answered = new Set(page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolResult' ? [part.callId] : []))))
    for (const message of page.messages)
      for (const part of message.parts.toReversed()) if (part._tag === 'ToolCall' && !answered.has(part.callId)) return `Using ${part.tool}`
    return 'Thinking'
  }).pipe(Effect.orElseSucceed(() => 'Thinking'))

/**
 * The tool each thread's run waits on the person for, by thread: any run kind (a turn, a CLI's question, a workflow), so a
 * row waiting on someone is grouped under Needs you whatever parked it. A run only a person can start in its project
 * (`held`) waits on them too; an approval on the same thread is said first.
 */
const personWaitsOf = (going: ReadonlyArray<RunSummary>): ReadonlyMap<string, string> => {
  const held = going.flatMap(run => (run.threadId !== null && run.held?.needsYou === true ? [[run.threadId, heldWait] as const] : []))
  const asked = going.flatMap(run =>
    run.threadId === null || run.pendingApproval === null || run.state !== 'waitingApproval'
      ? []
      : [[run.threadId, run.pendingApproval.request?.tool ?? 'approval'] as const],
  )

  return new Map([...held, ...asked])
}

/** The file each thread's waiting call works on, by thread (`theme.ts`); none when the call names no file. */
const waitTargetsOf = (going: ReadonlyArray<RunSummary>): ReadonlyMap<string, string> =>
  new Map(
    going.flatMap(run => {
      const target = run.state === 'waitingApproval' ? (run.pendingApproval?.request?.subject ?? '') : ''
      const last = target.split('/').findLast(part => part !== '') ?? ''
      return run.threadId === null || last === '' ? [] : [[run.threadId, last] as const]
    }),
  )

/** The runs still going on a thread that the list draws it working or waiting for (`ThreadSections.runRowState`). */
const goingOn: ReadonlyArray<'queued' | 'running' | 'waitingApproval' | 'waiting' | 'paused'> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/** Every run still going: few ever are, so they are read by state and matched to the threads by the caller. */
const goingRuns = Effect.gen(function* () {
  return yield* (yield* Kernel).invoke(runsList, { states: goingOn, limit: 1000 })
})

/**
 * The row state a thread's runs still going give it, by the list's own live reading: an external CLI's turn works as an
 * agent loop turn does, and a CLI session's background work waits for its jobs. `null` when none moves the row.
 */
const liveOf = (runs: ReadonlyArray<Pick<RunSummary, 'kind' | 'state' | 'held'>>) => {
  const states = runs.map(ThreadSections.runRowState)

  return states.includes('working') ? ('working' as const) : states.includes('waiting') ? ('waiting' as const) : null
}

/** The most threads one `runs.list` call names. */
const threadsPerRead = 1000

/** Each named thread's newest run, of one kind or of any. */
const newestRuns = Effect.fn('thread facts newest runs')(function* (threads: ReadonlyArray<string>, kind?: string) {
  const kernel = yield* Kernel
  const runs = yield* Effect.forEach(Array.chunksOf(threads, threadsPerRead), threadIds =>
    kernel.invoke(runsList, { threadIds, ...(kind === undefined ? {} : { kind }), perThread: 1, limit: threadsPerRead }),
  )

  return runs.flat()
})

const backgroundSuffix = '.background'

/**
 * The CLI turn behind each thread's newest run when that run is the CLI's background work: the background run is written
 * last, so it hid the turn, and the row had no time of its own (owner 2026-12-25: a subagent's row gave its whole age).
 */
const turnsBehind = Effect.fn('thread facts turns behind background work')(function* (newest: typeof runsList.output.Type) {
  const byKind = Map.groupBy(
    newest.filter(run => run.kind.endsWith(backgroundSuffix)),
    run => run.kind.slice(0, -backgroundSuffix.length),
  )
  const turns = yield* Effect.forEach(
    byKind,
    ([kind, runs]) =>
      newestRuns(
        runs.flatMap(run => run.threadId ?? []),
        kind,
      ),
    { concurrency: 3 },
  )

  return new Map(turns.flat().flatMap(run => (run.threadId === null ? [] : [[run.threadId, run] as const])))
})

/**
 * The runs a page's facts are placed by, read in a fixed handful of bulk calls for the whole page (the same reading as
 * `threads.placementFacts`): each thread's last turn, the runs still going (the ones waiting on the person or held among them), and
 * each thread's newest run of any kind (whether it ever ran, and the model an external CLI's turn ran). A page of a hundred
 * rows costs three reads, never one per row, and one more per CLI whose background work was written last (`turnsBehind`). The newest runs are asked for by thread: each is found on the index, whatever the history holds.
 */
const bulkRuns = Effect.fn('thread facts runs')(function* (threads: ReadonlyArray<string>) {
  const [lastTurns, going, anyRuns] = yield* Effect.all([newestRuns(threads, turnRunKind), goingRuns, newestRuns(threads)], { concurrency: 3 })
  const behindOf = yield* turnsBehind(anyRuns)

  return {
    waits: personWaitsOf(going),
    waitTargets: waitTargetsOf(going),
    behindOf,
    lastOf: new Map(lastTurns.flatMap(run => (run.threadId === null ? [] : [[run.threadId, run] as const]))),
    goingOf: Map.groupBy(going, run => run.threadId ?? ''),
    used: new Set(anyRuns.flatMap(run => (run.threadId === null ? [] : [run.threadId]))),
    latestOf: new Map(anyRuns.flatMap(run => (run.threadId === null ? [] : [[run.threadId, run] as const]))),
  }
})

type RunsRead = Effect.Success<ReturnType<typeof bulkRuns>>
type RowFacts = Pick<ThreadFacts, 'thread' | 'state' | 'waitingOn' | 'empty'>

/** What a thread's runs decide about its row's place: its state, what it waits on the person for, and whether it is empty. */
type RunPlacement = Pick<ThreadFacts, 'state' | 'waitingOn' | 'empty'>

/**
 * A thread's state from its runs, one reading for a row's facts and for the counts' bulk read: waiting on the person
 * unless its last turn runs, else its last turn's state, a run of another kind still going (`liveOf`), or a failed
 * last turn. `empty` stays the thread's own unless a run was ever recorded on it.
 */
const stateFromRuns = (input: {
  /** The tool the thread asks the person about, when that decides the row (`placedOf`). */
  readonly waitingOn: string | undefined
  readonly last: Pick<RunSummary, 'state' | 'held'> | undefined
  /** The reset the last turn waits for when it is parked on a spent quota (`quotaResetOf`). */
  readonly quotaReset: number | null
  readonly live: 'working' | 'waiting' | null
  readonly empty: boolean
  readonly anyRun: boolean
  /** What the thread says without its runs: an earlier finalize's (a mirrored subagent's state), or idle. */
  readonly base: Pick<ThreadFacts, 'state' | 'waitingOn'>
}): RunPlacement => {
  const last = input.last
  const waitingOn = input.base.waitingOn
  if (input.waitingOn !== undefined) return { state: 'waiting', waitingOn: input.waitingOn, empty: false }
  if (input.quotaReset !== null) return { state: 'waiting', waitingOn: quotaWait, empty: false }
  if (last === undefined)
    return input.live !== null ? { state: input.live, waitingOn, empty: false } : { state: input.base.state, waitingOn, empty: input.empty && !input.anyRun }
  if (last.held !== undefined) return { state: 'waiting', waitingOn, empty: false }
  if (working.includes(last.state)) return { state: 'working', waitingOn, empty: false }
  // A turn waiting to start leaves its thread running while another run of the thread still works.
  if (waiting.includes(last.state)) return { state: input.live === 'working' ? 'working' : 'waiting', waitingOn, empty: false }
  if (input.live !== null) return { state: input.live, waitingOn, empty: false }
  return { state: last.state === 'failed' ? 'failed' : input.base.state, waitingOn, empty: false }
}

/** One row's reading of the bulk runs: the last turn it has, whether it asks the person, and how it places. */
const placedOf = (base: RowFacts, runs: RunsRead) => {
  const waitingOn = runs.waits.get(base.thread)
  // The thread's last turn, an external CLI's included (owner 2026-12-20: a subagent whose Vibe turn failed read idle).
  const turn = runs.lastOf.get(base.thread)
  const newest = runs.behindOf.get(base.thread) ?? runs.latestOf.get(base.thread)
  const last =
    newest !== undefined && newest.kind !== turnRunKind && ThreadSections.isTurnKind(newest.kind) && (turn === undefined || newest.createdAt > turn.createdAt)
      ? newest
      : turn
  // A newer turn that only waits in line (a wake run queued behind the turn that asks) does no work: the request stays shown.
  const asksPerson = waitingOn !== undefined && (last?.state !== 'running' || last.held !== undefined)
  const turnGoes = last !== undefined && (working.includes(last.state) || waiting.includes(last.state))
  const going = runs.goingOf.get(base.thread) ?? []
  const live = asksPerson || (turnGoes && last.state !== 'queued') ? null : liveOf(going)
  const anyRun = base.empty && runs.used.has(base.thread)
  const quotaReset = asksPerson ? null : quotaResetOf(last)
  const placement = stateFromRuns({ waitingOn: asksPerson ? waitingOn : undefined, last, quotaReset, live, empty: base.empty, anyRun, base })
  const line =
    last?.held === undefined && placement.state === 'waiting' && placement.waitingOn === ''
      ? (last?.place ?? going.find(run => run.place !== undefined)?.place)
      : undefined
  const placed = { ...placement, inLine: line !== undefined }
  // A background wait only decides the row when no turn works or waits on the person and no other run works.
  const background = asksPerson || turnGoes || live === 'working' ? { jobs: 0, reason: '' } : backgroundOf(going)
  // Any other wait in the row's name says why itself: the turn that waits, else a run beside it.
  const waitsBeside = [...(turnGoes ? [last] : []), ...going].find(run => run.state === 'waiting' && run.pendingWait?.reason !== undefined)
  const ownReason = asksPerson || placed.state !== 'waiting' ? '' : (waitsBeside?.pendingWait?.reason?.label ?? '')
  const held = placed.waitingOn === heldWait ? going.findLast(run => run.held?.needsYou)?.held : undefined
  const waits = {
    backgroundJobs: background.jobs,
    waitReason: background.reason || ownReason,
    ...(held?.untrusted ? { heldUntrusted: true as const } : {}),
  }
  // Nobody has to act while the check is made again by itself: the row waits as one parked on a wake does.
  const wake = !asksPerson && last?.held !== undefined ? { wake: settingsCheck } : {}
  return { last, asksPerson, turnGoes, live, placed: { ...placed, ...wake }, line, quotaReset, waits }
}

/** A row's facts from the bulk runs: `activity` is read only for a thread that works right now. */
const factsWithRuns = (input: { readonly base: ReadonlyArray<ThreadFacts>; readonly runs: RunsRead }) =>
  Effect.forEach(
    input.base,
    base => {
      const { last, asksPerson, turnGoes, live, placed, line, quotaReset, waits } = placedOf(base, input.runs)
      // The model of the thread's newest run of any kind: an external CLI's turn (`agent.external.*`) names one too.
      const model = input.runs.latestOf.get(base.thread)?.agent?.model ?? last?.agent?.model ?? base.model
      const target = asksPerson ? input.runs.waitTargets.get(base.thread) : undefined
      const waitingWhat = target === undefined ? {} : { waitingWhat: target }
      // No run says anything: the row keeps what it was given, a mirrored subagent's state and activity included.
      if (last === undefined && live === null && !asksPerson) return Effect.succeed({ ...base, empty: placed.empty, model, ...waits })
      const withActivity = (activity: string): ThreadFacts =>
        last === undefined
          ? { ...base, ...placed, activity, model, ...waits }
          : asksPerson
            ? // A row waiting on the person still names the model that asked, as the sidebar's logo shows it.
              { ...base, ...placed, activity, model, ...waits, ...waitingWhat }
            : {
                ...base,
                ...placed,
                activity,
                host: last.host ?? '',
                startedAt: last.createdAt,
                endedAt: turnGoes ? null : last.updatedAt,
                model,
                ...waits,
              }
      if (quotaReset !== null) return Effect.succeed({ ...withActivity('Quota spent'), resumesAt: quotaReset })
      if (placed.waitingOn !== '') return Effect.succeed(withActivity('Waiting for you'))
      if (placed.state === 'working') return Effect.map(activityOf(base.thread), withActivity)
      if (placed.state !== 'waiting') return Effect.succeed(withActivity(base.activity))
      if (line !== undefined) return Effect.succeed(withActivity(SlotWords.row(line)))
      const approval = last !== undefined && waiting.includes(last.state) && last.pendingApproval !== null
      return Effect.succeed(withActivity(approval ? 'Waiting for approval' : 'Waiting'))
    },
    { concurrency: 8 },
  )

/**
 * The placement facts of every thread at once (`threads.placementFacts`, what `threads.counts` counts): the same reading
 * of runs as a row's facts (`stateFromRuns`), from the bulk reads of `bulkRuns`.
 */
const placementsOf = (facts: ReadonlyArray<PlacementFacts>) =>
  facts.length === 0
    ? Effect.succeed(facts)
    : bulkRuns(facts.map(fact => fact.thread)).pipe(
        Effect.map(runs =>
          facts.map(base => {
            const { last, turnGoes, placed, waits } = placedOf(base, runs)
            const times = last === undefined ? {} : { startedAt: last.createdAt, endedAt: turnGoes ? null : last.updatedAt }
            return { ...base, ...placed, ...times, ...waits }
          }),
        ),
        Effect.orElseSucceed(() => facts),
      )

/**
 * A thread's draft mark (`threads.list`): a thread with any run — a turn running, parked or finished without posting a
 * message — was used, so it is never an empty draft. One bulk read answers the whole page of empty rows.
 */
const hasAnyRun = (threads: ReadonlyArray<string>) =>
  threads.length === 0
    ? Effect.succeed<ReadonlyArray<boolean>>([])
    : newestRuns(threads).pipe(
        Effect.map(runs => {
          const used = new Set(runs.map(run => run.threadId))
          return threads.map(thread => used.has(thread))
        }),
        Effect.orElseSucceed(() => threads.map(() => false)),
      )

const threadListEmptyContribution = whenLoaded(
  contribute(threadsList).finalize({
    name: 'agent-loop-used',
    map: output =>
      Effect.gen(function* () {
        if (output.empty.length === 0) return output
        const used = yield* hasAnyRun(output.empty)
        const empty = output.empty.filter((_, index) => !used[index])

        return empty.length === output.empty.length ? output : { ...output, empty }
      }),
  }),
)

const threadFactsContribution = whenLoaded(
  contribute(threadsFacts).finalize({
    name: 'agent-loop-state',
    map: output =>
      output.facts.length === 0
        ? Effect.succeed(output)
        : // Every row reads the newest run of any kind: its model, and whether an empty row was ever used.
          bulkRuns(output.facts.map(fact => fact.thread)).pipe(
            Effect.flatMap(runs => factsWithRuns({ base: output.facts, runs })),
            Effect.map(facts => ({ facts })),
            Effect.orElseSucceed(() => output),
          ),
  }),
)

/** What `threads.counts` counts in: a project and the creators (multiplayer M77), each every one when absent. */
interface CountScope {
  readonly project?: string | undefined
  readonly startedBy?: ReadonlyArray<StartedByCreator> | undefined
}

/** Of these threads, the ones the caller may read in `scope`'s project and started by its creators, as `threads.list` keeps them. */
const inScope = Effect.fn('threads count in scope')(function* (threads: ReadonlyArray<string>, scope: CountScope) {
  const kernel = yield* Kernel
  const { threads: read } = yield* kernel.invoke(threadsReadable, { threads })
  if (scope.project === undefined && scope.startedBy === undefined) return read
  const inside = yield* Effect.forEach(
    read,
    thread =>
      kernel.invoke(threadsGet, { thread }).pipe(
        Effect.map(found => (scope.project === undefined || found.project === scope.project) && StartedBy.keeps(found.createdBy, scope.startedBy)),
        Effect.orElseSucceed(() => false),
      ),
    { concurrency: 8 },
  )

  return read.filter((_, index) => inside[index] === true)
})

/**
 * Threads blocked on the caller (`threads.counts` attention, the rail's red badge): a run of any kind waiting for an
 * approval, or a question asked of the caller and not answered, counted in the thread it is relayed to (where the person
 * answers it).
 */
const attentionCount = (scope: CountScope) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const waits = personWaitsOf(yield* goingRuns.pipe(Effect.orElseSucceed(() => [])))
    const questions = yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(Effect.orElseSucceed(() => []))

    const threads = new Set([
      ...waits.keys(),
      ...questions.flatMap(question => [question.relayThreadId ?? question.threadId ?? ''].filter(thread => thread !== '')),
    ])

    return (yield* inScope([...threads], scope)).length
  }).pipe(Effect.orElseSucceed(() => 0))

const threadCountsContribution = whenLoaded(
  contribute(threadsCounts).finalize({
    name: 'agent-loop-attention',
    map: (output, input) => Effect.map(attentionCount(input), attention => ({ ...output, attention })),
  }),
)

/**
 * "N running · N in line" (`runs.statusLines`): the threads this server's list counts so, so the bar and the list say the
 * same numbers, plus the runs that belong to no thread, which the list cannot show. Each left out at zero, as the operation
 * leaves it.
 */
const runningContribution = whenLoaded(
  contribute(runsStatusLines).finalize({
    name: 'agent-loop-running',
    map: output =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const [counts, runs] = yield* Effect.all(
          [kernel.invoke(threadsCounts, { localOnly: true }), kernel.invoke(runsList, { states: ['queued', 'running'] })],
          {
            concurrency: 2,
          },
        )
        const { lines } = output
        const threadless = runs.filter(run => run.threadId === null && run.held === undefined)
        const working = counts.working + threadless.filter(run => run.state === 'running').length
        const inLine = counts.inLine + threadless.filter(run => run.place !== undefined).length

        return { lines, ...(working === 0 ? {} : { working }), ...(inLine === 0 ? {} : { inLine }) }
      }).pipe(Effect.orElseSucceed(() => output)),
  }),
)

/** A run starting, parking or settling moves `working`, `answered` and `attention`, so `threads.countsWatch` counts again. */
const countsChangesContribution = whenLoaded(
  contribute(threadsCountsChanges).around({
    name: 'agent-loop-runs',
    wrap: next => input =>
      Stream.merge(
        next(input),
        Stream.unwrap(
          Effect.gen(function* () {
            const kernel = yield* Kernel

            return kernel.stream(runsWatchLifecycle, {})
          }),
        ).pipe(
          Stream.as({}),
          Stream.catch(() => Stream.empty),
        ),
      ),
  }),
)

const placementFactsContribution = whenLoaded(
  contribute(threadsPlacementFacts).finalize({
    name: 'agent-loop-state',
    map: output => Effect.map(placementsOf(output.facts), facts => ({ facts })),
  }),
)

export const threadListContributions = [
  threadFactsContribution,
  threadCountsContribution,
  runningContribution,
  countsChangesContribution,
  threadListEmptyContribution,
  placementFactsContribution,
]
