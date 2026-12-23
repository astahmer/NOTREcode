import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { withDatabaseFile } from '@notrecode/kernel-test/database'
import { checksDone, checksList, checksRun, DeclaredCheck } from '@notrecode/project-checks/contracts'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { workspacesGet, workspacesStack, workspacesStackDrop, workspacesStackLand } from '@notrecode/workspace/contracts'
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { Stores } from '../../../tooling/cache/store.ts'
import { cacheGet, cachePut } from '@notrecode/cache/contracts'
import { cachePlugin } from '@notrecode/cache'
import { consultChecks, passKey } from '../src/cache-consult.ts'
import { integrationsEnqueue } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { collect } from './harness.ts'

/**
 * The batch gate's half of the shared result cache: before the gate runs the project checks on its stacked tree, it
 * asks the cache whether a machine already earned a signed pass for exactly that tree, and a pass that a key the project
 * enrols signed makes it skip the run. `checks.run` is counted through an `around` contribution, so the claim is the
 * operation the gate did not call, not a log line.
 *
 * The stack and the checks are fixtures on purpose: this is the gate's decision, and the real workspace and checks
 * plugins would spawn jj and a shell to say the same thing. The cache, its entries and their signatures are real
 * (`@notrecode/cache` over SQLite, `Stores.sign` as the writer).
 */

/** The tree the fixture stack reports: the commit a pass for this batch is keyed on. */
const stackedTree = '5ed1e5c7a1b2c3d4e5f60718293a4b5c6d7e8f90'

/** The tree of a second stack: a different batch, whose passes prove nothing about this one. */
const otherTree = '0f0e0d0c0b0a09080706050403020100f0e0d0c0'

/** When a fixture pass was earned. A fixed instant, so the note's text is stable. */
const at = '2026-11-30T09:00:00.000Z'

/** One declared check as the fixture project declares it: nothing runs it but the `checks.run` stand-in. */
const declared = (id: string): typeof DeclaredCheck.Type => ({
  id,
  label: id,
  command: '/bin/true',
  args: [],
  cwd: '.',
  timeoutMs: 60_000,
  required: true,
  paths: [],
  last: null,
})

type Machine = {
  readonly name: string
  readonly seed: string
  readonly publicKey: string
}

/** Every machine's key, generated the way `tooling/cache` generates one: the public half is what a project enrols. */
const machine = (name: string) =>
  Effect.map(Stores.generateSigner(), generated => ({ name, seed: generated.seed, publicKey: generated.publicKey }) satisfies Machine)

/** A pass written the way `tooling/cache` writes one: this project's entry document, signed over its fixed field order. */
const writePass = (kernel: KernelShape, input: { readonly tree: string; readonly checkId: string; readonly machine: Machine }) =>
  Effect.gen(function* () {
    const key = yield* passKey({ treeHash: input.tree, checkId: input.checkId })
    const signed = yield* Stores.sign({
      entry: { version: 1, key, task: input.checkId, ok: true, millis: 1_200, at, log: 'passed' },
      signer: Stores.signerFromSeed(input.machine),
    })
    yield* kernel.invoke(cachePut, { key, body: JSON.stringify(signed) })

    return key
  })

/**
 * A checks plugin whose `checks.run` is counted and passes. The counter is an `around` contribution, not an observer:
 * observers run in a detached fiber after the call, so a test that read the count at the end could beat them.
 */
const fixtureChecks = (input: { readonly ids: ReadonlyArray<string>; readonly calls: Array<string> }) =>
  definePlugin({
    id: 'fixture-declared-checks',
    version: '1.0.0',
    operations: [checksList, checksRun, checksDone],
    setup: Effect.succeed([
      contribute(checksRun).around({
        name: 'count',
        wrap: next => request => Effect.sync(() => input.calls.push('checks.run')).pipe(Effect.andThen(next(request))),
      }),
      contribute(checksList).impl({
        name: 'fixture',
        run: () => Effect.succeed({ afterTurn: 'off' as const, checks: input.ids.map(declared) }),
      }),
      contribute(checksRun).impl({
        name: 'fixture',
        run: () =>
          Effect.succeed({
            id: 'fixture-receipt',
            threadId: null,
            root: '/fixture/project',
            revision: null,
            trigger: 'manual' as const,
            by: 'fixture',
            startedAt: 0,
            durationMs: 1,
            status: 'passed' as const,
            skipped: [],
            summary: 'every declared check passed',
            results: input.ids.map(id => ({
              checkId: id,
              label: id,
              status: 'passed' as const,
              required: true,
              exitCode: 0,
              startedAt: 0,
              durationMs: 1,
              output: '',
              tests: null,
            })),
          }),
      }),
      contribute(checksDone).impl({
        name: 'fixture',
        run: () => Effect.succeed({ done: true, freshness: 'current' as const, reason: 'every declared check passed', run: null }),
      }),
    ]),
  })

/**
 * A target a stack holds: `workspaces.get` names the project to enqueue on, the stack reports `topCommit` as its tip's
 * commit, the landing advances the base, the drop is a no-op. `topCommit: ''` is a stack that reports no tree, which the
 * cache cannot be asked about.
 */
