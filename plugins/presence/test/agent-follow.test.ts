import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makePresencePlugin, presenceWatch, presenceWhereabouts } from '@notrecode/presence'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, PubSub, Queue, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

/**
 * Following an agent, not one of its runs (M38, D102): `presence.whereabouts` takes the agent's identity
 * (`agent:<handle>@<installation did>`, M33) and follows whichever run of that agent is live in the thread it was
 * followed from, its tool calls included, then its next run there once that one ends.
 */

const bob: Invocation = { participant: { id: 'bob', kind: 'human' }, scope: {}, correlationId: 'corr-bob' }
const did = 'did:key:z6Mkinstall'
const identity = `agent:didi@${did}`

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'presence.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

const runsList = defineOperation({
  id: 'runs.list',
  kind: 'query',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    states: Schema.optionalKey(Schema.Array(Schema.String)),
    limit: Schema.optionalKey(Schema.Number),
  }),
  output: Schema.Json,
})
const runsWatch = defineOperation({
  id: 'runs.watch',
  kind: 'subscription',
  input: Schema.Struct({ fromNow: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Json,
})
const agentEvents = defineOperation({
  id: 'agent.events',
  kind: 'subscription',
  input: Schema.Struct({ runId: Schema.optionalKey(Schema.String), threadId: Schema.optionalKey(Schema.String) }),
  output: Schema.Json,
})
const participantsResolve = defineOperation({
  id: 'participants.resolve',
  kind: 'query',
  input: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  output: Schema.Json,
})
const runsGet = defineOperation({ id: 'runs.get', kind: 'query', input: Schema.Struct({ runId: Schema.String }), output: Schema.Json })
const threadsGet = defineOperation({ id: 'threads.get', kind: 'query', input: Schema.Struct({ thread: Schema.String }), output: Schema.Json })

/** One live run of an agent, as `runs.list` summarises it (its `agent.id`, M17's summary field). */
type Run = { readonly runId: string; readonly threadId: string; readonly agent: string; readonly createdAt: number; state: string }

/**
 * A runs plugin whose runs the test starts and ends, an agent loop whose tool calls it sends, a participants plugin
 * that answers this installation's identity for `agent:didi`, and a threads plugin that refuses `t-secret`.
 */
const world = Effect.gen(function* () {
  const runs: Array<Run> = []
  // How many times a follow re-read the runs list: what a run step it has no part in must not cost (M43).
  let listed = 0
  // Both replay what came just before a subscription: a follower subscribes as the test acts, and must not miss it.
  const steps = yield* PubSub.unbounded<string>({ replay: 16 })
  const calls = yield* PubSub.unbounded<{ readonly runId: string; readonly threadId: string; readonly callId: string }>({ replay: 16 })
  const fixture = definePlugin({
    id: 'agent-follow-fixture',
    version: '1.0.0',
    operations: [runsList, runsGet, runsWatch, agentEvents, participantsResolve, threadsGet],
    setup: Effect.succeed([
      contribute(runsList).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            listed += 1
            return runs
              .filter(run => (input.threadId === undefined || run.threadId === input.threadId) && (input.states ?? []).includes(run.state))
              .map(run => ({
                runId: run.runId,
                kind: 'agent.turn',
                threadId: run.threadId,
                state: run.state,
                createdAt: run.createdAt,
                updatedAt: run.createdAt,
                agent: { id: run.agent, model: null },
              }))
          }),
      }),
      contribute(runsGet).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.sync(() => {
            const run = runs.find(each => each.runId === input.runId)
            return run === undefined ? null : { runId: run.runId, threadId: run.threadId, state: run.state, agent: { id: run.agent, model: null } }
          }),
      }),
      contribute(runsWatch).impl({
        name: 'fixture',
        strength: 'default',
        run: () => Stream.fromPubSub(steps).pipe(Stream.map(runId => ({ runId, event: { _tag: 'Lifecycle' } }))),
      }),
      contribute(agentEvents).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Stream.fromPubSub(calls).pipe(
            Stream.filter(call => call.runId === input.runId),
            Stream.map(call => ({
              _tag: 'Delivery',
              cursor: 1,
              event: { _tag: 'ToolCalled', runId: call.runId, threadId: call.threadId, step: 1, callId: call.callId, operationId: 'fs.write', input: {} },
            })),
          ),
      }),
      contribute(participantsResolve).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.succeed({
            profiles: input.ids.map(id => ({
              participant: id,
              name: id,
              agent: id === 'agent:didi' ? { identity, handle: 'didi', glyph: 'flask', tone: 2 } : null,
            })),
          }),
      }),
      contribute(threadsGet).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          input.thread === 't-secret'
            ? Effect.fail(new OperationDenied({ operationId: 'threads.get', by: 'members', reason: 'not shared with you' }))
            : Effect.succeed({ id: input.thread }),
      }),
    ]),
  })
  const kernel = yield* makeKernelWithBus([fixture, makePresencePlugin()])

  const start = (run: Omit<Run, 'state'>) =>
    Effect.gen(function* () {
      runs.push({ ...run, state: 'running' })
      yield* PubSub.publish(steps, run.runId)
    })
  const end = (runId: string) =>
    Effect.gen(function* () {
      for (const run of runs) if (run.runId === runId) run.state = 'completed'
      yield* PubSub.publish(steps, runId)
    })
  const call = (runId: string, threadId: string, callId: string) => PubSub.publish(calls, { runId, threadId, callId })
  const follow = (input: { readonly participant: string; readonly thread?: string }) =>
    Effect.gen(function* () {
      const seen = yield* Queue.unbounded<{ readonly participant: string; readonly thread: string | null; readonly anchor: string | null }>()
      yield* kernel.stream(presenceWhereabouts, input).pipe(
        Stream.provideService(CurrentInvocation, bob),
        Stream.runForEach(where => Queue.offer(seen, { participant: where.participant, thread: where.thread, anchor: where.focus?.anchor ?? null })),
        Effect.forkScoped,
      )

      return seen
    })
  /** The agent announcing where it is itself (`presence.watch` as `agent:didi`), as an agent outside any run does. */
  const announce = (thread: string, anchor: string) =>
    kernel
      .invoke(presenceWatch, { thread, focus: { panel: 'thread', anchor } })
      .pipe(withInvocation({ participant: { id: 'agent:didi', kind: 'agent' }, scope: { thread }, correlationId: 'corr-didi' }))
  return { start, end, call, follow, announce, listed: () => listed }
})

