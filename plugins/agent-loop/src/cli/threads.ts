import { Caller, type CallerShape, defineCliCommand, failure, Output, readInput, render } from '@notrecode/cli-plugin'
import { runsList } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { agentInterrupt, agentSteer, turnRunKind } from '../contracts.ts'

const activeStates = ['queued', 'running', 'waitingApproval', 'paused'] as const

/**
 * The thread's turn that is still going (running, parked or paused), newest first: the native loop's (`agent.turn`) or a
 * runtime's (`agent.external.<id>`, a CLI's turn), as the queue reads them.
 */
const activeTurn = Effect.fn('active turn')(function* (caller: CallerShape, thread: string) {
  yield* caller.invoke(threadsGet, { thread })
  const runs = yield* caller.invoke(runsList, { threadId: thread, states: [...activeStates] })

  return runs.find(run => run.kind === turnRunKind || run.kind.startsWith(externalTurnPrefix))
})

/** Every external runtime's turn kind starts so (`agent.external.claude-code`, `agent.external.codex`). */
const externalTurnPrefix = 'agent.external.'

const noActiveTurn = (thread: string, verb: string) =>
  failure(
    `thread ${thread} has no running turn to ${verb}`,
    `\`notre chat ${thread} "<text>"\` starts a turn; \`notre threads send ${thread} "<text>"\` only posts; \`notre runs list --thread ${thread}\` shows its runs.`,
    'not_found',
  )

/** What a person reads after `threads steer`: where the message went, and when the turn reads it. */
export const steerAnswer = (
  steered: typeof agentSteer.output.Type,
  asked: { readonly state: string; readonly thread: string; readonly now: boolean },
): string => {
  const run = `run ${steered.runId} (${asked.state})`
  const listed = `\`notre ops run agent.queue.list '{"threadId":"${asked.thread}"}'\``
  const seq = `message seq ${steered.messageSeq ?? '?'}`
  if (steered.delivered === 'new-run') return `the turn had ended; ${seq} started run ${steered.runId}`
  if (steered.delivered === 'queued')
    return steered.queuedFor === 'this-turn'
      ? `queued for ${run}: the server that drives it gives it to the turn, or it is sent as the next turn if this one ends first; ${listed} shows it until then`
      : `queued for the next turn of this thread: ${run} cannot read it mid-turn; ${listed} shows it`
  if (steered.mode === 'now') return `steered ${run} now: the step in flight stops and the next one starts with ${seq}`

  return `steered ${run}: ${seq} is read at its next model call${asked.now ? ', not at once: another server drives the run' : ''}`
}

/**
 * Posts a message the thread's running turn reads at its next model call (`agent.steer`). Without a running turn it
 * refuses instead of starting one, because a one-shot process would leave a new turn stranded when it exits.
 */
const steer = Effect.fn('agent-loop steer')(function* (options: { readonly thread: string; readonly text: string; readonly now: boolean }) {
  const caller = yield* Caller
  const out = yield* Output
  const text = (yield* readInput(options.text)).trim()
  if (text.length === 0) return yield* failure('the message is empty', 'Pass the text as an argument, or - to read it from stdin.', 'invalid_value')
  const run = yield* activeTurn(caller, options.thread)
  if (run === undefined) return yield* noActiveTurn(options.thread, 'steer')
  const mode = options.now ? ('now' as const) : ('next-step' as const)
  const steered = yield* caller.invoke(agentSteer, { runId: run.runId, text, mode })
  yield* render(steered, out.line(steerAnswer(steered, { state: run.state, thread: options.thread, now: options.now })))
  if (steered.delivered === 'new-run')
    yield* out.status(`follow it with \`notre runs watch ${steered.runId}\`; \`notre runs resume ${steered.runId}\` continues it if this process ended first.`)
})

/** Stops the thread's running turn (`agent.interrupt`): a parked or paused one at once, a running one at its next step. */
const interrupt = Effect.fn('agent-loop interrupt')(function* (options: { readonly thread: string; readonly reason: string | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  const run = yield* activeTurn(caller, options.thread)
  if (run === undefined) return yield* noActiveTurn(options.thread, 'interrupt')
  const stopped = yield* caller.invoke(agentInterrupt, {
    runId: run.runId,
    reason: options.reason ?? 'interrupted from the CLI (notre threads interrupt)',
  })
  yield* render(stopped, out.line(`interrupted run ${stopped.runId}: ${stopped.state}`))
})

export const steerTurn = defineCliCommand({
  args: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id.' }),
    text: Schema.String.annotate({ description: 'The message text, or - to read it from stdin.' }),
  }),
  flags: Schema.Struct({
    now: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: 'Stop the model call (and a tool that can be stopped) in flight and start the next step with the message.',
      }),
    ),
  }),
  run: ({ args, flags }) => steer({ thread: args.thread, text: args.text, now: flags.now === true }),
})

export const interruptTurn = defineCliCommand({
  args: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id (default: $NOTRE_THREAD_ID).' }) }),
  flags: Schema.Struct({ reason: Schema.optionalKey(Schema.String.annotate({ description: 'Why, recorded on the stopped run.' })) }),
  env: { thread: 'NOTRE_THREAD_ID' },
  run: ({ args, flags }) => interrupt({ thread: args.thread, reason: flags.reason }),
})
