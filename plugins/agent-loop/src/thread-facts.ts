import { contribute, Kernel, whenLoaded } from '@maocode/kernel'
import { runsGet, runsList } from '@maocode/runs/contracts'
import { messagesList, threadsGet } from '@maocode/threads/contracts'
import { type ThreadFacts, threadsCounts, threadsFacts } from '@maocode/threads/facts'
import { Effect, Option, Schema } from 'effect'
import { turnRunKind } from './contracts.ts'
import { questionsList } from './question-contracts.ts'

/** The thread list row's state and activity (`threads.facts`): what the thread's last turn is doing, in a few words. */

const working: ReadonlyArray<string> = ['queued', 'running']
const waiting: ReadonlyArray<string> = ['waitingApproval', 'waiting', 'paused']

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

/** The fleet worker a turn was bound to (`agent.run { execution }`), or `''` when it ran here. */
const BoundTurn = Schema.Struct({ execution: Schema.optionalKey(Schema.Struct({ workerId: Schema.String })) })
const workerOf = (input: typeof Schema.Json.Type) =>
  Option.match(Schema.decodeUnknownOption(BoundTurn)(input), { onNone: () => '', onSome: bound => bound.execution?.workerId ?? '' })

const factsOf = (base: ThreadFacts) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const [last] = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId: base.thread, limit: 1 })
    if (last === undefined) return base
    // The binding is the turn's input, which the summary leaves out: one read of the last turn per row.
    const detail = yield* kernel.invoke(runsGet, { runId: last.runId }).pipe(Effect.option)
    const facts = { ...base, host: Option.match(detail, { onNone: () => '', onSome: found => workerOf(found.input) }) }
    if (working.includes(last.state)) return { ...facts, state: 'working' as const, activity: yield* activityOf(facts.thread) }
    if (waiting.includes(last.state))
      return { ...facts, state: 'waiting' as const, activity: last.pendingApproval === null ? 'Waiting' : 'Waiting for approval' }
    if (last.state === 'failed') return { ...facts, state: 'failed' as const }
    return facts
  }).pipe(Effect.orElseSucceed(() => base))

const threadFactsContribution = whenLoaded(
  contribute(threadsFacts).finalize({
    name: 'agent-loop-state',
    map: output => Effect.map(Effect.forEach(output.facts, factsOf, { concurrency: 8 }), facts => ({ facts })),
  }),
)

/** Of these threads, the ones in `project` (every one when no project is asked). */
const inProject = Effect.fn('threads count in project')(function* (threads: ReadonlyArray<string>, project: string | undefined) {
  if (project === undefined) return threads.length
  const kernel = yield* Kernel
  const inside = yield* Effect.forEach(
    threads,
    thread =>
      kernel.invoke(threadsGet, { thread }).pipe(
        Effect.map(found => found.project === project),
        Effect.orElseSucceed(() => false),
      ),
    { concurrency: 8 },
  )
  return inside.filter(Boolean).length
})

/** The thread list's Working count (`threads.counts`): threads with a turn queued, running, waiting or parked. */
const workingCount = (project: string | undefined) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const active = yield* kernel.invoke(runsList, { kind: turnRunKind, states: ['queued', 'running', 'waiting', 'parked'], limit: 500 })
    return yield* inProject([...new Set(active.flatMap(run => (run.threadId === null ? [] : [run.threadId])))], project)
  }).pipe(Effect.orElseSucceed(() => 0))

/**
 * Threads blocked on the caller (`threads.counts` attention, the rail's red badge): a turn waiting for an approval, or a
 * question asked of the caller and not answered, counted in the thread it is relayed to (where the person answers it).
 */
const attentionCount = (project: string | undefined) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const approvals = yield* kernel.invoke(runsList, { kind: turnRunKind, states: ['waitingApproval'], limit: 500 }).pipe(Effect.orElseSucceed(() => []))
    const questions = yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(Effect.orElseSucceed(() => []))
    const threads = new Set([
      ...approvals.flatMap(run => (run.threadId === null ? [] : [run.threadId])),
      ...questions.flatMap(question => [question.relayThreadId ?? question.threadId ?? ''].filter(thread => thread !== '')),
    ])
    return yield* inProject([...threads], project)
  }).pipe(Effect.orElseSucceed(() => 0))

const threadCountsContribution = whenLoaded(
  contribute(threadsCounts).finalize({
    name: 'agent-loop-working',
    map: (output, input) =>
      Effect.map(Effect.all([workingCount(input.project), attentionCount(input.project)], { concurrency: 2 }), ([working, attention]) => ({
        ...output,
        working,
        attention,
      })),
  }),
)

export const threadListContributions = [threadFactsContribution, threadCountsContribution]
