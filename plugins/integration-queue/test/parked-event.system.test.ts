import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { eventsRecent } from '@notrecode/mcp/contracts/events'
import { Effect, Fiber, Schema } from 'effect'
import { integrationsEnqueue } from '../src/contracts.ts'
import { parkedEventSource, parkedEventType } from '../src/notification.ts'
import { asThread, boot, collect, database, initRepo, platform, preparedThread, runSettled } from './harness.ts'

/**
 * G12 (plans/17-verification-debt.md): a parked landing reaches `events.watch`, the one feed the triggers `event` source
 * reads, so one trigger can wake the thread's agent to fix it and enqueue again. The event carries ids, the status and one
 * bounded line: the recovery body stays the thread message's and the `queue.parked` notification's.
 */

/** The fields the event promises an automation: no check output, no recovery body. */
const ParkedEventData = Schema.Struct({
  entryId: Schema.String,
  threadId: Schema.String,
  status: Schema.String,
  target: Schema.String,
  attempts: Schema.Int,
  check: Schema.NullOr(Schema.String),
  failedChecks: Schema.Array(Schema.String),
  checkRunId: Schema.NullOr(Schema.String),
  firstLine: Schema.String,
})

/** A thread whose `bad.txt` fails the project's one check, enqueued and settled once: a parked entry. */
const refusedEntry = (options: { readonly notify?: boolean | undefined }) =>
  Effect.gen(function* () {
    const { root } = yield* initRepo
    const installation = {
      filename: yield* database,
      events: true,
      declared: [{ id: 'no-bad', command: '/bin/sh', args: ['-c', 'echo bad.txt is here; test ! -f bad.txt'] }],
    } satisfies Parameters<typeof boot>[0]
    const kernel = yield* boot(options.notify === undefined ? installation : { ...installation, notify: options.notify })
    const thread = yield* preparedThread(kernel, { root, title: 'bad', file: 'bad.txt', content: 'bad\n', message: 'adds bad.txt' })
    const watched = yield* collect(kernel, 1)
    yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
    const outcome = yield* Fiber.join(watched)
    const entry = [...outcome.latest.values()][0]
    assert.strictEqual(entry?.status, 'refused', 'the failing check refused the landing')
    yield* runSettled(kernel, entry?.runId ?? '')

    return { kernel, thread, entry }
  })

describe('integration queue parked event (real jj)', () => {
  it.live(
    'a parked entry publishes integration.parked on events.watch with its ids, status and one bounded line',
    () =>
      Effect.gen(function* () {
        const { kernel, thread, entry } = yield* refusedEntry({})

        const events = yield* kernel.invoke(eventsRecent, { sources: [parkedEventSource] })
        assert.strictEqual(events.length, 1, `one parked entry is one event; saw ${events.length}`)
        const [event] = events
        assert.strictEqual(event?.source, parkedEventSource, 'the source an automation filters on')
        assert.strictEqual(event?.type, parkedEventType, 'the type an automation filters on')
        assert.strictEqual(event?.subject, thread.id, 'the event is about the thread whose landing parked')
        const data = yield* Schema.decodeUnknownEffect(ParkedEventData)(event?.data)
        assert.strictEqual(data.entryId, entry?.id)
        assert.strictEqual(data.threadId, thread.id)
        assert.strictEqual(data.status, 'refused')
        assert.strictEqual(data.check, 'no-bad')
        assert.include(data.firstLine, 'no-bad', 'the one line an automation reads says what failed')
        assert.isAtMost(data.firstLine.length, 500)
        assert.notInclude(JSON.stringify(data), 'notre integrations enqueue', 'the recovery body stays in the thread message')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'notify: false still publishes the event: the event feeds automations, the notification tells the person',
    () =>
      Effect.gen(function* () {
        const { kernel, thread } = yield* refusedEntry({ notify: false })

        const events = yield* kernel.invoke(eventsRecent, { sources: [parkedEventSource] })
        assert.strictEqual(events.length, 1, `the event ignores the notify setting; saw ${events.length}`)
        assert.strictEqual(events[0]?.subject, thread.id)
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'a landed entry publishes nothing: only a park needs an agent woken to fix it',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* boot({ filename: yield* database, events: true })
        const thread = yield* preparedThread(kernel, { root, title: 'ok', file: 'ok.txt', content: 'ok\n', message: 'adds ok.txt' })
        const watched = yield* collect(kernel, 1)
        yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
        const outcome = yield* Fiber.join(watched)
        const entry = [...outcome.latest.values()][0]
        assert.strictEqual(entry?.status, 'landed')
        yield* runSettled(kernel, entry?.runId ?? '')

        const events = yield* kernel.invoke(eventsRecent, { sources: [parkedEventSource] })
        assert.deepStrictEqual(events, [], 'a landing publishes no event')
      }).pipe(Effect.provide(platform)),
    60_000,
  )
})
