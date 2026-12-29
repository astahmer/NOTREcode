import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { externalTurnKindOf } from '@notrecode/agent-runtime-contracts/ids'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { runKind } from '@notrecode/runs/authoring'
import { runsStart } from '@notrecode/runs/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { agentExternalCacheWarmClaim, cacheWarmClaimOf, guardedCacheWarmCall } from '../src/cache-warm-check.ts'
import { claudeCacheLifetimeMs, claudeCacheWarmDefaultMs, makeCliCacheWarmer } from '../src/cli-cache-warm.ts'

/**
 * The keep-warm call is sent only while the turn that armed it is still the thread's newest Claude turn. These run a
 * real kernel with the runs plugin and a fixture Claude turn kind. The call is a counter: no CLI runs and nothing is paid.
 */

const agent = 'fixture'
const turnKind = externalTurnKindOf(agent)
const heldKind = 'fixture.held'
const TurnInput = Schema.Struct({ hold: Schema.Boolean, wake: Schema.optionalKey(Schema.Boolean) })
const Output = Schema.Struct({ ok: Schema.Boolean })
const warm = { lifetimeMs: claudeCacheLifetimeMs, durationMs: claudeCacheWarmDefaultMs, promptTokens: 80_000, compactAt: 167_000 }
const hit = { cachedTokens: 22_230, cacheWriteTokens: 38 }
const minutes = (count: number) => TestClock.adjust(`${count} minutes`)

type Warmer = Effect.Success<ReturnType<typeof makeCliCacheWarmer>>
type Warmers = ReadonlyArray<Warmer>

/** A fresh database file per test: the layer is built once for each test that provides it. */
const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cache-warm-' }), 'runs.sqlite') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** A turn of the fixture agent: held open until `release` when asked to hold, finished at once otherwise. */
const turns = (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-turns',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: turnKind,
        description: 'A Claude Code turn of the fixture agent.',
        input: TurnInput,
        output: Output,
        startOperation: null,
        run: input =>
          input.hold
            ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Deferred.await(release), Effect.succeed({ ok: true })))
            : Effect.succeed({ ok: true }),
      }),
      ...runKind({
        kind: heldKind,
        description: 'Another kind, held open until released.',
        input: Schema.Struct({}),
        output: Output,
        startOperation: null,
        run: () => Effect.andThen(Deferred.succeed(reached, undefined), Effect.andThen(Deferred.await(release), Effect.succeed({ ok: true }))),
      }),
    ]),
  })

/** One loaded copy of the claim plugin: its own claim list and warmer, and a flag that goes up once the copy is drained. */
const claimCopy = (version: string, warmers: Ref.Ref<Warmers>, drained: Ref.Ref<boolean>) =>
  definePlugin({
    id: 'fixture-claims',
    version,
    operations: [agentExternalCacheWarmClaim],
    setup: Effect.gen(function* () {
      const claim = cacheWarmClaimOf()
      const warmer = yield* makeCliCacheWarmer({ concurrency: 1, minPromptTokens: 50_000 })
      yield* Ref.update(warmers, all => [...all, warmer])
      yield* Effect.addFinalizer(() => Ref.set(drained, true))

      return [contribute(agentExternalCacheWarmClaim).impl({ name: 'fixture', run: claim })]
    }),
  })

/** Counts of one thread's warm pings: the ones that reached the check, and the calls actually sent. */
const tally = Effect.all({ attempts: Ref.make(0), sent: Ref.make(0) })
type Tally = Effect.Success<typeof tally>

/** A real thread of the test kernel: the claim reads each thread's archive flag, so the ids a test names are threads that exist. */
const newThread = (kernel: TestKernel) => Effect.map(kernel.invoke(threadsCreate, { title: 'keep-warm' }), thread => thread.id)

type TestKernel = Effect.Success<ReturnType<typeof makeKernelWithBus>>

/**
 * One warm ping as a turn builds it: the claim is the last step before the counted call, and the warmer numbers each due
 * call so one claim covers one of them.
 */
