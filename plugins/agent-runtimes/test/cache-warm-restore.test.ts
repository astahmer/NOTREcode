import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { externalTurnKindOf } from '@notrecode/agent-runtime-contracts/ids'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { runKind, StepRecords } from '@notrecode/runs/authoring'
import { runsList, runsRecord, runsStart } from '@notrecode/runs/contracts'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { usagePlugin } from '@notrecode/usage'
import { usageRequests } from '@notrecode/usage/contracts'
import { sqlUsageStore } from '@notrecode/usage/store-sql'
import { sha256Hex } from '@notrecode/transport/sha256'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Deferred, Effect, FileSystem, Path, Ref, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { agentExternalCacheWarmClaim, cacheWarmClaimOf, guardedCacheWarmCall } from '../src/cache-warm-check.ts'
import type { CacheWarmFacts } from '../src/cache-warm-facts.ts'
import { claudeCacheLifetimeMs, makeCliCacheWarmer, type CliCacheWarmer, type PingUsage } from '../src/cli-cache-warm.ts'
import { restoreCacheWarm, type RestoreOptions } from '../src/cache-warm-restore.ts'
import { cacheWarmStep } from '../src/external-receipt.ts'
import { agentExternalAccount, agentExternalPlanCheck } from '@notrecode/agent-runtime-contracts/accounts'
import { defineOperation } from '@notrecode/kernel/operation'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { shellEnvironment } from '@notrecode/tools-core/contracts'
import { plainLaunch } from '../src/launch-files.ts'
import { claudeCodeProtocol } from '../src/protocols.ts'
import { restoredCacheWarmCall } from '../src/cache-warm-restored.ts'
import type { CacheWarmLaunchDeps } from '../src/cache-warm-launch.ts'

/**
 * A server start loses the keep-warm waits; the restore task re-arms them from the facts each turn journaled. These run a
 * real kernel on one database file, the first kernel closed before the second starts. The call is a counter: nothing is paid.
 */

const agent = 'fixture-restore'
const turnKind = externalTurnKindOf(agent)
const TurnInput = Schema.Struct({
  threadId: Schema.String,
  hold: Schema.Boolean,
  armed: Schema.Boolean,
  /** The standing brief the turn was given, as a real turn's input carries it. */
  instructions: Schema.optionalKey(Schema.String),
  /** The text the journaled hash is taken from, when it is not the given brief: a changed brief, in the tests. */
  journaled: Schema.optionalKey(Schema.String),
})
const Output = Schema.Struct({ ok: Schema.Boolean })
const hit = { cachedTokens: 22_230, cacheWriteTokens: 38 }
const minutes = (count: number) => TestClock.adjust(`${count} minutes`)
/** The duration a keep-warm wait runs from its turn's cache write: four hours, as planned. */
const restoreDurationMs = 14_400_000

/** A fixture turn: when `armed`, it journals the facts a real turn journals, with its cache write at the moment it ends. */
const turns = () =>
  definePlugin({
    id: 'fixture-restore-turns',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: turnKind,
        description: 'A Claude Code turn of the restore fixture.',
        input: TurnInput,
        output: Output,
        startOperation: null,
        run: input =>
          Effect.gen(function* () {
            if (input.armed) {
              const journaled = input.journaled ?? input.instructions
              const appendedHash = journaled === undefined || journaled === '' ? null : yield* sha256Hex(journaled, globalThis.crypto?.subtle)
              yield* StepRecords.record(cacheWarmStep, factsOf(input.threadId, yield* Clock.currentTimeMillis, appendedHash))
            }

            return { ok: true }
          }),
      }),
    ]),
  })

/** The facts a turn journals: enough to decode and to arm the call; the launch fields are the fixture's own. */
const factsOf = (threadId: string, cachedAt: number, appendedHash: string | null): CacheWarmFacts => ({
  agent,
  threadId,
  runId: 'fixture-run',
  user: { id: 'owner-fixture', kind: 'human' },
  account: 'account-fixture',
  sessionId: 'session-fixture',
  cwd: '/tmp/fixture',
  approvalMode: 'full-access',
  editsAllowed: true,
  isolation: null,
  ownsHome: false,
  directories: [],
  onlyReads: null,
  toolList: null,
  presetSignature: null,
  agentPreset: null,
  model: null,
  effort: null,
  askPermission: false,
  askQuestion: false,
  askCall: false,
  askMissed: false,
  gatewayRunId: false,
  instructionsRun: appendedHash !== null,
  appendedHash,
  session: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, costMicros: 0 },
  promptTokens: 80_000,
  compactAt: 167_000,
  cachedAt,
})

