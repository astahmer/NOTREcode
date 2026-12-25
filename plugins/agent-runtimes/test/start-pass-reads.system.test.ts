import { assert, describe } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList, runsRecover } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { messagesSend } from '@notrecode/threads/contracts'
import { Clock, Effect, Logger, Queue, Schedule } from 'effect'
import { live, messagesOf, scratch, session, spawns, textOf, threadWith } from './harness.ts'

const claudeTurnKind = 'agent.external.claude-code'

/** The current clock two minutes ahead: the threads of the test were last touched a while ago, as at a real start. */
const later = Effect.map(Clock.Clock, (base): Clock.Clock => {
  const millis = 120_000
  return {
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + millis,
    currentTimeMillis: Effect.sync(() => base.currentTimeMillisUnsafe() + millis),
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => base.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: duration => base.sleep(duration),
  }
})

/** One pass, waited for until it went through its threads (it runs beside `runs.recover`): how many of them it read, as it logs. */
const passes = Effect.gen(function* () {
  const ended = yield* Queue.unbounded<number>()
  const logger = Logger.make<unknown, void>(options => {
    const line = JSON.stringify(options.message)
    if (!line.includes(`"kind":"${claudeTurnKind}"`) || !line.includes('resumed the input turns left unread')) return
    Queue.offerUnsafe(ended, Number(/"read":(\d+)/u.exec(line)?.[1] ?? Number.NaN))
  })
  const clock = yield* later

  return {
    layer: Logger.layer([logger], { mergeWithExisting: false }),
    pass: Effect.flatMap(Effect.service(Kernel), kernel => Effect.andThen(kernel.invoke(runsRecover, {}), Queue.take(ended))).pipe(
      Effect.provideService(Clock.Clock, clock),
      Effect.timeout('10 seconds'),
    ),
  }
})

describe('the passes of one server start', () => {
  live(
    'a second pass reads no thread the first found nothing in, and still finds what the replaced server stored between them',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const { layer, pass } = yield* passes
        yield* session(
          { ...dirs, mode: 'claude' },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const idle = yield* threadWith('first task')
            const written = yield* threadWith('second task')
            for (const threadId of [idle, written]) yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(yield* pass, 2, 'the first pass looks at each thread')
            assert.strictEqual(yield* pass, 0, 'the second pass reads no thread again')

            // The server this one replaces, over the same database: this process sees no event of the message.
            yield* session(
              { ...dirs, mode: 'claude' },
              Effect.flatMap(Effect.service(Kernel), old =>
                Effect.asVoid(old.invoke(messagesSend, { thread: written, parts: [{ _tag: 'Text', text: 'sent during the hand-over' }] })),
              ),
            )
            assert.strictEqual(yield* pass, 1, 'the thread nobody wrote in is still left out')
            yield* kernel.invoke(runsList, { threadId: written, kind: claudeTurnKind, limit: 10 }).pipe(
              Effect.repeat({
                schedule: Schedule.spaced('50 millis'),
                until: runs => runs.length === 2 && runs.every(run => RunStates.isTerminal(run.state)),
              }),
              Effect.timeout('10 seconds'),
            )
            assert.include(textOf(yield* messagesOf(written)), 'prompt:sent during the hand-over')
          }),
        ).pipe(Effect.provide(layer))
      }),
    spawns(3),
  )
})
