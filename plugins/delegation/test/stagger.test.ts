import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsFacts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { triggersList, triggersPlugin } from '@notrecode/triggers'
import { human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Duration, Effect, Fiber, FileSystem, Layer, Ref, Schema, type Scope, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { agentDelegate, agentChildren } from '../src/contracts.ts'
import { delegationPlugin, type DelegationOptions } from '../src/plugin.ts'

/** Handed to the runtime below, with settings of their own. */
const ownPlugins = new Set(['delegation', 'triggers'])

const NoConfig = Schema.Struct({})

/** Every call answers at once: these tests measure when a child is *started*, never what it answers. */
const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 60 }, () => (_request: ModelRequest) => ({ text: ['done'] }))

/**
 * A loaded lander: a child's turn takes many scheduler hops (storage reads and writes) between `agent.run` returning and
 * its model call, more than a test may yield before it moves the clock.
 */
const loadedTurn = Effect.yieldNow.pipe(Effect.repeat({ times: 500 }))

/** The oldest admitted child leaves the in-flight set: children reach their model call in the order they started. */
const parked = (inFlight: InFlight) => SubscriptionRef.update(inFlight, runs => new Set([...runs].slice(1)))

/**
 * A provider that takes `delay` to answer: its first response is what releases the next sibling. A call marks its child
 * parked right before the delay's sleep registers, with no scheduler hop between them.
 */
const slowFirstResponse = (delay: '500 millis' | '10 seconds', inFlight: InFlight) =>
  definePlugin({
    id: 'fixture-slow-provider',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(modelsInvoke).around({
        name: 'slow',
        wrap: next => input =>
          Stream.unwrap(loadedTurn.pipe(Effect.andThen(parked(inFlight)), Effect.andThen(Effect.delay(Effect.succeed(next(input)), delay)))),
      }),
    ]),
  })

/**
 * The child runs admitted whose model call has not parked on the clock yet: `agent.run` and then the turn read and write
 * storage before the provider's delay starts, real work the clock must wait for (2026-12-20: the clock stepped while the
 * first child's turn was still on its way to the model, so its 500 ms answer, and the second start, came 100-1000 ms late).
 */
type InFlight = SubscriptionRef.SubscriptionRef<ReadonlySet<string>>

/**
 * Records the instant of each `agent.run` start, on the clock the test provides, and which child starts are still in
 * flight: from admission, before the first storage write, until its model call parks (the provider below) or the start
 * fails. A start reads and writes SQLite, which no scheduler hop accounts for, so the clock only moves while this set is empty.
 */
const startRecorder = (starts: Ref.Ref<ReadonlyArray<number>>, inFlight: InFlight) =>
  definePlugin({
    id: 'fixture-start-recorder',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentRun).admit({
        name: 'in-flight',
        guard: input => {
          const runId = input.runId
          return runId === undefined
            ? Effect.succeed(Verdict.allow)
            : Effect.as(
                SubscriptionRef.update(inFlight, runs => new Set(runs).add(runId)),
                Verdict.allow,
              )
        },
      }),
      contribute(agentRun).observe({
        name: 'starts',
        tap: event => {
          const runId = event.input.runId
          if (runId === undefined) return Effect.void
          if (event._tag === 'Started')
            return Effect.flatMap(
              Effect.clockWith(clock => clock.currentTimeMillis),
              now => Ref.update(starts, times => [...times, now]),
            )
          if (event._tag === 'Failed')
            return SubscriptionRef.update(inFlight, runs => {
              const rest = new Set(runs)
              rest.delete(runId)
              return rest
            })
          return Effect.void
        },
      }),
    ]),
  })

/** Waits, on the signal the recorder publishes and never on the clock, until no child start is in flight. */
const startsSettled = (inFlight: InFlight) =>
  SubscriptionRef.changes(inFlight).pipe(
    Stream.filter(runs => runs.size === 0),
    Stream.runHead,
  )

interface SessionOptions {
  readonly home: string
  readonly delegation?: DelegationOptions
  readonly plugins?: ReadonlyArray<Plugin<never>>
}

/** A runtime on a virtual clock: the stagger is asserted exactly, never within a tolerance. */
const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          defaultAgent: 'worker',
          agents: [{ id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] }],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(options.delegation), ...(options.plugins ?? [])],
  })
  const base = Layer.mergeAll(TestClock.layer(), NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(base))))
}

const alice = human('alice', { correlationId: 'test' })

const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stagger-' })
})

/** Every test's outer scope: a temp home, and the notice a test waiting on the scheduler needs. */
const virtualEffect = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem>) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const startedThread = (title: string, text = 'Count the apples.') =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  }).pipe(Effect.provideService(CurrentInvocation, alice))

interface DelegateTask {
  readonly task: string
  readonly title?: string
}

/** `agent.delegate` takes at least one task, so a batch is a non-empty tuple. */
type Batch = readonly [DelegateTask, ...ReadonlyArray<DelegateTask>]

