import { RunStates, runsCancel, runsGet } from '@notrecode/runs/contracts'
import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { callingAgent } from '@notrecode/runtime-contracts/calling-agent'
import { shellEndThreadJobs, shellThreadJobs } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'
import { AgentLoopFailure, turnRunKind } from './contracts.ts'
import { postOnce } from './post-once.ts'

/** A background command, or another background task, as a sentence names it. */
interface Named {
  readonly name: string
  readonly command: boolean
}

/** `2 background commands`, for a reader who is not told their names. */
const counted = (tasks: ReadonlyArray<Named>) =>
  `${String(tasks.length)} background ${tasks.every(task => task.command) ? 'command' : 'task'}${tasks.length === 1 ? '' : 's'}`

/** `2 background commands: pnpm dev, tail -f`: the one way Force stop names what it ends, before and after the press. */
const listed = (tasks: ReadonlyArray<Named>) => `${counted(tasks)}: ${tasks.map(task => task.name).join(', ')}`

/** The line that tells the thread what a Force stop ended; a reader who may not approve its tool calls gets the number alone. */
const endedPart = (ended: ReadonlyArray<Named>, leaves: ReadonlyArray<Named> = []) => ({
  _tag: 'Text' as const,
  text: [`Force stop ended ${listed(ended)}.`, ...leftRunning(leaves)].join(' '),
  redacted: `Force stop ended ${counted(ended)}.`,
})

const leftRunning = (tasks: ReadonlyArray<Named>) => (tasks.length === 0 ? [] : [`Leaves ${listed(tasks)} (started by no thread).`])

/** What the page says beside Force stop, before the press; `''` when it ends nothing but the turn. */
const beforePress = (input: { readonly known: boolean; readonly ends: ReadonlyArray<Named>; readonly leaves: ReadonlyArray<Named> }) =>
  [
    ...(input.known ? [] : ['Also ends the background commands this turn started; their names are not known here.']),
    ...(input.ends.length === 0 ? [] : [`Also ends ${listed(input.ends)}.`]),
    ...leftRunning(input.leaves),
  ].join(' ')

const commandsOf = (jobs: ReadonlyArray<{ readonly name: string }>): ReadonlyArray<Named> => jobs.map(job => ({ name: job.name, command: true }))

/**
 * The loop acts, not the person or the agent: its message tells the next turn that the commands ended without reading as
 * that agent's own words, and wakes no one.
 */
const asLoop = (threadId: string, key: string): Invocation => ({
  participant: { id: 'agent-loop', kind: 'service' },
  scope: { thread: threadId },
  correlationId: key,
})

/** The thread's background commands of this loop. Without the shell tools there are none. */
const threadJobs = Effect.fn('background commands list')(function* (threadId: string) {
  const kernel = yield* Kernel

  return yield* kernel.invoke(shellThreadJobs, { threadId }).pipe(
    withInvocation(asLoop(threadId, `background-commands:${threadId}`)),
    Effect.catchTag('ResolutionError', error =>
      error.kind === 'UnknownOperation' ? Effect.succeed({ own: [], unattributed: [], ended: [] }) : Effect.fail(error),
    ),
  )
})

/** What a Force stop of a turn of this loop ends and leaves on its thread. */
const ofThread = Effect.fn('background commands read')(function* (threadId: string) {
  const jobs = yield* threadJobs(threadId)

  return { ends: commandsOf(jobs.own), leaves: commandsOf(jobs.unattributed) }
})

/** What an agent reads that asks for the Stop of a command another agent or a person started. */
const notYours = new AgentLoopFailure({
  message: 'This background command was not stopped: you did not start it, and an agent stops only its own.',
  hint: 'If it must end, ask a person to press Stop beside it in the thread.',
})

const unknownTo = (agent: string | undefined) =>
  agent === undefined
    ? new AgentLoopFailure({
        message:
          'This background command could not be stopped: no running session of this thread knows it, so it has probably ended with the session that started it.',
        hint: 'Ask the agent whether it still runs.',
      })
    : new AgentLoopFailure({
        message: 'This background command could not be stopped: it is not known as one you started in this thread. It may have ended with its session.',
        hint: 'List the commands with delegation.threadBackgroundJobs and give the id of one you started.',
      })

