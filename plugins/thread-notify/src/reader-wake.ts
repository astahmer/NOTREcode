import { agentRun } from '@notrecode/agent-loop/contracts'
import { withInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type RunDetail, runsGet, runsList, RunStates } from '@notrecode/runs/contracts'
import { messagesList } from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { ThreadSections } from '@notrecode/threads/thread-sections'
import { Cause, Clock, Duration, Effect, Fiber, Schema, Semaphore, type Scope } from 'effect'
import type { Notice, WatchStore } from './store.ts'

/** How long a reader with something else to wake it is left before the check looks again. */
const recheckMillis = 30 * 60_000
/** A waiting notice never waits longer than this: the reader gets its turn then, whatever else arms it. */
const noticeWaitMillis = 30 * 60_000
/** A clock wake farther away than this does not arm the reader. */
const clockHorizonMillis = 30 * 60_000
/** An ended subagent that never reported keeps its reader armed no longer than this after its end. */
const endedChildGraceMillis = 30 * 60_000
/** A one-shot timer this long past its due time is dead, as the triggers plugin's `lateAfter` holds. */
const deadWakeGraceMillis = 10 * 60_000

/** One subagent as the armed decision reads it. */
interface SubagentSignal {
  /** Its own turn is running or queued. */
  readonly running: boolean
  /** Delegation already reported it to its coordinator. */
  readonly reported: boolean
  /** When its delegated run ended, epoch ms; null when unreadable or it has not ended. */
  readonly endedAt: number | null
  /** Delegation or runs marked it stalled: it will not report on its own. */
  readonly stalled: boolean
}

/** One clock wake of the reader, with the label its fact gave when it can never come. */
interface ClockWakeSignal {
  readonly at: number | null
  readonly dead?: string
}

/** What the armed decision reads: only what was read, nothing else. */
interface ReaderSignals {
  /** A turn of the reader's own is not terminal (running, queued, parked). */
  readonly ownTurnActive: boolean
  /** The reader's subagents. */
  readonly subagents: ReadonlyArray<SubagentSignal>
  /** The reader's last turn waits on background commands (`backgroundJobs`, never `jobs`). */
  readonly backgroundJobs: boolean
  /** The reader's own clock wakes. */
  readonly clockWakes: ReadonlyArray<ClockWakeSignal>
  /** When the oldest of the reader's waiting notices was posted, epoch ms; null when none is known. */
  readonly oldestWaitingAt: number | null
  readonly now: number
}

/** What the check does when a reader has waiting notices. */
type ReaderDecision = { readonly _tag: 'Wake' } | { readonly _tag: 'Wait'; readonly at: number }

/**
 * The armed decision, pure over what was read: wake the reader at once when nothing will start it, or when its oldest
 * waiting notice is 30 minutes old; else wait until the next clock wake (within 30 minutes), the notice's 30-minute mark
 * or at latest 30 minutes. A running turn of the reader's own holds it back until that turn settles. A dead clock wake is
 * skipped alone.
 */
const readerCheckOf = (signals: ReaderSignals): ReaderDecision => {
  const subagentArmed = signals.subagents.some(
    child => !child.stalled && (child.running || (!child.reported && child.endedAt !== null && signals.now - child.endedAt <= endedChildGraceMillis)),
  )
  const liveClocks = signals.clockWakes.flatMap(wake => (wake.dead === undefined && wake.at !== null ? [wake.at] : []))
  const dueClocks = liveClocks.filter(at => at <= signals.now + clockHorizonMillis)
  const noticeDue = signals.oldestWaitingAt !== null && signals.now - signals.oldestWaitingAt >= noticeWaitMillis
  if (!signals.ownTurnActive && (noticeDue || (!subagentArmed && !signals.backgroundJobs && dueClocks.length === 0))) return { _tag: 'Wake' }
  const future = liveClocks.filter(at => at > signals.now)
  const clockAt = future.length === 0 ? signals.now + recheckMillis : Math.min(...future)
  const noticeAt = signals.ownTurnActive || signals.oldestWaitingAt === null ? Infinity : signals.oldestWaitingAt + noticeWaitMillis
  return { _tag: 'Wait', at: Math.min(signals.now + recheckMillis, clockAt, noticeAt) }
}

/** The notice is posted and the turn woken as this installation's notifier, never as the person driving the process. */
const notifierInvocation = (subscriber: string, runId: string): Invocation => ({
  participant: { id: 'thread-notify', kind: 'automation' },
  scope: { thread: subscriber },
  correlationId: runId,
})

/** The reader is woken for whoever recorded the watch, so its turn may do what they may; for nobody when none is recorded. */
const wakerInvocation = (notice: Notice): Invocation => {
  const notifier = notifierInvocation(notice.subscriber, notice.key)
  return notice.actsFor === undefined ? notifier : { ...notifier, participant: { ...notifier.participant, onBehalfOf: notice.actsFor } }
}