const tasks: Batch = [
  { task: 'Task: apples', title: 'apples' },
  { task: 'Task: pears', title: 'pears' },
  { task: 'Task: plums', title: 'plums' },
]

const oneTask: Batch = [{ task: 'Task: apples', title: 'apples' }]

/** One `agent.delegate` call made as the human, the way a coordinator turn would after its model asked for it. */
const delegate = (threadId: string, batch: Batch = tasks) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentDelegate, { threadId, tasks: batch })).pipe(
    Effect.provideService(CurrentInvocation, alice),
  )

/**
 * Steps the virtual clock until `done` holds. A batch reaches its wait a few scheduler steps after its previous start,
 * so one big jump can land before the sleep is registered; small steps never skip it, and each start's instant is read
 * from the clock, so the spacing is still asserted exactly. The clock never moves while a child start is in flight: its
 * storage work is real I/O, and a step taken meanwhile would register the batch's wait (or date the next start) late.
 */
const stepUntil = <A>(read: Effect.Effect<A>, done: (value: A) => boolean, inFlight: InFlight, step: Duration.Duration = Duration.millis(100), steps = 60) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt <= steps; attempt++) {
      yield* startsSettled(inFlight)
      // A resumed sleep wakes the batch a scheduler hop later, so each step is settled before the clock moves on.
      for (let settle = 0; settle < 50; settle++) {
        if (done(yield* read)) return
        yield* Effect.yieldNow
      }
      yield* TestClock.adjust(step)
    }
    assert.fail('the condition never held; the effect under test made no progress')
  })

/** Waits (on the fiber scheduler, not on the clock) until `read` satisfies `done`. */
const eventually = <A>(read: Effect.Effect<A>, done: (value: A) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 2_000; attempt++) {
      if (done(yield* read)) return
      yield* Effect.yieldNow
    }
    assert.fail('the condition never held; the effect under test made no progress')
  })

/**
 * Boots once before the cases, so each limit covers its own turns: the first boot of a worker loads the plugin modules,
 * which left the first case 20 s for both and timed it out at load 32 and 42 (2026-12-23).
 */
beforeAll(() => Effect.runPromise(Effect.flatMap(scratchHome, home => session({ home }, Effect.void)).pipe(virtualEffect)), 60_000)