/**
 * Stops one background command of a thread and says so there once, so its agent's next turn knows; starts no turn. A person
 * stops any of them, an agent only one it started itself.
 */
const stopOne = Effect.fn('background command stop')(function* (input: { readonly threadId: string; readonly id: string }) {
  const kernel = yield* Kernel
  const agent = yield* callingAgent
  if (agent !== undefined) {
    const { own, ended } = yield* threadJobs(input.threadId)
    const asked = [...own, ...ended].find(each => each.jobId === input.id)
    if (asked === undefined) return yield* unknownTo(agent)
    if (asked.startedBy !== agent) return yield* notYours
  }
  const { ended } = yield* kernel.invoke(shellEndThreadJobs, { threadId: input.threadId, jobId: input.id }).pipe(
    withInvocation(asLoop(input.threadId, `background-command-stop:${input.id}`)),
    Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.succeed({ ended: [] }) : Effect.fail(error))),
  )
  const job = ended[0]
  if (job === undefined) {
    const before = yield* threadJobs(input.threadId)
    if (before.ended.some(each => each.jobId === input.id)) return { stopped: false, text: 'This background command had already ended.' }
    return yield* unknownTo(agent)
  }
  const stopped = `${agent === undefined ? 'The person' : 'The agent'} stopped a background command`
  const key = `background-command-stopped:${job.jobId}@${String(job.startedAt)}`
  yield* postOnce({
    threadId: input.threadId,
    parts: [{ _tag: 'Text', text: `${stopped}: ${job.name}.`, redacted: `${stopped}.` }],
    key,
    as: asLoop(input.threadId, key),
  }).pipe(Effect.catchCause(cause => Effect.logWarning('a stopped background command could not be named on its thread', { threadId: input.threadId, cause })))

  return { stopped: true, text: `Stopped ${job.name}.` }
}, Effect.uninterruptible)

/** Ends the background commands of a force-stopped turn's thread, then names them there once. */
const endWith = Effect.fn('force stop background commands')(function* (input: { readonly threadId: string; readonly runId: string }) {
  const kernel = yield* Kernel
  const key = `force-stop-ended:${input.runId}`
  const as = asLoop(input.threadId, key)
  const { ended } = yield* kernel.invoke(shellEndThreadJobs, { threadId: input.threadId }).pipe(
    withInvocation(as),
    Effect.catchTag('ResolutionError', error => (error.kind === 'UnknownOperation' ? Effect.succeed({ ended: [] }) : Effect.fail(error))),
  )
  if (ended.length === 0) return
  const { leaves } = yield* ofThread(input.threadId)
  yield* postOnce({ threadId: input.threadId, parts: [endedPart(commandsOf(ended), leaves)], key, as })
})

/**
 * Force stop ends everything its thread started, as it does for an external CLI: the turn first, then the commands the
 * agent left in the background. Stop never does. A turn that ended by itself before the press keeps its commands.
 */
const onForceStop: Contribution = contribute(runsCancel).around({
  name: 'agent-loop-background-commands',
  band: 'policy',
  wrap: next => input =>
    Effect.gen(function* () {
      if (input.force !== true) return yield* next(input)
      const kernel = yield* Kernel
      const before = yield* kernel.invoke(runsGet, { runId: input.runId })
      const output = yield* next(input)
      const { kind, state, threadId, runId } = output.run
      if (kind !== turnRunKind || threadId === null || state !== 'cancelled' || RunStates.isTerminal(before.state)) return output
      yield* endWith({ threadId, runId }).pipe(
        Effect.uninterruptible,
        Effect.catchCause(cause =>
          Effect.logWarning('the background commands of a force-stopped turn were not all ended or named', { threadId, runId, cause }),
        ),
      )

      return output
    }),
})

export const BackgroundCommands = { endedPart, beforePress, ofThread, onForceStop, stopOne, notYours }