/** One turn of the reader, through the same `agent.run` path the plugin always used; its catches keep the posted notice readable. */
const wakeReader = (kernel: KernelShape, notice: Notice) =>
  kernel.invoke(agentRun, { threadId: notice.subscriber }).pipe(
    withInvocation(wakerInvocation(notice)),
    Effect.catchTag('ThreadArchived', error => Effect.logDebug(`the notice was posted but the creator thread was archived: ${failureMessage(error)}`)),
    Effect.catchTag('ThreadNotFound', error => Effect.logDebug(`the notice was posted but the creator thread is gone: ${failureMessage(error)}`)),
    Effect.catchTag('NothingToRun', error => Effect.logDebug(`the notice was posted but the creator thread has nothing to run: ${failureMessage(error)}`)),
    Effect.catchTag('AgentNotFound', error => Effect.logWarning(`the notice was posted but no agent turn started: ${failureMessage(error)}; ${error.hint}`)),
    Effect.catchTag('AgentModelMissing', error =>
      Effect.logWarning(`the notice was posted but no agent turn started: ${failureMessage(error)}; ${error.hint}`),
    ),
    // They may have lost the right since: the notice stays in the thread, and trying again would change nothing.
    Effect.catchTag('OperationDenied', error => Effect.logInfo(`the notice was posted but no agent turn started: ${failureMessage(error)}`)),
    // A notice wakes only a thread that names what it runs on: one with no route keeps the notice unread for a person.
    Effect.catchTag('TurnRouteMissing', error =>
      Effect.logInfo(`the notice was posted but ${notice.subscriber} has no model or agent to wake on; ${error.hint}`),
    ),
  )

const failureMessage = (error: { readonly _tag: string; readonly message?: string }) =>
  `${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`

const activeRunStates = ['queued', 'running', 'waiting', 'parked'] as const

const TriggerRead = Schema.Struct({
  enabled: Schema.Boolean,
  once: Schema.Boolean,
  source: Schema.Struct({ type: Schema.String }),
  nextAt: Schema.NullOr(Schema.Number),
})
const decodeTriggers = Schema.decodeUnknownOption(Schema.Array(TriggerRead))

const ChildRead = Schema.Struct({
  runId: Schema.String,
  current: Schema.Literals(['working', 'waiting', 'finished', 'failed']),
  reported: Schema.Boolean,
  state: Schema.String,
})
const decodeChildren = Schema.decodeUnknownOption(Schema.Array(ChildRead))

const NativeOutputRead = Schema.Struct({
  seenThrough: Schema.Number,
  unread: Schema.optionalKey(Schema.Array(Schema.Number)),
})
const StepStampRead = Schema.Struct({
  promptThrough: Schema.Number,
  unread: Schema.optionalKey(Schema.Array(Schema.Number)),
})
const ExternalInputRead = Schema.Struct({ through: Schema.Number })
const decodeNativeOutput = Schema.decodeUnknownOption(NativeOutputRead)
const decodeStepStamp = Schema.decodeUnknownOption(StepStampRead)
const decodeExternalInput = Schema.decodeUnknownOption(ExternalInputRead)

interface ReadArmed {
  readonly ownTurnActive: boolean
  readonly subagents: ReadonlyArray<SubagentSignal>
  readonly backgroundJobs: boolean
  readonly clockWakes: ReadonlyArray<ClockWakeSignal>
}