const fixtureTargets = (input: { readonly project: string; readonly topCommit: string }) =>
  definePlugin({
    id: 'fixture-land-target',
    version: '1.0.0',
    operations: [workspacesGet, workspacesStack, workspacesStackLand, workspacesStackDrop],
    setup: Effect.succeed([
      contribute(workspacesGet).impl({
        name: 'fixture',
        run: request =>
          Effect.succeed({
            thread: request.thread,
            project: input.project,
            name: 'thread-one',
            path: `${input.project}-thread-one`,
            base: 'main',
            vcs: 'jj' as const,
            createdAt: 0,
            repos: [],
          }),
      }),
      contribute(workspacesStack).impl({
        name: 'fixture',
        run: request =>
          Effect.succeed({
            project: input.project,
            base: 'main',
            baseCommit: 'ba5eba11',
            bookmark: request.bookmark,
            topCommit: input.topCommit,
            topChangeId: input.topCommit === '' ? null : 'change-top',
            units: request.units.map((unit, position) => ({
              thread: unit.thread,
              changeId: `change-${position + 1}`,
              commitId: input.topCommit,
              revisions: [],
              conflicts: [],
              upToDate: false,
            })),
          }),
      }),
      contribute(workspacesStackLand).impl({
        name: 'fixture',
        run: () =>
          Effect.succeed({
            base: 'main',
            baseCommit: 'ba5eba11',
            landedCommit: input.topCommit === '' ? 'ba5eba11' : input.topCommit,
            baseAdvanced: true,
            baseMoved: false,
            pushed: false,
            pushNote: null,
          }),
      }),
      contribute(workspacesStackDrop).impl({
        name: 'fixture',
        run: request => Effect.succeed({ bookmark: request.bookmark, dropped: true }),
      }),
    ]),
  })

/** The kernel one batch run needs here: runs, the shared cache, a target that stacks, checks that pass, and the queue. */
const boot = (input: { readonly project: string; readonly topCommit: string; readonly ids: ReadonlyArray<string>; readonly calls: Array<string> }) =>
  makeKernel([
    runsPlugin(),
    cachePlugin(),
    fixtureTargets({ project: input.project, topCommit: input.topCommit }),
    fixtureChecks({ ids: input.ids, calls: input.calls }),
    integrationQueuePlugin({ batchSize: 1 }),
  ])

/** The project the batch lands into: a directory that enrols `keys`, and nothing else. */
const projectWith = (keys: ReadonlyArray<Machine>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-gate-cache-' })
    yield* fs.makeDirectory(path.join(project, 'tooling/cache'), { recursive: true })
    yield* fs.writeFileString(
      path.join(project, 'tooling/cache/trusted-keys.json'),
      JSON.stringify({ keys: keys.map(key => ({ name: key.name, publicKey: key.publicKey })) }),
    )

    return project
  })

/** The real signing and hashing layers: this suite never stubs a signature. */
const crypto = Layer.mergeAll(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)), Digest.layerWebCrypto)

/**
 * A cache that accepts a request and never answers: its `cache.get` says it was reached, then parks on a Deferred nothing
 * completes. A real contribution to the real operation, not a stubbed gate — what a shared store whose process is stuck
 * or unreachable looks like from the gate's side.
 */
const stalledCache = (input: { readonly reached: Deferred.Deferred<void>; readonly answer: Deferred.Deferred<never> }) =>
  definePlugin({
    id: 'fixture-stalled-cache',
    version: '1.0.0',
    operations: [cacheGet],
    setup: Effect.succeed([
      contribute(cacheGet).impl({
        name: 'stalled',
        run: () => Deferred.succeed(input.reached, void 0).pipe(Effect.andThen(Deferred.await(input.answer))),
      }),
    ]),
  })

/** The consulting side of one stalled lookup: one kernel whose only cache answers nothing, and the keys it may trust. */
const stalled = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>()
  const answer = yield* Deferred.make<never>()
  const kernel = yield* makeKernel([stalledCache({ reached, answer })])

  return { kernel, reached }
})

/**
 * Queues the fixture thread through `integrations.enqueue` and waits for the one entry to settle: the collector starts
 * first, so an entry that settles before it subscribes is still reported.
 */
const enqueued = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const fiber = yield* collect(kernel, 1)
    yield* kernel.invoke(integrationsEnqueue, { thread: 'thread-one' }).pipe(withInvocation(human('alice', { correlationId: 'test' })))
    const watched = yield* Fiber.join(fiber)

    return [...watched.latest.values()][0]
  })