/** One loaded copy of the claim operation, as the plugin registers it. */
const claimPlugin = () =>
  definePlugin({
    id: 'fixture-restore-claims',
    version: '1.0.0',
    operations: [agentExternalCacheWarmClaim],
    setup: Effect.succeed([contribute(agentExternalCacheWarmClaim).impl({ name: 'fixture', run: cacheWarmClaimOf() })]),
  })

type TestKernel = Effect.Success<ReturnType<typeof makeKernelWithBus>>

const newThread = (kernel: TestKernel) => Effect.map(kernel.invoke(threadsCreate, { title: 'restore' }), thread => thread.id)

/** A turn that ran now and journaled its facts: its cache was written at this moment. */
const armedTurn = (kernel: TestKernel, runId: string, instructions?: string, journaled?: string) =>
  Effect.gen(function* () {
    const thread = yield* newThread(kernel)
    const input = {
      threadId: thread,
      hold: false,
      armed: true,
      ...(instructions === undefined ? {} : { instructions }),
      ...(journaled === undefined ? {} : { journaled }),
    }
    yield* kernel.invoke(runsStart, { kind: turnKind, runId, threadId: thread, input })

    return thread
  })

/**
 * Counts of the restored waits: the ones that reached the claim, the call numbers they reached it with, and the times of
 * the calls actually sent.
 */
const tally = Effect.all({ attempts: Ref.make(0), numbers: Ref.make<ReadonlyArray<number>>([]), sentAt: Ref.make<ReadonlyArray<number>>([]) })
type Tally = Effect.Success<typeof tally>
const sentCount = (counts: Tally) => Effect.map(Ref.get(counts.sentAt), times => times.length)

/** The row a cache-warm call writes, as the live loop writes it once the call returned: on the thread, at that time. */
const recordCall = (kernel: TestKernel, threadId: string, usage: PingUsage) =>
  kernel.invoke(usageRecord, {
    provider: 'fixture',
    model: 'fixture-model',
    thread: threadId,
    inputTokens: usage.cachedTokens + usage.cacheWriteTokens,
    outputTokens: 1,
    cachedTokens: usage.cachedTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    costMicros: 0,
    measured: true,
    purpose: 'cache-warm',
  })

/** The guarded call of one restored turn: the claim is the last step before the counted call, which writes its row. */
const countedCall =
  (kernel: TestKernel, counts: Tally): RestoreOptions['call'] =>
  turn =>
    guardedCacheWarmCall({
      threadId: turn.threadId,
      plan: Effect.succeed(true),
      claim: Effect.andThen(
        Effect.andThen(
          Ref.update(counts.attempts, count => count + 1),
          Ref.update(counts.numbers, numbers => [...numbers, turn.call]),
        ),
        kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId: turn.threadId, runId: turn.runId, call: turn.call }),
      ),
      call: Effect.flatMap(Clock.currentTimeMillis, at =>
        Effect.andThen(
          Ref.update(counts.sentAt, times => [...times, at]),
          Effect.andThen(Effect.orDie(recordCall(kernel, turn.threadId, hit)), Effect.succeed(hit)),
        ),
      ),
    })

/** The kernel of one server run: the same plugins on the same database file each time. */
const serverRun = <A, E, R>(filename: string, body: (kernel: TestKernel) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), turns(), claimPlugin(), usagePlugin])

      return yield* body(kernel)
    }),
  ).pipe(Effect.provide(sqlUsageStore), Effect.provide(SqlitePlatform.node({ filename })))

const warmerOf = (concurrency = 2) => makeCliCacheWarmer({ concurrency, minPromptTokens: 50_000 })

