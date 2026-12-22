import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { runsList, runsWatchLifecycle } from '@notrecode/runs/contracts'
import { messagesList, StartedBy, type StartedByCreator, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { type PlacementFacts, type ThreadFacts, threadsCounts, threadsCountsChanges, threadsFacts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Effect, Stream } from 'effect'
import { turnRunKind } from './contracts.ts'
import { questionsList } from './question-contracts.ts'

/** The thread list row's state and activity (`threads.facts`): what the thread's last turn is doing, in a few words. */

const working: ReadonlyArray<string> = ['queued', 'running']
const waiting: ReadonlyArray<string> = ['waitingApproval', 'waiting', 'paused']

/** What a row waits on while its turn is parked on a spent plan's reset (an external turn's `quota-reset:<n>` wait). */
const quotaWait = 'quota'

/** The event a CLI session's background work waits on (`agent.background:<keeper>:<line>`). */
const backgroundEventPrefix = 'agent.background:'

type BackgroundRun = {
  readonly kind: string
  readonly state: string
  readonly pendingWait?: { readonly kind: string; readonly event: string | null } | null
  readonly backgroundTasks?: number | undefined
}

/** How many background jobs the thread's latest background-work run waits on, `0` when none waits on its named event. */
const backgroundJobsOf = (runs: ReadonlyArray<BackgroundRun>): number => {
  for (const run of runs) {
    if (!run.kind.endsWith('.background') || run.state !== 'waiting') continue
    const wait = run.pendingWait
    if (wait === null || wait === undefined || wait.kind !== 'event' || wait.event?.startsWith(backgroundEventPrefix) !== true) continue

    return run.backgroundTasks ?? 1
  }

  return 0
}

/**
 * The reset a turn every account refused for quota waits for: its run is parked on a `quota-reset:<n>` timer (a strict
 * turn, or the follow-up `agent-runtimes.quotaResume` starts). `null` for any other run.
 */
const quotaResetOf = (run: { readonly state: string; readonly pendingWait?: { readonly key: string; readonly until: number | null } | null } | undefined) =>
  run !== undefined && run.state === 'waiting' && run.pendingWait?.key.startsWith('quota-reset:') === true ? run.pendingWait.until : null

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
 * row waiting on someone is grouped under Needs you whatever parked it. One read for the whole page.
 */
const personWaits = Effect.gen(function* () {
  const kernel = yield* Kernel
  const parked = yield* kernel.invoke(runsList, { states: ['waitingApproval'], limit: 500 })

  return new Map(
    parked.flatMap(run =>
      run.threadId === null || run.pendingApproval === null ? [] : [[run.threadId, run.pendingApproval.request?.tool ?? 'approval'] as const],
    ),
  )
}).pipe(Effect.orElseSucceed(() => new Map<string, string>()))

/** The runs still going on a thread that the list draws it working or waiting for (`ThreadSections.runRowState`). */
const goingOn: ReadonlyArray<'queued' | 'running' | 'waitingApproval' | 'waiting' | 'paused'> = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/**
 * The row state a thread's runs still going give it, by the list's own live reading: an external CLI's turn works as an
 * agent loop turn does, and a CLI session's background work waits for its jobs. `null` when none moves the row.
 */
const liveOf = (runs: ReadonlyArray<{ readonly kind: string; readonly state: string }>) => {
  const states = runs.map(ThreadSections.runRowState)

  return states.includes('working') ? ('working' as const) : states.includes('waiting') ? ('waiting' as const) : null
}

/**
 * The runs a page's facts are placed by, read in a fixed handful of bulk calls for the whole page (the same reading as
 * `threads.placementFacts`): parked waits, each thread's last turn, the runs still going, and each thread's newest run of
 * any kind (whether it ever ran, and the model an external CLI's turn ran). A page of a hundred rows costs four reads,
 * never one per row.
 */
const bulkRuns = Effect.fn('thread facts runs')(function* () {
  const kernel = yield* Kernel
  const [waits, lastTurns, going, anyRuns] = yield* Effect.all(
    [
      personWaits,
      kernel.invoke(runsList, { kind: turnRunKind, latestPerThread: true, limit: 1000 }),
      kernel.invoke(runsList, { states: goingOn, limit: 1000 }),
      kernel.invoke(runsList, { latestPerThread: true, limit: 1000 }),
    ],
    { concurrency: 4 },
  )

  return {
    waits,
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
 * unless its last turn works, else its last turn's state, a run of another kind still going (`liveOf`), or a failed
 * last turn. `empty` stays the thread's own unless a run was ever recorded on it.
 */
const stateFromRuns = (input: {
  readonly waitingOn: string | undefined
  readonly last: { readonly state: string } | undefined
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
  if (input.waitingOn !== undefined && (last === undefined || !working.includes(last.state)))
    return { state: 'waiting', waitingOn: input.waitingOn, empty: false }
  if (input.quotaReset !== null) return { state: 'waiting', waitingOn: quotaWait, empty: false }
  if (last === undefined)
    return input.live !== null ? { state: input.live, waitingOn, empty: false } : { state: input.base.state, waitingOn, empty: input.empty && !input.anyRun }
  if (working.includes(last.state)) return { state: 'working', waitingOn, empty: false }
  if (waiting.includes(last.state)) return { state: 'waiting', waitingOn, empty: false }
  if (input.live !== null) return { state: input.live, waitingOn, empty: false }
  return { state: last.state === 'failed' ? 'failed' : input.base.state, waitingOn, empty: false }
}

/** One row's reading of the bulk runs: the last turn it has, whether it asks the person, and how it places. */
const placedOf = (base: RowFacts, runs: RunsRead) => {
  const waitingOn = runs.waits.get(base.thread)
  // The thread's last turn, an external CLI's included (owner 2026-12-20: a subagent whose Vibe turn failed read idle).
  const turn = runs.lastOf.get(base.thread)
  const newest = runs.latestOf.get(base.thread)
  const last =
    newest !== undefined && newest.kind !== turnRunKind && ThreadSections.isTurnKind(newest.kind) && (turn === undefined || newest.createdAt > turn.createdAt)
      ? newest
      : turn
  const asksPerson = waitingOn !== undefined && (last === undefined || !working.includes(last.state))
  const turnGoes = last !== undefined && (working.includes(last.state) || waiting.includes(last.state))
  const going = runs.goingOf.get(base.thread) ?? []
  const live = asksPerson || turnGoes ? null : liveOf(going)
  const anyRun = base.empty && runs.used.has(base.thread)
  const quotaReset = asksPerson ? null : quotaResetOf(last)
  const placed = stateFromRuns({ waitingOn, last, quotaReset, live, empty: base.empty, anyRun, base })
  // A background wait only decides the row when no turn works or waits on the person and no other run works.
  const backgroundJobs = asksPerson || turnGoes || live === 'working' ? 0 : backgroundJobsOf(going)
  return { last, asksPerson, turnGoes, live, placed, quotaReset, backgroundJobs }
}

/** A row's facts from the bulk runs: `activity` is read only for a thread that works right now. */
const factsWithRuns = (input: { readonly base: ReadonlyArray<ThreadFacts>; readonly runs: RunsRead }) =>
  Effect.forEach(
    input.base,
    base => {
      const { last, asksPerson, turnGoes, live, placed, quotaReset, backgroundJobs } = placedOf(base, input.runs)
      // The model of the thread's newest run of any kind: an external CLI's turn (`agent.external.*`) names one too.
      const model = input.runs.latestOf.get(base.thread)?.agent?.model ?? last?.agent?.model ?? base.model
      // No run says anything: the row keeps what it was given, a mirrored subagent's state and activity included.
      if (last === undefined && live === null && !asksPerson) return Effect.succeed({ ...base, empty: placed.empty, model, backgroundJobs })
      const withActivity = (activity: string): ThreadFacts =>
        last === undefined
          ? { ...base, ...placed, activity, model, backgroundJobs }
          : asksPerson
            ? // A row waiting on the person still names the model that asked, as the sidebar's logo shows it.
              { ...base, ...placed, activity, model, backgroundJobs }
            : {
                ...base,
                ...placed,
                activity,
                host: last.host ?? '',
                startedAt: last.createdAt,
                endedAt: turnGoes ? null : last.updatedAt,
                model,
                backgroundJobs,
              }
      if (quotaReset !== null) return Effect.succeed({ ...withActivity('Quota spent'), resumesAt: quotaReset })
      if (placed.waitingOn !== '') return Effect.succeed(withActivity('Waiting for you'))
      if (placed.state === 'working') return Effect.map(activityOf(base.thread), withActivity)
      if (placed.state !== 'waiting') return Effect.succeed(withActivity(base.activity))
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
    : bulkRuns().pipe(
        Effect.map(runs =>
          facts.map(base => {
            const { placed } = placedOf(base, runs)
            return { ...base, state: placed.state, waitingOn: placed.waitingOn, empty: placed.empty }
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
    : bulkRuns().pipe(
        Effect.map(runs => threads.map(thread => runs.used.has(thread))),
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
          bulkRuns().pipe(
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

/** Of these threads, the ones in `scope`'s project and started by its creators, as `threads.list` keeps them. */
const inScope = Effect.fn('threads count in scope')(function* (threads: ReadonlyArray<string>, scope: CountScope) {
  if (scope.project === undefined && scope.startedBy === undefined) return threads
  const kernel = yield* Kernel
  const inside = yield* Effect.forEach(
    threads,
    thread =>
      kernel.invoke(threadsGet, { thread }).pipe(
        Effect.map(found => (scope.project === undefined || found.project === scope.project) && StartedBy.keeps(found.createdBy, scope.startedBy)),
        Effect.orElseSucceed(() => false),
      ),
    { concurrency: 8 },
  )

  return threads.filter((_, index) => inside[index] === true)
})

/**
 * Of these threads, how many the caller has unread among the unarchived ones (the ones `unread` counts): a thread still
 * working with news the caller has not read is unread, not answered yet.
 */
const unreadAmong = (threads: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const chunks = Array.from({ length: Math.ceil(threads.length / 100) }, (_, index) => threads.slice(index * 100, index * 100 + 100))
    const pages = yield* Effect.forEach(chunks, chunk => kernel.invoke(threadsFacts, { threads: chunk }))
    const unread = pages.flatMap(page => page.facts.flatMap(fact => (fact.unread ? [fact.thread] : [])))
    const listed = yield* Effect.forEach(
      unread,
      thread =>
        kernel.invoke(threadsGet, { thread }).pipe(
          Effect.map(found => found.archivedAt === null),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 8 },
    )

    return listed.filter(Boolean).length
  }).pipe(Effect.orElseSucceed(() => 0))

/**
 * The thread list's Working threads (`threads.counts`): threads with a run the list draws working or waiting
 * (`ThreadSections.runRowState`: a turn, ours or an external CLI's, queued, running, waiting or parked, or any run parked
 * on work that still goes on), or waiting on the person.
 */
const workingThreads = (scope: CountScope) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const active = yield* kernel.invoke(runsList, { states: goingOn, limit: 500 })
    const moving = active.filter(run => ThreadSections.runRowState(run) !== null)
    return yield* inScope([...new Set(moving.flatMap(run => (run.threadId === null ? [] : [run.threadId])))], scope)
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

/**
 * Threads blocked on the caller (`threads.counts` attention, the rail's red badge): a turn waiting for an approval, or a
 * question asked of the caller and not answered, counted in the thread it is relayed to (where the person answers it).
 */
const attentionCount = (scope: CountScope) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const approvals = yield* kernel.invoke(runsList, { kind: turnRunKind, states: ['waitingApproval'], limit: 500 }).pipe(Effect.orElseSucceed(() => []))
    const questions = yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(Effect.orElseSucceed(() => []))

    const threads = new Set([
      ...approvals.flatMap(run => (run.threadId === null ? [] : [run.threadId])),
      ...questions.flatMap(question => [question.relayThreadId ?? question.threadId ?? ''].filter(thread => thread !== '')),
    ])

    return (yield* inScope([...threads], scope)).length
  }).pipe(Effect.orElseSucceed(() => 0))

const threadCountsContribution = whenLoaded(
  contribute(threadsCounts).finalize({
    name: 'agent-loop-working',
    map: (output, input) =>
      Effect.gen(function* () {
        const [working, attention] = yield* Effect.all([workingThreads(input), attentionCount(input)], { concurrency: 2 })
        // A thread still working is not answered yet, even when the caller has not read its last messages.
        const answered = working.length === 0 ? output.answered : Math.max(0, output.answered - (yield* unreadAmong(working)))

        return { ...output, answered, working: working.length, attention }
      }),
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
  countsChangesContribution,
  threadListEmptyContribution,
  placementFactsContribution,
]