describe('the integration queue consults the shared cache before a gate', () => {
  it.effect('a signed pass for the batch’s tree skips the checks run and the landed entry says where it came from', () =>
    withDatabaseFile('integration-queue-gate-cache.db', filename =>
      Effect.gen(function* () {
        const m1 = yield* machine('m1')
        const project = yield* projectWith([m1])
        const calls: Array<string> = []
        const kernel = yield* boot({ project, topCommit: stackedTree, ids: ['typecheck', 'lint'], calls })
        yield* writePass(kernel, { tree: stackedTree, checkId: 'typecheck', machine: m1 })
        yield* writePass(kernel, { tree: stackedTree, checkId: 'lint', machine: m1 })

        const entry = yield* enqueued(kernel)
        assert.deepStrictEqual(calls, [], 'a pass a trusted key signed for this tree means the gate runs nothing')
        assert.strictEqual(entry?.status, 'landed', entry?.note ?? 'the batch landed')
        assert.strictEqual(entry?.note, 'cached from m1', 'the entry says which machine proved the tree')
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename }), crypto))),
    ),
  )

  it.effect('a pass for another tree, or one a key this project does not enrol signed, runs the checks', () =>
    withDatabaseFile('integration-queue-gate-cache-miss.db', filename =>
      Effect.gen(function* () {
        const enrolled = yield* machine('m1')
        const stranger = yield* machine('stranger')
        const project = yield* projectWith([enrolled])
        const calls: Array<string> = []
        const kernel = yield* boot({ project, topCommit: stackedTree, ids: ['typecheck'], calls })
        yield* writePass(kernel, { tree: otherTree, checkId: 'typecheck', machine: enrolled })
        yield* writePass(kernel, { tree: stackedTree, checkId: 'typecheck', machine: stranger })

        const entry = yield* enqueued(kernel)
        assert.deepStrictEqual(calls, ['checks.run'], 'only a pass for this tree, from a key this project enrols, skips the run')
        assert.strictEqual(entry?.status, 'landed', entry?.note ?? 'the batch landed')
        assert.isNull(entry?.note ?? null, 'a fresh check run is not something the landing has to explain')
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename }), crypto))),
    ),
  )

  it.effect('a pass that covers only some of the gate’s checks runs them all', () =>
    withDatabaseFile('integration-queue-gate-cache-partial.db', filename =>
      Effect.gen(function* () {
        const m1 = yield* machine('m1')
        const project = yield* projectWith([m1])
        const calls: Array<string> = []
        const kernel = yield* boot({ project, topCommit: stackedTree, ids: ['typecheck', 'lint'], calls })
        yield* writePass(kernel, { tree: stackedTree, checkId: 'typecheck', machine: m1 })

        const entry = yield* enqueued(kernel)
        assert.deepStrictEqual(calls, ['checks.run'], 'a lint nobody proved for this tree is not skipped because typecheck was')
        assert.strictEqual(entry?.status, 'landed', entry?.note ?? 'the batch landed')
        assert.isNull(entry?.note ?? null, 'a landing proved by its own run claims no cache')
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename }), crypto))),
    ),
  )

  it.effect('a stack that reports no tree falls through to the checks run instead of refusing to land', () =>
    withDatabaseFile('integration-queue-gate-cache-untreeable.db', filename =>
      Effect.gen(function* () {
        const m1 = yield* machine('m1')
        const project = yield* projectWith([m1])
        const calls: Array<string> = []
        const kernel = yield* boot({ project, topCommit: '', ids: ['typecheck'], calls })

        const entry = yield* enqueued(kernel)
        assert.deepStrictEqual(calls, ['checks.run'], 'a tree the cache cannot be asked about never skips a check')
        assert.strictEqual(entry?.status, 'landed', entry?.note ?? 'the batch landed')
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename }), crypto))),
    ),
  )

  it.effect('a cache that accepts a request and never answers returns every check to run after one bounded wait', () =>
    Effect.gen(function* () {
      const { kernel, reached } = yield* stalled
      const m1 = yield* machine('m1')
      const checks = ['typecheck', 'lint', 'test']
      const fiber = yield* consultChecks({ kernel, treeHash: stackedTree, checks, trusted: [{ name: m1.name, publicKey: m1.publicKey }] }).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(reached)
      yield* TestClock.adjust('2 seconds')
      const consulted = yield* Fiber.join(fiber)
      assert.deepStrictEqual(consulted.run, checks, 'a cache nobody heard from never skips a check')
      assert.deepStrictEqual(consulted.cached, [], 'a lookup that never answered proves no pass')
      assert.isNull(consulted.note, 'nothing came from the cache, so there is no note to carry')
      assert.match(consulted.trouble ?? '', /did not answer within/u, 'the one reason the queue logs names the wait, not each check')
    }).pipe(Effect.provide(crypto)),
  )

  it.effect('an interruption of the consultation is not reported as a cache lookup timeout', () =>
    Effect.gen(function* () {
      const { kernel, reached } = yield* stalled
      const m1 = yield* machine('m1')
      const fiber = yield* consultChecks({ kernel, treeHash: stackedTree, checks: ['typecheck'], trusted: [{ name: m1.name, publicKey: m1.publicKey }] }).pipe(
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(reached)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      assert.isTrue(Exit.hasInterrupts(exit), 'a cancelled gate stops: a stuck cache never turns a cancel into an answer')
      yield* TestClock.adjust('2 seconds')
      const interrupted = yield* Fiber.await(fiber)
      assert.isTrue(Exit.hasInterrupts(interrupted), 'the budget expiring after the cancel changes nothing')
    }).pipe(Effect.provide(crypto)),
  )
})
