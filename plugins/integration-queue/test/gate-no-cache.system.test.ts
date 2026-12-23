import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { projectChecksPlugin } from '@notrecode/project-checks'
import { type CheckDefinition, checksGet } from '@notrecode/project-checks/contracts'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesRevision } from '@notrecode/workspace/contracts'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { cacheGet } from '@notrecode/cache/contracts'
import { integrationsEnqueue } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { asThread, collect, database, initRepo, jj, platform, preparedThread } from './harness.ts'

/**
 * A landing gate earns its receipt without a shared cache at all, and keeps earning it when a cache accepts a request
 * and never answers: the checks run locally either way, against a real child and a real repository, so a batch never
 * depends on a store being loaded, warm or reachable.
 *
 * The kernel is built here rather than through `harness.boot` because this file loads the cache on purpose — a stalled
 * one — and `boot` owns its plugin list. Each trial boots one kernel once: no restart, no plugin loaded mid-flight, so
 * nothing but the cache's presence differs between the two.
 */

/** The identity every scratch repository gets: a fresh temporary home has no global jj config. */
const environment = {
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_ALLOW_PROTOCOL: 'file',
}

/**
 * The project's one check: it runs in the candidate tree and prints the marker the receipt carries, so the receipt is
 * evidence that a real child started on the tree the batch gate was gating. `test -f gate-marker.txt` is the tree's own
 * change: a child that ran anywhere else prints nothing.
 */
const declaredChecks: ReadonlyArray<CheckDefinition> = [{ id: 'mark', command: '/bin/sh', args: ['-c', 'test -f gate-marker.txt && printf "child-ran\\n"'] }]

/**
 * A cache that accepts a request and never answers: `cache.get` reports that it was reached, then parks on a Deferred
 * nothing completes — a shared store whose process is stuck or unreachable, from the gate's side.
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

/** Whether this trial loads a cache, and with it the Deferred that says the gate reached it. */
type CacheTrial =
  | { readonly _tag: 'absent' }
  | { readonly _tag: 'stalled'; readonly reached: Deferred.Deferred<void>; readonly answer: Deferred.Deferred<never> }

/**
 * One queue kernel for one whole trial: runs, threads, jj workspaces, the file and shell tools, project checks and the
 * queue — plus the stalled cache on the trial that has one. Booted once, never reloaded.
 */
const boot = (input: { readonly filename: string; readonly jj: string; readonly cache: CacheTrial }) =>
  Effect.gen(function* () {
    // Built for the whole trial, not around this effect: a layer provided here closes its connection when boot returns.
    const services = yield* Layer.build(SqlitePlatform.node({ filename: input.filename }))
    return yield* makeKernelWithBus([
      runsPlugin(),
      threadsPlugin,
      workspacePlugin({ command: input.jj, git: { command: 'git', environment }, environment }),
      toolsCorePlugin(),
      projectChecksPlugin({ checks: [...declaredChecks] }),
      ...(input.cache._tag === 'stalled' ? [stalledCache({ reached: input.cache.reached, answer: input.cache.answer })] : []),
      integrationQueuePlugin({ batchSize: 1 }),
    ]).pipe(Effect.provideContext(services))
  })

/** The trial's cache: none, or one that accepts the request and never answers. */
const cacheFor = (tag: CacheTrial['_tag']) =>
  tag === 'absent'
    ? Effect.succeed<CacheTrial>({ _tag: 'absent' })
    : Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const answer = yield* Deferred.make<never>()

        return { _tag: 'stalled' as const, reached, answer }
      })

/**
 * Queues one thread through a real scratch repository, waits for its entry to settle and returns the row, the receipt
 * the gate left, the candidate revision the private workspace held before the gate (what the receipt must name) and the
 * commit `main` names afterwards.
 */
const land = (input: { readonly cache: CacheTrial }) =>
  Effect.gen(function* () {
    const { root, command } = yield* initRepo
    const kernel = yield* boot({ filename: yield* database, jj: command, cache: input.cache })
    const thread = yield* preparedThread(kernel, {
      root,
      title: 'gate without a cache',
      file: 'gate-marker.txt',
      content: 'gate\n',
      message: 'adds gate-marker.txt',
    })

    const candidate = (yield* kernel.invoke(workspacesRevision, { thread: thread.id })).commitId
    const baseBefore = yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)

    const watched = yield* collect(kernel, 1)
    yield* kernel.invoke(integrationsEnqueue, { thread: thread.id }).pipe(withInvocation(asThread(thread.id)))
    const outcome = yield* Fiber.join(watched)
    const entry = [...outcome.latest.values()][0]
    const receipt = entry?.checkRunId === null || entry?.checkRunId === undefined ? null : yield* kernel.invoke(checksGet, { runId: entry.checkRunId })
    const main = yield* jj(command, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], root)

    return { entry, receipt, main, candidate, baseBefore }
  })

describe('the integration queue gate earns a receipt without a cache', () => {
  it.live(
    'with no cache plugin loaded, the gate runs a real child on the candidate tree, records its receipt and lands',
    () =>
      Effect.gen(function* () {
        const { entry, receipt, main, candidate, baseBefore } = yield* land({ cache: yield* cacheFor('absent') })

        assert.strictEqual(entry?.status, 'landed', entry?.note ?? 'the batch landed')
        assert.isNotNull(entry?.settledAt ?? null, 'the row is terminal, not parked mid-flight')
        assert.strictEqual(receipt?.status, 'passed')
        assert.deepStrictEqual(
          receipt?.results.map(result => result.checkId),
          ['mark'],
          'the declared check ran, no cache skipped it',
        )
        assert.match(receipt?.results[0]?.output ?? '', /child-ran/u, 'a real child started and printed its marker')
        assert.strictEqual(receipt?.revision ?? null, candidate, 'the receipt names the exact candidate revision the gate gated')
        assert.notStrictEqual(main, baseBefore, 'the base advanced: the batch landed')
        assert.isNull(entry?.note ?? null, 'a fresh run is not something the landing has to explain')
      }).pipe(Effect.provide(platform)),
    60_000,
  )

  it.live(
    'with a cache that never answers, the same check runs locally and lands the same way',
    () =>
      Effect.gen(function* () {
        const cache = yield* cacheFor('stalled')
        const { entry, receipt, main, candidate, baseBefore } = yield* land({ cache })

        assert.isTrue(cache._tag === 'stalled' && (yield* Deferred.isDone(cache.reached)), 'the gate reached the cache before falling back')
        assert.strictEqual(entry?.status, 'landed', entry?.note ?? 'the batch landed')
        assert.isNotNull(entry?.settledAt ?? null, 'the row is terminal despite a cache that never answered')
        assert.strictEqual(receipt?.status, 'passed')
        assert.deepStrictEqual(
          receipt?.results.map(result => result.checkId),
          ['mark'],
          'a silent cache is not a pass: the check ran',
        )
        assert.match(receipt?.results[0]?.output ?? '', /child-ran/u, 'a real child started and printed its marker')
        assert.strictEqual(receipt?.revision ?? null, candidate, 'the receipt names the exact candidate revision the gate gated')
        assert.notStrictEqual(main, baseBefore, 'the base advanced: the batch landed')
      }).pipe(Effect.provide(platform)),
    60_000,
  )
})