describe('a batch of children is staggered on their model responses', () => {
  // Owner 2026-12-24: the list above the composer read "2 failed · 1 running" while a batch was still starting.
  it.effect(
    'a child whose turn to start has not come reads waiting, not failed or finished',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const starts = yield* Ref.make<ReadonlyArray<number>>([])
        const inFlight = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())
        yield* session(
          { home, plugins: [startRecorder(starts, inFlight), slowFirstResponse('500 millis', inFlight)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* startedThread('parent')
            const read = kernel.invoke(agentChildren, { threadId: parent }).pipe(
              Effect.map(children => Object.fromEntries(children.map(child => [child.title, [child.current, child.waitingOn]]))),
              Effect.provideService(CurrentInvocation, alice),
            )
            const fiber = yield* Effect.forkChild(delegate(parent).pipe(Effect.asVoid))
            yield* eventually(Ref.get(starts), times => times.length === 1)
            yield* startsSettled(inFlight)
            assert.deepStrictEqual(yield* read, {
              apples: ['working', null],
              pears: ['waiting', 'Its turn to start'],
              plums: ['waiting', 'Its turn to start'],
            })
            // The thread list and its counts read the threads, not the batch: they drew these two as "2 finished".
            const threads = (yield* kernel.invoke(agentChildren, { threadId: parent })).map(child => child.threadId)
            const list = kernel.invoke(threadsFacts, { threads })
            const counted = kernel.invoke(threadsPlacementFacts, {})
            for (const { facts } of [yield* list, yield* counted]) {
              const states = facts.filter(each => each.parent === parent).map(each => [each.state, each.wake?.on])
              assert.sameDeepMembers(states, [
                ['working', undefined],
                ['waiting', 'Its turn to start'],
                ['waiting', 'Its turn to start'],
              ])
            }
            yield* stepUntil(Ref.get(starts), times => times.length === 3, inFlight)
            yield* Fiber.join(fiber)
            assert.notInclude(
              Object.values(yield* read).map(([current]) => current),
              'failed',
            )
          }),
        )
      }).pipe(virtualEffect),
    20_000,
  )

  it.effect(
    'three children start at 0, 500 ms and 1 000 ms: each waits for the previous one to answer',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const starts = yield* Ref.make<ReadonlyArray<number>>([])
        const inFlight = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())
        yield* session(
          { home, plugins: [startRecorder(starts, inFlight), slowFirstResponse('500 millis', inFlight)] },
          Effect.gen(function* () {
            const parent = yield* startedThread('parent')
            const fiber = yield* Effect.forkChild(delegate(parent).pipe(Effect.asVoid))
            // The first child needs no company to start: it goes at once, so the provider caches its prefix.
            yield* eventually(Ref.get(starts), times => times.length === 1)
            const [first] = yield* Ref.get(starts)
            assert.isDefined(first)
            // Stepping in tenths of a second, the second child becomes due only once the first one's 500 ms answer is in.
            yield* stepUntil(Ref.get(starts), times => times.length === 2, inFlight)
            const [second] = (yield* Ref.get(starts)).slice(1)
            assert.strictEqual((second ?? 0) - (first ?? 0), 500, 'the second child waits for the first one to answer')
            yield* stepUntil(Ref.get(starts), times => times.length === 3, inFlight)
            yield* Fiber.join(fiber)
            const times = yield* Ref.get(starts)
            assert.deepStrictEqual(
              times.map(at => at - (first ?? 0)),
              [0, 500, 1_000],
              'each child starts once the previous one answered, never all at once',
            )
          }),
        )
      }).pipe(virtualEffect),
    20_000,
  )

  it.effect(
    'a slow provider releases the next sibling at `stagger.maxWaitMs`, not later',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const starts = yield* Ref.make<ReadonlyArray<number>>([])
        const inFlight = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())
        yield* session(
          { home, plugins: [startRecorder(starts, inFlight), slowFirstResponse('10 seconds', inFlight)] },
          Effect.gen(function* () {
            const parent = yield* startedThread('parent')
            const fiber = yield* Effect.forkChild(delegate(parent).pipe(Effect.asVoid))
            yield* eventually(Ref.get(starts), times => times.length === 1)
            const [first] = yield* Ref.get(starts)
            yield* stepUntil(Ref.get(starts), times => times.length === 2, inFlight)
            const times = yield* Ref.get(starts)
            assert.strictEqual((times[1] ?? 0) - (first ?? 0), 3_000, 'the window caps the wait at three seconds')
            yield* stepUntil(Ref.get(starts), times => times.length === 3, inFlight)
            yield* Fiber.join(fiber)
          }),
        )
      }).pipe(virtualEffect),
    20_000,
  )

  it.effect(
    'a stagger turned off starts every child at once',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const starts = yield* Ref.make<ReadonlyArray<number>>([])
        const inFlight = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())
        yield* session(
          { home, delegation: { stagger: { enabled: false } }, plugins: [startRecorder(starts, inFlight), slowFirstResponse('10 seconds', inFlight)] },
          Effect.gen(function* () {
            const parent = yield* startedThread('parent')
            yield* delegate(parent)
            const times = yield* Ref.get(starts)
            assert.lengthOf(times, 3, 'every child started without waiting for a response')
            assert.deepStrictEqual(times, [0, 0, 0], 'all three at the instant the batch began')
          }),
        )
      }).pipe(virtualEffect),
    20_000,
  )

  it.effect(
    'a singleton never waits, even with a long window',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const starts = yield* Ref.make<ReadonlyArray<number>>([])
        const inFlight = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())
        yield* session(
          { home, delegation: { stagger: { maxWaitMs: 60_000 } }, plugins: [startRecorder(starts, inFlight), slowFirstResponse('10 seconds', inFlight)] },
          Effect.gen(function* () {
            const parent = yield* startedThread('parent')
            const delegated = yield* delegate(parent, oneTask)
            assert.lengthOf(delegated.children, 1)
            yield* eventually(Ref.get(starts), times => times.length === 1)
            assert.deepStrictEqual(yield* Ref.get(starts), [0], 'one child, one start, no wait')
          }),
        )
      }).pipe(virtualEffect),
    20_000,
  )

  it.effect(
    'a cancelled parent cuts the wait: the sibling it was waiting to start never starts',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const starts = yield* Ref.make<ReadonlyArray<number>>([])
        const inFlight = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set())
        yield* session(
          { home, plugins: [startRecorder(starts, inFlight), slowFirstResponse('10 seconds', inFlight)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* startedThread('parent')
            const fiber = yield* Effect.forkChild(delegate(parent).pipe(Effect.asVoid))
            yield* eventually(Ref.get(starts), times => times.length === 1)
            // The batch is inside the wait for the first child's response: the interrupt ends it there.
            yield* Fiber.interrupt(fiber)
            assert.lengthOf(yield* Ref.get(starts), 1, 'no sibling started after the cancel')
            const children = yield* kernel.invoke(agentChildren, { threadId: parent }).pipe(Effect.provideService(CurrentInvocation, alice))
            assert.lengthOf(children, 1, 'only the started child is still recorded against the coordinator')
            const triggers = yield* kernel.invoke(triggersList, {})
            assert.deepStrictEqual(
              triggers.map(trigger => trigger.source.config),
              [{ runIds: children.map(child => child.runId), all: true }],
              'the report waits only on the started child, never on the sibling the cancel kept from starting',
            )
          }),
        )
      }).pipe(virtualEffect),
    20_000,
  )
})
