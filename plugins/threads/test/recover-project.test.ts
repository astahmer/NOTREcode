import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { human } from '@notrecode/kernel-test/invocation'
import { Deferred, Effect, Fiber, FileSystem, Layer } from 'effect'
import type { SqlClient } from 'effect/sql'
import { crashPoints, linesPlugin, platform, scratch } from '@notrecode/runs-test/fixtures'
import { recoverRuns, runsGet, runsPlugin, runsStart } from '@notrecode/runs'

type Services = FileSystem.FileSystem | SqlClient.SqlClient

/** The project a call acts on: what the daemon's token and the CLI's local invocation carry. */
const inProject = (project: string) => withInvocation(human('local', { scope: { project }, correlationId: `test:${project}` }))

/** One runtime lifetime: its own kernel and SQLite connection on the shared journal, like a project runtime in the daemon. */
const runtime = (options: { readonly db: string; readonly plugins?: ReadonlyArray<Plugin<Services>> }) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename: options.db }))
    const plugins = [runsPlugin(), linesPlugin(), threadsPlugin, ...(options.plugins ?? [])]
    return yield* makeKernelWithBus(plugins).pipe(Effect.provideContext(context))
  })

/** A crash point that reports its pause once: interrupting the drive there leaves the run `running`. */
const holdAt = (line: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()

    const plugin = crashPoints({
      emit: event => (event.type === 'paused' && event.key === line ? Deferred.succeed(reached, undefined) : Effect.void),
      pauseBefore: line,
    })
    return { plugin, reached: Deferred.await(reached) }
  })

/** The same plugin id and version, never pausing: the next lifetime's pin identity matches the crashed one. */
const idle = crashPoints({ emit: () => Effect.void, pauseBefore: 'none' })

/** Starts the run (in `project` when given, else with no project scope), waits for the crash point, then kills its drive. */
const strand = (options: {
  readonly kernel: KernelShape
  readonly project?: string
  readonly file: string
  readonly threadId?: string
  readonly reached: Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const base = {
      kind: 'fixture.lines',
      input: { path: options.file, lines: ['A', 'B'] },
      runId: 'run-1',
    }
    const input = options.threadId === undefined ? base : { ...base, threadId: options.threadId }
    const start = options.kernel.invoke(runsStart, input)
    const driving = yield* Effect.forkChild(options.project === undefined ? start : start.pipe(inProject(options.project)))
    yield* options.reached
    yield* Fiber.interrupt(driving)
  })

const recover = (kernel: KernelShape, project: string) => recoverRuns().pipe(Effect.provideService(Kernel, kernel), inProject(project))

describe('runs.recover scoped to one project', () => {
  it.live(
    "a stranded run of another project is not resumed by this project's runtime",
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const held = yield* holdAt('B')
        const pa = yield* runtime({ db, plugins: [held.plugin] })
        yield* strand({ kernel: pa, project: '/pa', file, reached: held.reached })

        // The runtime of /pb recovers the same home journal: the run of /pa is not its work, so it stays `running`.
        const pb = yield* runtime({ db, plugins: [idle] })
        assert.deepStrictEqual((yield* recover(pb, '/pb')).resumed, [])
        assert.strictEqual((yield* pb.invoke(runsGet, { runId: 'run-1' })).state, 'running')

        // Its own project's runtime resumes it.
        assert.deepStrictEqual(
          (yield* recover(pb, '/pa')).resumed.map(run => run.state),
          ['completed'],
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Boots two kernels, each migrating the threads and runs schemas on the same journal.
    20_000,
  )

  it.live(
    "a run from before the project column resumes in its thread's project",
    () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        // A thread records an absolute project path that must exist on the machine recording it: use real directories.
        const fs = yield* FileSystem.FileSystem
        const pa = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recover-pa-' })
        const pb = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recover-pb-' })
        const held = yield* holdAt('B')
        const first = yield* runtime({ db, plugins: [held.plugin] })
        const thread = yield* first.invoke(threadsCreate, { title: 'legacy', project: pa })
        // No project scope: this run records no project, the way every run did before the column existed.
        yield* strand({ kernel: first, file, threadId: thread.id, reached: held.reached })

        const next = yield* runtime({ db, plugins: [idle] })
        // Another project cannot claim it: the thread says `pa`, so the run stays parked and the report names it.
        const wrong = yield* recover(next, pb)
        assert.deepStrictEqual(wrong.resumed, [])
        assert.deepStrictEqual(
          wrong.parked.map(entry => [entry.runId, entry.project]),
          [['run-1', pa]],
        )
        assert.include(wrong.parked[0]?.hint ?? '', pa)
        assert.strictEqual((yield* next.invoke(runsGet, { runId: 'run-1' })).state, 'running')

        // `pa` adopts it through the thread and resumes it.
        const own = yield* recover(next, pa)
        assert.deepStrictEqual(
          own.resumed.map(run => run.state),
          ['completed'],
        )
        assert.deepStrictEqual(own.parked, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Boots two kernels, each migrating the threads and runs schemas on the same journal.
    20_000,
  )
})