/** A live keep-warm wait of a turn armed at `cachedAt`, whose calls write their rows as the real ones do. */
const liveWait = (kernel: TestKernel, threadId: string, cachedAt: number, usage: PingUsage) =>
  Effect.gen(function* () {
    const warmer = yield* warmerOf()
    yield* warmer.arm({
      threadId,
      ping: Effect.as(Effect.orDie(recordCall(kernel, threadId, usage)), usage),
      lifetimeMs: claudeCacheLifetimeMs,
      durationMs: restoreDurationMs,
      promptTokens: 80_000,
      compactAt: 167_000,
      cachedAt,
    })
  })

/** One restore of the stored waits, into one warmer, with the kernel it reads from. */
const restoreWith = (warmer: CliCacheWarmer, kernel: TestKernel, call: RestoreOptions['call']) =>
  restoreCacheWarm({ agent, warmer, lifetimeMs: claudeCacheLifetimeMs, durationMs: restoreDurationMs, call }).pipe(Effect.provideService(Kernel, kernel))

/** The kernel with one run's record unreadable: the restore reads that run and fails, as a damaged database would. */
const withUnreadableRecord = (kernel: TestKernel, runId: string): TestKernel =>
  Object.assign(Object.create(kernel), {
    invoke: (...args: Parameters<TestKernel['invoke']>) => {
      const [operation, input] = args
      return operation === runsRecord && typeof input === 'object' && input !== null && 'runId' in input && input.runId === runId
        ? Effect.die(new Error('the record cannot be read'))
        : kernel.invoke(...args)
    },
  })

/** The kernel with one thread's usage rows unreadable: the restore cannot count that thread's calls, as a damaged database would. */
const withUnreadableUsage = (kernel: TestKernel, threadId: string): TestKernel =>
  Object.assign(Object.create(kernel), {
    invoke: (...args: Parameters<TestKernel['invoke']>) => {
      const [operation, input] = args
      // SAFETY: the comparison is by identity only; the operation's own type is not needed to test it.
      const isUsage = (operation as unknown) === usageRequests
      return isUsage && typeof input === 'object' && input !== null && 'thread' in input && input.thread === threadId
        ? Effect.die(new Error('the usage rows cannot be read'))
        : kernel.invoke(...args)
    },
  })

const filenameIn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-restore-' }), 'runs.sqlite')
})

