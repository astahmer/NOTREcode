import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { RunStates, runsStop, runsGet, runsWatch, runsStart } from '../src/index.ts'
import { platform, restart, scratch } from './fixtures.ts'

/** `deploy` parks the fixture run on an approval, so a stop lands on a parked run at once. */
const parked = (file: string, runId: string) => ({ kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId })

/** The run's terminal lifecycle event, as `runs.watch` journals it. */
const finalEvent = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.runHead,
  )

describe('who stopped a run', () => {
  it.effect('a cancel names who stopped the run (a person, an agent, the timer) on the run and its final lifecycle event', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        plugins: [],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, parked(file, 'by-person'))
            yield* session.kernel.invoke(runsStop, { runId: 'by-person', reason: 'wrong branch' }).pipe(withInvocation(human('alice')))
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'by-person' })).stoppedBy, { id: 'alice', as: 'person' })
            const event = yield* finalEvent(session.kernel, 'by-person')
            assert.deepStrictEqual(event._tag === 'Some' && event.value.event._tag === 'Lifecycle' ? event.value.event.stoppedBy : undefined, {
              id: 'alice',
              as: 'person',
            })

            yield* session.kernel.invoke(runsStart, parked(file, 'by-agent'))
            yield* session.kernel.invoke(runsStop, { runId: 'by-agent' }).pipe(withInvocation(agent('reviewer')))
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'by-agent' })).stoppedBy, { id: 'reviewer', as: 'agent' })

            yield* session.kernel.invoke(runsStart, { ...parked(file, 'by-timer'), timeoutMillis: 60_000 })
            yield* TestClock.adjust('1 minute')
            yield* finalEvent(session.kernel, 'by-timer')
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'by-timer' })).stoppedBy, { id: 'runs:timer', as: 'timeout' })

            yield* session.kernel.invoke(runsStart, parked(file, 'still-running'))
            assert.isUndefined((yield* session.kernel.invoke(runsGet, { runId: 'still-running' })).stoppedBy)

            // The surface names itself: the page a reader looks at then says the terminal stopped it, not them.
            yield* session.kernel.invoke(runsStart, parked(file, 'by-cli'))
            yield* session.kernel.invoke(runsStop, { runId: 'by-cli' }).pipe(withInvocation(human('alice', { channel: 'cli' })))
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'by-cli' })).stoppedBy, { id: 'alice', as: 'person', via: 'cli' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