describe('following an agent by its identity (M38, D102)', () => {
  it.effect('follows the agent’s live run in the thread, its tool calls, then its next run there', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { start, end, call, follow } = yield* world
      yield* start({ runId: 'r1', threadId: 't1', agent: 'didi', createdAt: 1_000 })
      yield* start({ runId: 'r-other', threadId: 't1', agent: 'scout', createdAt: 2_000 })
      const seen = yield* follow({ participant: identity, thread: 't1' })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: null }, 'in its thread from the start')
      yield* call('r1', 't1', 'call-1')
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: 'call-1' }, 'its run’s tool calls are where it is')
      yield* call('r-other', 't1', 'call-x')
      yield* end('r1')
      yield* start({ runId: 'r2', threadId: 't1', agent: 'didi', createdAt: 3_000 })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: null }, 'its next run, not another agent’s call')
      yield* call('r2', 't1', 'call-2')
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: 'call-2' }, 'the next run’s calls follow')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('without a thread it follows the agent’s newest run anywhere, never one in a thread the follower cannot read', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { start, follow } = yield* world
      yield* start({ runId: 'r1', threadId: 't1', agent: 'didi', createdAt: 1_000 })
      yield* start({ runId: 'r-secret', threadId: 't-secret', agent: 'didi', createdAt: 5_000 })
      const seen = yield* follow({ participant: identity })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: null }, 'the newer run is in a thread bob cannot read')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('holds the run it follows while it lives: a newer run of the same agent elsewhere does not pull the follower away', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { start, end, follow } = yield* world
      yield* start({ runId: 'r1', threadId: 't1', agent: 'didi', createdAt: 1_000 })
      const seen = yield* follow({ participant: identity })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: null })
      yield* start({ runId: 'r3', threadId: 't3', agent: 'didi', createdAt: 6_000 })
      yield* end('r1')
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't3', anchor: null }, 'only once r1 ended')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('another installation’s agent is nowhere here, and the bare `agent:<handle>` names this installation’s', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { start, follow } = yield* world
      yield* start({ runId: 'r1', threadId: 't1', agent: 'didi', createdAt: 1_000 })
      const peer = yield* follow({ participant: 'agent:didi@did:key:z6Mkpeer', thread: 't1' })
      assert.deepStrictEqual(yield* Queue.take(peer), { participant: 'agent:didi@did:key:z6Mkpeer', thread: null, anchor: null })
      const bare = yield* follow({ participant: 'agent:didi', thread: 't1' })
      assert.deepStrictEqual(yield* Queue.take(bare), { participant: 'agent:didi', thread: 't1', anchor: null })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('an agent with no live run stays in the thread it was followed from, waiting for its next run', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { start, call, follow } = yield* world
      const seen = yield* follow({ participant: identity, thread: 't1' })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: null })
      yield* start({ runId: 'r1', threadId: 't1', agent: 'didi', createdAt: 1_000 })
      yield* call('r1', 't1', 'call-1')
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: 'call-1' })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('an agent with no live run that announces where it is (`presence.watch`) is followed there, as before M38', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { announce, follow } = yield* world
      yield* announce('t2', 'msg-2')
      const seen = yield* follow({ participant: identity, thread: 't1' })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't2', anchor: 'msg-2' }, 'where it said it is')
      yield* TestClock.adjust(1_000)
      yield* announce('t3', 'msg-3')
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't3', anchor: 'msg-3' }, 'each move it announces')
      const bare = yield* follow({ participant: 'agent:didi' })
      assert.deepStrictEqual(yield* Queue.take(bare), { participant: 'agent:didi', thread: 't3', anchor: 'msg-3' }, 'an old client’s bare id too')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('another agent’s run steps do not re-read where the followed agent is (M43)', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000)
      const { start, end, follow, listed } = yield* world
      yield* start({ runId: 'r1', threadId: 't1', agent: 'didi', createdAt: 1_000 })
      const seen = yield* follow({ participant: identity })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't1', anchor: null })
      const before = listed()
      for (let index = 0; index < 10; index += 1) {
        yield* start({ runId: `scout-${index}`, threadId: 't1', agent: 'scout', createdAt: 2_000 + index })
        yield* end(`scout-${index}`)
      }
      yield* end('r1')
      yield* start({ runId: 'r2', threadId: 't2', agent: 'didi', createdAt: 3_000 })
      assert.deepStrictEqual(yield* Queue.take(seen), { participant: identity, thread: 't2', anchor: null }, 'its own steps still move it')
      assert.strictEqual(listed() - before, 2, 'one re-read for each of its own two steps, none for the twenty of another agent')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