/** Reads what arms a reader through operations and facts; anything unreadable counts as not armed and is named once. */
const readArmed = Effect.fn('thread-notify read armed')(function* (kernel: KernelShape, reader: string, now: number) {
  const issues = new Set<string>()

  const runs = yield* Effect.result(kernel.invoke(runsList, { threadId: reader, states: activeRunStates, limit: 50 }))
  const ownTurnActive = runs._tag === 'Success' ? runs.success.some(run => ThreadSections.isTurnKind(run.kind)) : false
  if (runs._tag === 'Failure') issues.add('runs')

  const factsRead = yield* Effect.result(kernel.invoke(threadsFacts, { threads: [reader] }))
  const fact = factsRead._tag === 'Success' ? factsRead.success.facts.find(each => each.thread === reader) : undefined
  if (factsRead._tag === 'Failure') issues.add('threads')
  const backgroundJobs = (fact?.backgroundJobs ?? 0) > 0
  const deadFact = fact?.wake?.dead

  const triggersRead = yield* Effect.result(kernel.invokeEncoded('triggers.list', { threadId: reader, enabled: true }))
  let clockWakes: ReadonlyArray<ClockWakeSignal> = []
  if (triggersRead._tag === 'Failure') {
    issues.add('triggers')
  } else {
    const triggers = decodeTriggers(triggersRead.success)
    if (triggers._tag === 'None') {
      issues.add('triggers')
    } else {
      clockWakes = triggers.value.flatMap(trigger => {
        if (!trigger.enabled || (trigger.source.type !== 'timer' && trigger.source.type !== 'cron')) return []
        const pastDead = trigger.once && trigger.source.type === 'timer' && trigger.nextAt !== null && now - trigger.nextAt > deadWakeGraceMillis
        const factDead = deadFact !== undefined && trigger.once && trigger.nextAt !== null && fact?.wake?.at === trigger.nextAt
        const dead = pastDead || factDead ? (deadFact ?? 'its time has passed without waking it') : undefined
        return [dead === undefined ? { at: trigger.nextAt } : { at: trigger.nextAt, dead }]
      })
    }
  }

  const childrenRead = yield* Effect.result(kernel.invokeEncoded('agent.children', { threadId: reader, limit: 500 }))
  let subagents: ReadonlyArray<SubagentSignal> = []
  if (childrenRead._tag === 'Failure') {
    issues.add('delegation')
  } else {
    const children = decodeChildren(childrenRead.success)
    if (children._tag === 'None') {
      issues.add('delegation')
    } else {
      const needEnd = children.value.filter(child => !(child.current === 'working' || child.state === 'queued' || child.state === 'running'))
      let childRuns: ReadonlyArray<{ readonly runId: string; readonly state: string; readonly updatedAt: number; readonly reason: string | null }> = []
      if (needEnd.length > 0) {
        const readRuns = yield* Effect.result(kernel.invoke(runsList, { runIds: needEnd.map(child => child.runId), limit: 1000 }))
        if (readRuns._tag === 'Success') childRuns = readRuns.success
        else issues.add('runs')
      }
      const runsById = new Map(childRuns.map(run => [run.runId, run]))
      subagents = children.value.map(child => {
        const running = child.current === 'working' || child.state === 'queued' || child.state === 'running'
        const run = runsById.get(child.runId)
        const terminal = RunStates.isTerminal(child.state)
        const endedAt = terminal && run !== undefined && RunStates.isTerminal(run.state) ? run.updatedAt : null
        return { running, reported: child.reported, endedAt, stalled: run?.reason?.startsWith('stalled:') === true }
      })
    }
  }

  if (issues.size > 0) {
    yield* Effect.logWarning(`thread-notify: the armed state of ${reader} could not be read from ${[...issues].join(', ')}; counting it as not armed`)
  }

  return { ownTurnActive, subagents, backgroundJobs, clockWakes } satisfies ReadArmed
})

interface TurnRead {
  readonly through: number
  readonly unread: ReadonlyArray<number>
}

/** The newest step stamp a run posted on the thread: what its prompt read, with the seqs it left unread. */
const stepStampOf = Effect.fn('thread-notify read step stamps')(function* (kernel: KernelShape, runId: string, threadId: string) {
  const page = yield* kernel
    .invoke(messagesList, { thread: threadId, runIds: [runId], extension: 'agent.step', order: 'desc', limit: 20 })
    .pipe(Effect.catchCause(() => Effect.succeed(null)))
  if (page === null) return undefined
  let best: { readonly promptThrough: number; readonly unread?: ReadonlyArray<number> } | undefined
  for (const message of page.messages)
    for (const part of message.parts) {
      if (part._tag !== 'Extension' || part.kind !== 'agent.step') continue
      const stamp = decodeStepStamp(part.data)
      if (stamp._tag !== 'Some') continue
      if (best === undefined || stamp.value.promptThrough > best.promptThrough) best = stamp.value
    }

  return best
})

/** What a finished turn read: native from its output (`seenThrough` minus `unread`), external from its step stamps else input. */
const turnReadOf = Effect.fn('thread-notify read turn prompt')(function* (kernel: KernelShape, run: RunDetail, threadId: string) {
  if (run.kind === 'agent.turn') {
    const output = run.output === null ? undefined : decodeNativeOutput(run.output)
    if (output?._tag === 'Some') return { through: output.value.seenThrough, unread: output.value.unread ?? [] } satisfies TurnRead
    const stamp = yield* stepStampOf(kernel, run.runId, threadId)
    return stamp === undefined ? null : ({ through: stamp.promptThrough, unread: stamp.unread ?? [] } satisfies TurnRead)
  }
  const stamp = yield* stepStampOf(kernel, run.runId, threadId)
  if (stamp !== undefined) return { through: stamp.promptThrough, unread: stamp.unread ?? [] } satisfies TurnRead
  const input = decodeExternalInput(run.input)

  return input._tag === 'Some' ? ({ through: input.value.through, unread: [] } satisfies TurnRead) : null
})