describe('keep-warm waits after a server start', () => {
  it.effect('a turn whose wait was lost in a restart gets its one call, 54 minutes after the turn', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel => Effect.asVoid(armedTurn(kernel, 'turn-a')))
      yield* minutes(20)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* minutes(34)
          assert.strictEqual(yield* sentCount(counts), 1, 'exactly one call, 54 minutes after the turn')
          assert.strictEqual(yield* Ref.get(counts.attempts), 1, 'the call reached the claim once')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a newer turn that ran after the restart stops the restored call', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const threadId = yield* serverRun(filename, kernel => armedTurn(kernel, 'turn-a'))
      yield* minutes(20)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* minutes(10)
          const newer = yield* kernel.invoke(runsStart, { kind: turnKind, runId: 'turn-b', threadId, input: { threadId, hold: false, armed: false } })
          assert.strictEqual(newer.state, 'completed')
          yield* minutes(24)
          assert.strictEqual(yield* sentCount(counts), 0, 'the newer turn stops the call')
          assert.strictEqual(yield* Ref.get(counts.attempts), 1, 'the call reached the claim and was refused there')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a restored wait does not replace a live one armed on the same thread', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const threadId = yield* serverRun(filename, kernel => armedTurn(kernel, 'turn-a'))
      yield* minutes(20)

      const counts = yield* tally
      const live = yield* Ref.make(0)
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const warmer = yield* warmerOf()
          // A turn that ends after the stored runs were read arms its own wait, due 54 minutes after its own write.
          yield* warmer.arm({
            threadId,
            ping: Effect.as(
              Ref.update(live, count => count + 1),
              hit,
            ),
            lifetimeMs: claudeCacheLifetimeMs,
            durationMs: restoreDurationMs,
            promptTokens: 80_000,
            compactAt: 167_000,
          })
          yield* restoreWith(warmer, kernel, countedCall(kernel, counts))
          yield* minutes(60)
          assert.strictEqual(yield* Ref.get(live), 1, 'the live wait made its call')
          assert.strictEqual(yield* Ref.get(counts.attempts), 0, 'the restored wait did not replace it')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a run whose record cannot be read is skipped, and the other runs are still restored', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* armedTurn(kernel, 'turn-bad')
          yield* armedTurn(kernel, 'turn-good')
        }),
      )
      yield* minutes(20)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), withUnreadableRecord(kernel, 'turn-bad'), countedCall(kernel, counts))
          yield* minutes(34)
          assert.strictEqual(yield* sentCount(counts), 1, 'the readable run got its call')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the restored call gets the appended text its turn had, derived again from the stored brief', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel => Effect.asVoid(armedTurn(kernel, 'turn-a', 'the standing brief')))
      yield* minutes(20)

      const counts = yield* tally
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const call: RestoreOptions['call'] = turn =>
            Effect.andThen(
              Ref.update(seen, texts => [...texts, turn.appended]),
              countedCall(kernel, counts)(turn),
            )
          yield* restoreWith(yield* warmerOf(), kernel, call)
          yield* minutes(34)
          assert.strictEqual(yield* sentCount(counts), 1, 'the wait went out')
        }),
      )
      assert.deepStrictEqual(yield* Ref.get(seen), ['the standing brief'])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a stored brief that no longer hashes to the journaled one gets no call', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel => Effect.asVoid(armedTurn(kernel, 'turn-a', 'the changed brief', 'the brief the turn had')))
      yield* minutes(20)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* minutes(34)
          assert.strictEqual(yield* sentCount(counts), 0, 'no call on a changed text')
          assert.strictEqual(yield* Ref.get(counts.attempts), 0, 'nothing reached the claim')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a thread whose usage rows cannot be read gets no wait; the other threads are still restored', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* armedTurn(kernel, 'turn-bad')
          yield* armedTurn(kernel, 'turn-good')
        }),
      )
      yield* minutes(20)

      const counts = yield* tally
      const badThread = yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          // Both turns were armed in the first run; the thread of 'turn-bad' is the one whose rows fail.
          const runs = yield* kernel.invoke(runsList, { kind: turnKind, perThread: 1, limit: 10 })
          const bad = runs.find(run => run.runId === 'turn-bad')
          assert.isDefined(bad?.threadId)
          yield* restoreWith(yield* warmerOf(), withUnreadableUsage(kernel, bad?.threadId ?? ''), countedCall(kernel, counts))
          yield* minutes(34)

          return bad?.threadId ?? ''
        }),
      )
      assert.isTrue(badThread !== '')
      const numbers = yield* Ref.get(counts.sentAt)
      assert.strictEqual(numbers.length, 1, 'only the readable thread got its call')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('three overdue waits go out one by one, ten seconds apart, and an expired one gets none', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* armedTurn(kernel, 'turn-old')
          yield* minutes(5)
          yield* armedTurn(kernel, 'turn-1')
          yield* armedTurn(kernel, 'turn-2')
          yield* armedTurn(kernel, 'turn-3')
        }),
      )
      // The oldest cache was written 61 minutes ago: its lifetime ends before the restart, so it is dropped.
      yield* minutes(56)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const started = yield* Clock.currentTimeMillis
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* TestClock.adjust('25 seconds')
          const times = yield* Ref.get(counts.sentAt)
          assert.deepStrictEqual(
            times.map(at => at - started),
            [0, 10_000, 20_000],
            'one call per overdue wait, in order, ten seconds apart',
          )
          assert.strictEqual(yield* Ref.get(counts.attempts), 3, 'the expired wait never reached the claim')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a restored call whose cache expired while it waited for a permit sends nothing', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const slow = yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const slow = yield* armedTurn(kernel, 'turn-slow')
          yield* minutes(1)
          yield* armedTurn(kernel, 'turn-quick')

          return slow
        }),
      )
      yield* minutes(55)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const warmer = yield* makeCliCacheWarmer({ concurrency: 1, minPromptTokens: 50_000 })
          // The first wait holds the only permit until released; the second wait's cache ends before the permit frees up.
          const release = yield* Deferred.make<void>()
          const call: RestoreOptions['call'] = turn =>
            turn.threadId === slow ? Effect.andThen(Deferred.await(release), countedCall(kernel, counts)(turn)) : countedCall(kernel, counts)(turn)
          yield* restoreWith(warmer, kernel, call)
          yield* TestClock.adjust('10 minutes')
          assert.strictEqual(yield* sentCount(counts), 0, 'nothing was sent while the first wait holds the permit')
          yield* Deferred.succeed(release, undefined)
          yield* TestClock.adjust('1 minute')
          assert.strictEqual(yield* sentCount(counts), 1, 'only the first wait sent its call')
          assert.strictEqual(yield* Ref.get(counts.attempts), 1, 'the second wait never reached the claim')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('two copies holding the same wait send one call: the second is refused as already claimed', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const threadId = yield* serverRun(filename, kernel => armedTurn(kernel, 'turn-a'))
      yield* minutes(20)

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* minutes(34)
          assert.strictEqual(yield* sentCount(counts), 1, 'one call on the thread')
          assert.strictEqual(yield* Ref.get(counts.attempts), 2, 'both copies reached the claim')
          const again = yield* kernel.invoke(agentExternalCacheWarmClaim, { agent, threadId, runId: 'turn-a', call: 1 }).pipe(Effect.flip)
          assert.strictEqual(again._tag, 'CacheWarmAlreadyClaimed')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  /**
   * The first call goes out live 54 minutes after the turn, then the server restarts `restartMinutes` after the turn. The
   * second call is due 54 minutes after the first (108 after the turn), still inside the four hours.
   */
  const secondCallAfterRestart = (restartMinutes: number) =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const cachedAt = yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const thread = yield* armedTurn(kernel, 'turn-a')
          const at = yield* Clock.currentTimeMillis
          yield* liveWait(kernel, thread, at, hit)
          yield* minutes(restartMinutes)

          return at
        }),
      )

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          yield* minutes(110 - restartMinutes)
          assert.deepStrictEqual(yield* Ref.get(counts.numbers), [2], 'the second call is numbered 2, after the first')
          assert.deepStrictEqual(yield* Ref.get(counts.sentAt), [cachedAt + 108 * 60_000], 'the second call comes 54 minutes after the first')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer))

  it.effect('a restart 60 minutes after the turn sends the second call 54 minutes after the first, numbered 2', () => secondCallAfterRestart(60))

  it.effect('a restart 80 minutes after the turn still sends the second call, numbered 2, 54 minutes after the first', () => secondCallAfterRestart(80))

  it.effect('a first call that wrote more than it read ends the warming: nothing is restored after it', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          const thread = yield* armedTurn(kernel, 'turn-a')
          yield* liveWait(kernel, thread, yield* Clock.currentTimeMillis, { cachedTokens: 1_000, cacheWriteTokens: 50_000 })
          yield* minutes(60)
        }),
      )

      const counts = yield* tally
      yield* serverRun(filename, kernel =>
        Effect.gen(function* () {
          yield* restoreWith(yield* warmerOf(), kernel, countedCall(kernel, counts))
          // The live call ran at 54 minutes; its next due time is 108 and the
          // expiry 113. Wait to 110 so only the write-over-read stop can keep it silent.
          yield* minutes(50)
          assert.strictEqual(yield* sentCount(counts), 0, 'the warming stopped at that call, as the live loop does')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

/** The routing read a restored call makes first: `accounts.thread`, answered from the rows a Ref holds. */
const routingOf = defineOperation({
  id: 'accounts.thread',
  kind: 'query',
  description: 'Fixture: the accounts a thread is routed to.',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ kind: Schema.String, account: Schema.String, pinned: Schema.Boolean })) }),
})

