import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { RunScope, runKind, runsCancel, runsList, runsStart } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Schema } from 'effect'
import { threadsSubscribe } from '../src/contracts.ts'
import { nextNotice, noticeFeed, noticesOf, scratch, session, settled, textOf } from './harness.ts'

/**
 * QA 2026-12-11 row 6: `threads subscribe <source> --events turn` posted nothing and woke nobody after a Claude Code turn
 * on the source ended. A CLI runtime's turn is its own run kind (`agent.external.<id>`) and answers under
 * `<runId>:<key>` correlation ids; the notice read only the native loop's `agent.turn`.
 */
const kind = 'agent.external.fixture'

/** What the fixture turn does when it runs: answers, ends without an answer, fails, or holds until it is cancelled. */
const Mode = Schema.Literals(['answer', 'silent', 'fail', 'hold'])

/**
 * A CLI turn as the external runtimes journal it: its own run kind, its answer posted as an agent under `<runId>:…`.
 * `held` opens when a `hold` turn is in flight, so the test cancels it only once it runs.
 */
const fixtureRuntime = (held: Deferred.Deferred<void>, release?: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-external-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind,
        description: 'A fixture CLI turn.',
        input: Schema.Struct({ threadId: Schema.String, mode: Mode }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: input =>
          Effect.gen(function* () {
            const scope = yield* RunScope
            const kernel = yield* Kernel
            if (input.mode === 'fail') return yield* Effect.die('the fixture turn broke')
            if (input.mode === 'hold') {
              yield* Deferred.succeed(held, undefined)
              if (release === undefined) return yield* Effect.never
              yield* Deferred.await(release)
              return {}
            }
            if (input.mode === 'answer')
              yield* kernel.invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text: 'SOURCE-ENDED' }] }).pipe(
                withInvocation({
                  participant: { id: 'agent:claude-code', kind: 'agent' },
                  scope: { thread: input.threadId },
                  correlationId: `${scope.runId}:text-0`,
                }),
                Effect.orDie,
              )

            return {}
          }),
      }),
      // A background command's own run: a wait, not a turn, on the same thread.
      ...runKind({
        kind: `${kind}.background`,
        description: 'A fixture background command.',
        input: Schema.Struct({ threadId: Schema.String, mode: Mode }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () => Effect.succeed({}),
      }),
    ]),
  })

const person = human('alice', { correlationId: 'external-turn-test' })

/** A lead that watches one source thread for its turn ends, with the notice feed open before any run starts. */
const watching = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
    const source = yield* kernel.invoke(threadsCreate, { title: 'Claude source' })
    yield* kernel.invoke(threadsSubscribe, { threadId: source.id, subscriberThreadId: lead.id, events: ['turn'] }).pipe(withInvocation(person))

    return { lead, source, feed: yield* noticeFeed(kernel, lead.id) }
  })

const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(
    Effect.tap(() => Effect.yieldNow),
    Effect.repeat({ until: done }),
  )