const pinging = (kernel: TestKernel, threadId: string, runId: string, counts: Tally) => {
  let call = 0
  return Effect.suspend(() => {
    call += 1
    return Effect.andThen(
      Ref.update(counts.attempts, count => count + 1),
      guardedCacheWarmCall({
        threadId,
        plan: Effect.succeed(true),
        claim: kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId, runId, call }),
        call: Effect.as(
          Ref.update(counts.sent, count => count + 1),
          hit,
        ),
      }),
    )
  })
}

/** The tag of the reason a claim was refused, read from the failure the operation gives. */
const refusedBy = (kernel: TestKernel, threadId: string, runId: string) =>
  Effect.map(Effect.flip(kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId, runId, call: 1 })), failure => failure._tag)

describe('keep-warm call of a Claude Code turn', () => {
  it.effect('a newer turn the session started itself (a wake run) stops the call, though nobody disarms it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(yield* Deferred.make<void>(), yield* Deferred.make<void>()),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const t1 = yield* newThread(kernel)
      assert.strictEqual((yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: t1, input: { hold: false } })).state, 'completed')
      const counts = yield* tally
      const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
      yield* warmer.arm({ threadId: t1, ping: pinging(kernel, t1, 'turn-a', counts), ...warm })
      yield* minutes(1)
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'wake-b', threadId: t1, input: { hold: false, wake: true } })
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(counts.sent), 0, 'the wake turn is newer: no call')
      assert.strictEqual(yield* Ref.get(counts.attempts), 1, 'the due call was reached and stopped by the check')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a call left waiting in a copy of the plugin that a reload replaced is stopped by the newer turn', () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const warmers = yield* Ref.make<Warmers>([])
      const drained = yield* Ref.make(false)
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), turns(reached, release), claimCopy('1', warmers, drained)])
      const t1 = yield* newThread(kernel)
      assert.strictEqual((yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: t1, input: { hold: false } })).state, 'completed')
      const [first] = yield* Ref.get(warmers)
      const counts = yield* tally
      assert.isDefined(first)
      if (first !== undefined) yield* first.arm({ threadId: t1, ping: pinging(kernel, t1, 'turn-a', counts), ...warm })
      // A run of another kind, held open, keeps the first copy in service after the reload.
      const held = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: heldKind, runId: 'held', input: {} }))
      yield* Deferred.await(reached)
      yield* kernel.reload([runsPlugin(), turns(reached, release), claimCopy('2', warmers, drained)])
      assert.isFalse(yield* Ref.get(drained), 'the first copy still serves: its wait is alive')
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-b', threadId: t1, input: { hold: false, wake: true } })
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(counts.attempts), 1, 'the first copy reached its due call')
      assert.strictEqual(yield* Ref.get(counts.sent), 0, 'the newer turn of the second copy stopped it')
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(held)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('with no newer turn, exactly one call is sent at 54 minutes', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(yield* Deferred.make<void>(), yield* Deferred.make<void>()),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const t1 = yield* newThread(kernel)
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: t1, input: { hold: false } })
      const counts = yield* tally
      const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
      yield* warmer.arm({ threadId: t1, ping: pinging(kernel, t1, 'turn-a', counts), ...warm })
      yield* minutes(53)
      assert.strictEqual(yield* Ref.get(counts.sent), 0)
      yield* minutes(1)
      assert.strictEqual(yield* Ref.get(counts.sent), 1)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a newer turn that is still running stops the call with CacheWarmTurnRunning', () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(reached, release),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const t1 = yield* newThread(kernel)
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: t1, input: { hold: false } })
      const counts = yield* tally
      const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
      yield* warmer.arm({ threadId: t1, ping: pinging(kernel, t1, 'turn-a', counts), ...warm })
      yield* minutes(1)
      const running = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-b', threadId: t1, input: { hold: true } }))
      yield* Deferred.await(reached)
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(counts.sent), 0)
      assert.strictEqual(yield* refusedBy(kernel, t1, 'turn-a'), 'CacheWarmTurnRunning')
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a lookup that cannot find the arming turn sends nothing, with CacheWarmLookupFailed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(yield* Deferred.make<void>(), yield* Deferred.make<void>()),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const t1 = yield* newThread(kernel)
      const counts = yield* tally
      const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
      yield* warmer.arm({ threadId: t1, ping: pinging(kernel, t1, 'turn-missing', counts), ...warm })
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(counts.attempts), 1)
      assert.strictEqual(yield* Ref.get(counts.sent), 0, 'unknown is never a go-ahead')
      assert.strictEqual(yield* refusedBy(kernel, t1, 'turn-missing'), 'CacheWarmLookupFailed')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('a newer turn that starts while the call waits for a permit sends nothing once the permit is free', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(yield* Deferred.make<void>(), yield* Deferred.make<void>()),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const t1 = yield* newThread(kernel)
      const t2 = yield* newThread(kernel)
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: t1, input: { hold: false } })
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-other', threadId: t2, input: { hold: false } })
      const gate = yield* Deferred.make<void>()
      const other = yield* tally
      const mine = yield* tally
      const warmer = yield* makeCliCacheWarmer({ concurrency: 1, minPromptTokens: 50_000 })
      // The other thread's call holds the one permit until the gate opens.
      yield* warmer.arm({
        threadId: t2,
        ping: Effect.andThen(
          Ref.update(other.sent, count => count + 1),
          Effect.andThen(Deferred.await(gate), Effect.succeed(hit)),
        ),
        ...warm,
      })
      yield* warmer.arm({ threadId: t1, ping: pinging(kernel, t1, 'turn-a', mine), ...warm })
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(mine.attempts), 0, 'the call waits for the permit')
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-b', threadId: t1, input: { hold: false, wake: true } })
      yield* Deferred.succeed(gate, undefined)
      yield* minutes(1)
      assert.strictEqual(yield* Ref.get(mine.attempts), 1)
      assert.strictEqual(yield* Ref.get(mine.sent), 0, 'the newer turn was there once the permit came free')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('one call is claimed once: a second claim of the same due call is refused as already claimed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(yield* Deferred.make<void>(), yield* Deferred.make<void>()),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const t1 = yield* newThread(kernel)
      yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: t1, input: { hold: false } })
      yield* kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId: t1, runId: 'turn-a', call: 1 })
      assert.strictEqual(
        yield* Effect.map(Effect.flip(kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId: t1, runId: 'turn-a', call: 1 })), failure => failure._tag),
        'CacheWarmAlreadyClaimed',
      )
      yield* kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId: t1, runId: 'turn-a', call: 2 })
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
  it.effect('an archived thread gets no keep-warm call, though its turn is the newest and nothing runs; an active one still gets its call', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        turns(yield* Deferred.make<void>(), yield* Deferred.make<void>()),
        claimCopy('1', yield* Ref.make<Warmers>([]), yield* Ref.make(false)),
      ])
      const archived = yield* newThread(kernel)
      const active = yield* newThread(kernel)
      const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
      const archivedCounts = yield* tally
      assert.strictEqual((yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-a', threadId: archived, input: { hold: false } })).state, 'completed')
      yield* warmer.arm({ threadId: archived, ping: pinging(kernel, archived, 'turn-a', archivedCounts), ...warm })
      yield* kernel.invokeEncoded('threads.archive', { thread: archived })
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(archivedCounts.sent), 0, 'the archived thread gets no call')
      assert.strictEqual(yield* Ref.get(archivedCounts.attempts), 1, 'the due call was reached and stopped by the archive check')
      assert.strictEqual(yield* refusedBy(kernel, archived, 'turn-a'), 'CacheWarmThreadArchived')

      const activeCounts = yield* tally
      assert.strictEqual((yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-c', threadId: active, input: { hold: false } })).state, 'completed')
      yield* warmer.arm({ threadId: active, ping: pinging(kernel, active, 'turn-c', activeCounts), ...warm })
      yield* minutes(54)
      assert.strictEqual(yield* Ref.get(activeCounts.sent), 1, 'an active thread gets its call')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