/** The thread's rows, the number of leases taken, and no plan limit: the account seam a restored call leases from. */
const routingPlugin = (rows: Ref.Ref<ReadonlyArray<string>>, leases: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture-restored-routing',
    version: '1.0.0',
    operations: [routingOf, agentExternalAccount, agentExternalPlanCheck],
    setup: Effect.succeed([
      contribute(routingOf).impl({
        name: 'fixture',
        strength: 'normal',
        run: () => Effect.map(Ref.get(rows), accounts => ({ accounts: accounts.map((account, index) => ({ kind: `kind-${index}`, account, pinned: false })) })),
      }),
      contribute(agentExternalPlanCheck).impl({ name: 'fixture', strength: 'normal', run: () => Effect.succeed({ stop: null, nextCheckMs: 600_000 }) }),
      contribute(agentExternalAccount).impl({
        name: 'fixture',
        strength: 'normal',
        run: input =>
          Effect.andThen(
            Ref.update(leases, count => count + 1),
            Effect.succeed({ account: input.requiredAccount ?? 'account-fixture', environment: {} }),
          ),
      }),
    ]),
  })

/**
 * The shell environment a CLI starts from, as the fixture answers it: one variable naming the thread of the invocation it is
 * asked under. Without an invocation the variable names no thread, so a call that drops its invocation shows it.
 */