describe('thread-notify: a CLI runtime turn', () => {
  it.live(
    'a completed notice in a running external turn waits while armed, then wakes the reader once when it ends',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime(held, release)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { lead, source, feed } = yield* watching(kernel)
            yield* Effect.forkChild(kernel.invoke(runsStart, { kind, input: { threadId: lead.id, mode: 'hold' }, threadId: lead.id, runId: 'reader-turn' }))
            yield* Deferred.await(held)

            const started = yield* kernel.invoke(runsStart, { kind, input: { threadId: source.id, mode: 'answer' }, threadId: source.id })
            yield* settled(kernel, started.runId)
            const notice = yield* nextNotice(feed)
            assert.include(textOf(notice), 'SOURCE-ENDED')
            const extension = notice.parts.find(part => part._tag === 'Extension' && part.kind === 'thread-notify.notice')
            assert.isTrue(
              extension?._tag === 'Extension' &&
                typeof extension.data === 'object' &&
                extension.data !== null &&
                'wake' in extension.data &&
                extension.data.wake === false,
              'a waiting notice carries wake:false so an external follow-up leaves it quiet',
            )

            yield* Effect.repeat(Effect.yieldNow, { times: 50 })
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }), 0, 'the armed reader is not woken meanwhile')

            yield* Deferred.succeed(release, undefined)
            yield* settled(kernel, 'reader-turn')
            const woken = yield* until(kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }), runs => runs.length >= 1)
            assert.lengthOf(woken, 1, 'the notice woke the reader exactly once when its turn ended')
            yield* settled(kernel, woken[0]?.runId ?? assert.fail('no woken turn'))
          }),
        )
      }),
    15_000,
  )

  it.live(
    'a turn-end subscription posts the notice, with its answer, and wakes the subscriber after an external turn',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime(held)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { lead, source, feed } = yield* watching(kernel)
            const started = yield* kernel.invoke(runsStart, { kind, input: { threadId: source.id, mode: 'answer' }, threadId: source.id })
            yield* settled(kernel, started.runId)
            const notice = textOf(yield* nextNotice(feed))
            assert.include(notice, 'status: completed')
            assert.include(notice, 'SOURCE-ENDED', 'the notice quotes the external turn’s answer')
            const woken = yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }).pipe(Effect.repeat({ until: runs => runs.length >= 1 }))
            assert.lengthOf(woken, 1, 'the notice woke the subscriber once')
          }),
        )
      }),
    15_000,
  )

  it.live(
    'a finished background wait sends no notice: the next turn’s notice is the only one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime(held)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { lead, source, feed } = yield* watching(kernel)
            const background = yield* kernel.invoke(runsStart, {
              kind: `${kind}.background`,
              input: { threadId: source.id, mode: 'silent' },
              threadId: source.id,
            })
            yield* settled(kernel, background.runId)
            const started = yield* kernel.invoke(runsStart, { kind, input: { threadId: source.id, mode: 'answer' }, threadId: source.id })
            yield* settled(kernel, started.runId)
            // A background wait’s notice, if one were sent, is posted before the turn’s and would arrive first.
            const notice = textOf(yield* nextNotice(feed))
            assert.include(notice, 'SOURCE-ENDED', 'the first notice is the turn’s, not the background wait’s')
            const notices = yield* noticesOf(kernel, lead.id)
            assert.lengthOf(notices, 1, 'the subscriber has exactly one notice: the turn’s')
          }),
        )
      }),
    15_000,
  )

  it.live(
    'a CLI turn that failed still sends its notice, with the reason',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime(held)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { source, feed } = yield* watching(kernel)
            const started = yield* kernel.invoke(runsStart, { kind, input: { threadId: source.id, mode: 'fail' }, threadId: source.id })
            yield* settled(kernel, started.runId)
            const notice = textOf(yield* nextNotice(feed))
            assert.include(notice, 'status: failed')
            assert.match(notice, /reason: .+/u)
          }),
        )
      }),
    15_000,
  )

  it.live(
    'a CLI turn that was cancelled still sends its notice, with the reason',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime(held)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { source, feed } = yield* watching(kernel)
            // `runs.start` answers only once the run settles, so the start runs in a fork under its own run id.
            yield* Effect.forkChild(kernel.invoke(runsStart, { kind, input: { threadId: source.id, mode: 'hold' }, threadId: source.id, runId: 'held-turn' }))
            yield* Deferred.await(held)
            // A plain cancel waits for the body's next activity boundary; this body holds on none, so it is forced.
            yield* kernel.invoke(runsCancel, { runId: 'held-turn', reason: 'user stopped it', force: true }).pipe(withInvocation(person))
            yield* settled(kernel, 'held-turn')
            const notice = textOf(yield* nextNotice(feed))
            assert.include(notice, 'status: cancelled')
            assert.include(notice, 'reason: user stopped it')
          }),
        )
      }),
    15_000,
  )

  it.live(
    'a CLI turn that completed without any text still sends its notice, saying so',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        yield* session(
          { home: dirs.home, script: () => ({ text: ['acknowledged'] }), plugins: [fixtureRuntime(held)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { source, feed } = yield* watching(kernel)
            const started = yield* kernel.invoke(runsStart, { kind, input: { threadId: source.id, mode: 'silent' }, threadId: source.id })
            yield* settled(kernel, started.runId)
            const notice = textOf(yield* nextNotice(feed))
            assert.include(notice, 'status: completed')
            assert.include(notice, 'none — it ended without an answer text.')
          }),
        )
      }),
    15_000,
  )
})
