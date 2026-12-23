import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { threadsList } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, Effect, FileSystem, Option, Path, Schedule, SubscriptionRef } from 'effect'
import { makeProjectRuntimes } from '../src/shared-server/projects.ts'
import { makeSessionRegistry } from '../src/shared-server/sessions.ts'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

const token = 'scratch-token'

/** The project a call acts on: what the daemon's token and the CLI's local invocation carry. */
const inProject = (project: string) => withInvocation(human('local', { scope: { project }, correlationId: `test:${project}` }))

/** The daemon's project registry, over a scratch home: nothing here reaches the live installation. */
const makeRuntimes = (dirs: Scratch) =>
  Effect.gen(function* () {
    const sessions = yield* makeSessionRegistry
    const draining = yield* SubscriptionRef.make(false)
    return yield* makeProjectRuntimes({
      pid: 4242,
      build: 'test-build',
      token,
      maxProjects: 4,
      projectIdleMs: 60_000,
      graceMs: 1_000,
      draining,
      sessions,
      home: dirs.home,
      scriptedModelFile: undefined,
      drain: Effect.void,
    })
  })

/** An installation config the runtime refuses to boot: an unknown key is an error, not something it ignores. */
const breakConfig = (dirs: Scratch) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), '{ "notASetting": true }')
  })

/** A read that answers only while the entry's own runtime (its SQLite) is live: the request each case issues. */
const listThreads = (kernel: KernelShape, project: string) => kernel.invoke(threadsList, {}).pipe(inProject(project))

describe('shared server reload', () => {
  it.live(
    'a request in flight when a reload starts keeps being served, and the next attach gets the entry booted by the reload',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // What a project runtime boots with: the scratch installation, never this machine's.
        const installation = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } }))
        yield* Effect.gen(function* () {
          const runtimes = yield* makeRuntimes(dirs)
          // An attached terminal: it holds this entry's app for as long as its connection lives.
          const first = yield* runtimes.acquire(dirs.project)
          yield* runtimes.release(first)
          const handle = yield* runtimes.acquire(dirs.project)
          assert.isFalse(yield* Deferred.isDone(handle.drained), 'a reused live entry has not drained')
          const before = yield* listThreads(handle.kernel, dirs.project)
          assert.deepStrictEqual(before.threads, [], 'the entry serves before the reload')

          yield* runtimes.reload(dirs.project, { now: true })

          const served = yield* listThreads(handle.kernel, dirs.project)
          assert.deepStrictEqual(served.threads, [], 'the request that was in flight when the reload started is answered, never refused')
          yield* runtimes.release(handle)

          const next = yield* runtimes.acquire(dirs.project)
          assert.notStrictEqual(next.kernel, handle.kernel, 'a new attach gets the entry booted by the reload')
          yield* runtimes.release(next)

          // Not leaked: once its last request ended the retired entry closes, its storage with it.
          const closed = yield* Effect.gen(function* () {
            const attempt = yield* Effect.result(listThreads(handle.kernel, dirs.project))

            return attempt._tag === 'Failure'
          }).pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: isClosed => isClosed }), Effect.timeoutOption('5 seconds'))
          assert.isTrue(Option.isSome(closed), 'the retired entry closes once its last request ends')
        }).pipe(Effect.provide(installation))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots two project runtimes (~1.5 s each) on a scratch home.
    60_000,
  )

  it.live(
    'a configuration that no longer boots keeps the running entry serving and says what to fix',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const installation = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } }))
        yield* Effect.gen(function* () {
          const runtimes = yield* makeRuntimes(dirs)
          const handle = yield* runtimes.acquire(dirs.project)
          yield* breakConfig(dirs)

          const refused = yield* Effect.flip(runtimes.reload(dirs.project, { now: true }))
          assert.strictEqual(refused.reason, 'boot-failed', 'the reload reports the configuration error')

          const served = yield* listThreads(handle.kernel, dirs.project)
          assert.deepStrictEqual(served.threads, [], 'the entry that was serving before the reload still serves it')
          yield* runtimes.release(handle)
        }).pipe(Effect.provide(installation))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots one project runtime (~1.5 s) on a scratch home; the second boot fails on the broken config.
    60_000,
  )
})