const shellPlugin = definePlugin({
  id: 'fixture-restored-shell',
  version: '1.0.0',
  operations: [shellEnvironment],
  setup: Effect.succeed([
    contribute(shellEnvironment).impl({
      name: 'fixture',
      strength: 'normal',
      run: () => Effect.map(CurrentInvocation, invocation => ({ env: { FIXTURE_THREAD: invocation.scope.thread ?? 'no-thread' } })),
    }),
  ]),
})

/** A spawner that records the thread variable of each command's environment, then starts nothing. */
const environmentSpawner = (seen: Ref.Ref<ReadonlyArray<string>>) =>
  ChildProcessSpawner.make(command =>
    Effect.andThen(
      Ref.update(seen, values => [
        ...values,
        ChildProcess.isStandardCommand(command) && typeof command.options.env?.FIXTURE_THREAD === 'string' ? command.options.env.FIXTURE_THREAD : 'unset',
      ]),
      Effect.die(new Error('the fixture runs no CLI')),
    ),
  )

/** A kernel on one database file with the routing seam: the restored call runs on it. */
const routedRun = <A, E, R>(
  filename: string,
  rows: Ref.Ref<ReadonlyArray<string>>,
  leases: Ref.Ref<number>,
  body: (kernel: TestKernel) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), turns(), claimPlugin(), usagePlugin, routingPlugin(rows, leases), shellPlugin])

      return yield* body(kernel)
    }),
  ).pipe(Effect.provide(sqlUsageStore), Effect.provide(SqlitePlatform.node({ filename })))

/** The kernel whose routing read fails, as a broken account store does. */
const withRoutingFailing = (kernel: TestKernel): TestKernel =>
  Object.assign(Object.create(kernel), {
    invokeEncoded: (...args: Parameters<TestKernel['invokeEncoded']>) =>
      args[0] === 'accounts.thread' ? Effect.fail(new Error('the account store cannot be read')) : kernel.invokeEncoded(...args),
  })

/** A spawner that counts each CLI launch and starts nothing: a launch is a call sent. */
const countingSpawner = (launches: Ref.Ref<number>) =>
  ChildProcessSpawner.make(() =>
    Effect.andThen(
      Ref.update(launches, count => count + 1),
      Effect.die(new Error('the fixture runs no CLI')),
    ),
  )

const launchDeps = (fileSystem: FileSystem.FileSystem): CacheWarmLaunchDeps => ({
  // An absolute path that exists: the launch names no CLI here, the counting spawner starts nothing.
  binary: '/usr/bin/true',
  args: [],
  protocol: claudeCodeProtocol,
  localLaunch: Effect.succeed(plainLaunch),
  launchPriority: null,
  keeperHome: null,
  mcpGateway: undefined,
  fileSystem,
})