/** The check for one reader: clear what a finished turn read, wake when nothing else will, else schedule the next check. */
const makeReaderWake = (input: { readonly store: WatchStore; readonly scope: Scope.Scope }) => {
  const locks = new Map<string, Semaphore.Semaphore>()
  const scheduled = new Map<string, { readonly fiber: Fiber.Fiber<void>; readonly token: number }>()
  let nextToken = 0

  const lockOf = (reader: string) => {
    const known = locks.get(reader)
    if (known !== undefined) return known
    const made = Semaphore.makeUnsafe(1)
    locks.set(reader, made)
    return made
  }

  const logFailure = (reader: string, cause: Cause.Cause<unknown>) =>
    Effect.logWarning(`thread-notify: the reader wake check for ${reader} failed: ${Cause.pretty(cause)}`)

  const ignoreOrLog = (reader: string, cause: Cause.Cause<unknown>) => (Cause.hasInterruptsOnly(cause) ? Effect.void : logFailure(reader, cause))

  const cancelScheduled = (reader: string) =>
    Effect.gen(function* () {
      const current = scheduled.get(reader)
      if (current === undefined) return
      scheduled.delete(reader)
      yield* Fiber.interrupt(current.fiber)
    })

  const checkFor = (kernel: KernelShape, reader: string): Effect.Effect<void> =>
    lockOf(reader)
      .withPermit(
        Effect.gen(function* () {
          const waiting = yield* input.store.waitingNotices(reader)
          if (waiting.length === 0) {
            yield* cancelScheduled(reader)
            return
          }
          const now = yield* Clock.currentTimeMillis
          const read = yield* readArmed(kernel, reader, now)
          const oldestWaitingAt = waiting.reduce<number | null>(
            (oldest, row) => (row.postedAt === null ? oldest : oldest === null ? row.postedAt : Math.min(oldest, row.postedAt)),
            null,
          )
          const decision = readerCheckOf({ ...read, oldestWaitingAt, now })
          if (decision._tag === 'Wait') {
            yield* cancelScheduled(reader)
            const token = ++nextToken
            const fiber = yield* Effect.forkIn(
              Effect.sleep(Duration.millis(Math.max(0, decision.at - now))).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    if (scheduled.get(reader)?.token === token) scheduled.delete(reader)
                  }),
                ),
                Effect.andThen(checkFor(kernel, reader)),
              ),
              input.scope,
            )
            scheduled.set(reader, { fiber, token })
            return
          }
          yield* cancelScheduled(reader)
          const newest = waiting[0]?.notice
          if (newest === undefined) return
          yield* wakeReader(kernel, newest)
          yield* input.store.clearWaiting({ subscriber: reader, keys: waiting.map(row => row.notice.key) })
        }),
      )
      .pipe(Effect.catchCause(cause => ignoreOrLog(reader, cause)))

  const settled = (kernel: KernelShape, runId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const run = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.catchTag('RunNotFound', () => Effect.succeed(null)))
      if (run === null || run.threadId === null || !RunStates.isTerminal(run.state) || !ThreadSections.isTurnKind(run.kind)) return
      const reader = run.threadId
      const waiting = yield* input.store.waitingNotices(reader)
      if (waiting.length === 0) {
        yield* cancelScheduled(reader)
        return
      }
      const read = yield* turnReadOf(kernel, run, reader)
      if (read !== null) yield* input.store.clearWaitingRead({ subscriber: reader, through: read.through, unread: read.unread })
      // Somebody stopped this reader: do not start it again for a waiting notice; its rows stay waiting.
      if (run.state === 'cancelled') return
      yield* checkFor(kernel, reader)
    }).pipe(Effect.catchCause(cause => ignoreOrLog(runId, cause)))

  return {
    /** A waiting notice was posted for `reader`: check now. */
    afterNotice: (kernel: KernelShape, reader: string) => checkFor(kernel, reader),
    /** A run settled: clear what the turn read, then check its reader unless it was stopped. */
    afterSettle: (kernel: KernelShape, runId: string) => settled(kernel, runId),
    /** After a restart: check every reader with waiting notices. */
    resume: (kernel: KernelShape): Effect.Effect<void> =>
      input.store.readersWaiting.pipe(
        Effect.flatMap(readers => Effect.forEach(readers, reader => checkFor(kernel, reader), { discard: true })),
        Effect.catchCause(cause => ignoreOrLog('startup', cause)),
      ),
  }
}

/** One namespace for the reader-wake module's callable exports: the check, the wake, and the check runner. */
export class ReaderWake {
  /** The pure armed decision: wake when nothing will start the reader, else wait until the next clock wake. */
  static readonly check = readerCheckOf
  /** The invocation a notice is posted and its turn woken as. */
  static readonly invocation = notifierInvocation
  /** Wake the reader once through `agent.run`. */
  static readonly wake = wakeReader
  /** Build the check runner over the plugin's store and scope. */
  static readonly make = makeReaderWake
}