describe('the restored keep-warm call follows the thread routing', () => {
  it.effect('a thread moved to another account gets no lease and no call, and its rows stay as they are', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rows = yield* Ref.make<ReadonlyArray<string>>(['account-other'])
      const leases = yield* Ref.make(0)
      const launches = yield* Ref.make(0)
      yield* routedRun(filename, rows, leases, kernel =>
        Effect.gen(function* () {
          const threadId = yield* armedTurn(kernel, 'turn-restored')
          yield* restoredCacheWarmCall({ agent, spawner: countingSpawner(launches), path, deps: Effect.succeed(launchDeps(fs)) })({
            facts: { ...factsOf(threadId, 1_000, null), runId: 'turn-restored', cwd: path.dirname(filename) },
            appended: '',
            call: 1,
          }).pipe(Effect.provideService(Kernel, kernel))
        }),
      )
      assert.strictEqual(yield* Ref.get(leases), 0, 'no lease is taken for a thread on another account')
      assert.strictEqual(yield* Ref.get(launches), 0, 'no CLI is launched')
      assert.deepStrictEqual(yield* Ref.get(rows), ['account-other'], 'the thread keeps the account it moved to')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a thread still on the facts account gets one lease and one call, and its rows stay as they are', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rows = yield* Ref.make<ReadonlyArray<string>>(['account-fixture'])
      const leases = yield* Ref.make(0)
      const launches = yield* Ref.make(0)
      yield* routedRun(filename, rows, leases, kernel =>
        Effect.gen(function* () {
          const threadId = yield* armedTurn(kernel, 'turn-restored')
          yield* restoredCacheWarmCall({ agent, spawner: countingSpawner(launches), path, deps: Effect.succeed(launchDeps(fs)) })({
            facts: { ...factsOf(threadId, 1_000, null), runId: 'turn-restored', cwd: path.dirname(filename) },
            appended: '',
            call: 1,
          }).pipe(Effect.provideService(Kernel, kernel))
        }),
      )
      assert.strictEqual(yield* Ref.get(leases), 1, 'one lease, of the facts account')
      assert.strictEqual(yield* Ref.get(launches), 1, 'one CLI launch')
      assert.deepStrictEqual(yield* Ref.get(rows), ['account-fixture'], 'the thread stays on its account')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a thread that also used another provider gets its one lease and one call', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rows = yield* Ref.make<ReadonlyArray<string>>(['account-of-another-provider', 'account-fixture'])
      const leases = yield* Ref.make(0)
      const launches = yield* Ref.make(0)
      yield* routedRun(filename, rows, leases, kernel =>
        Effect.gen(function* () {
          const threadId = yield* armedTurn(kernel, 'turn-restored')
          yield* restoredCacheWarmCall({ agent, spawner: countingSpawner(launches), path, deps: Effect.succeed(launchDeps(fs)) })({
            facts: { ...factsOf(threadId, 1_000, null), runId: 'turn-restored', cwd: path.dirname(filename) },
            appended: '',
            call: 1,
          }).pipe(Effect.provideService(Kernel, kernel))
        }),
      )
      assert.strictEqual(yield* Ref.get(leases), 1, 'one lease, of the facts account')
      assert.strictEqual(yield* Ref.get(launches), 1, 'one CLI launch')
      assert.deepStrictEqual(yield* Ref.get(rows), ['account-of-another-provider', 'account-fixture'], 'the thread stays on its account')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a failed routing read sends no call', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rows = yield* Ref.make<ReadonlyArray<string>>(['account-fixture'])
      const leases = yield* Ref.make(0)
      const launches = yield* Ref.make(0)
      yield* routedRun(filename, rows, leases, kernel =>
        Effect.gen(function* () {
          const threadId = yield* armedTurn(kernel, 'turn-restored')
          yield* restoredCacheWarmCall({ agent, spawner: countingSpawner(launches), path, deps: Effect.succeed(launchDeps(fs)) })({
            facts: { ...factsOf(threadId, 1_000, null), runId: 'turn-restored', cwd: path.dirname(filename) },
            appended: '',
            call: 1,
          }).pipe(Effect.provideService(Kernel, withRoutingFailing(kernel)))
        }),
      )
      assert.strictEqual(yield* Ref.get(leases), 0, 'no lease is taken when the routing cannot be read')
      assert.strictEqual(yield* Ref.get(launches), 0, 'no CLI is launched when the routing cannot be read')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a restored call started outside any turn runs in the shell environment of its own thread', () =>
    Effect.gen(function* () {
      const filename = yield* filenameIn
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rows = yield* Ref.make<ReadonlyArray<string>>(['account-fixture'])
      const leases = yield* Ref.make(0)
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      const threadId = yield* routedRun(filename, rows, leases, kernel =>
        Effect.gen(function* () {
          const thread = yield* armedTurn(kernel, 'turn-restored')
          yield* restoredCacheWarmCall({ agent, spawner: environmentSpawner(seen), path, deps: Effect.succeed(launchDeps(fs)) })({
            facts: { ...factsOf(thread, 1_000, null), runId: 'turn-restored', cwd: path.dirname(filename) },
            appended: '',
            call: 1,
          }).pipe(Effect.provideService(Kernel, kernel))

          return thread
        }),
      )
      assert.deepStrictEqual(yield* Ref.get(seen), [threadId], 'the CLI starts with the environment of its own thread')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
