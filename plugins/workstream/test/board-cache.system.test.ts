import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { workstreamBoard } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * The board reads every `Work-` commit trunk ever held, one `jj log` per call: 31 KB on a 160-commit fixture, more on a
 * checkout that has lived longer, while the board only changes when a commit lands. `board-cache.ts` remembers the trunk
 * commit a read was up to date at and answers from the cache until trunk moves. These tests prove the two properties that
 * make it a cache and not a second answer: the same rows, and far fewer bytes once it is warm.
 */

/** What jj printed while a read ran: the cost a cached read must take out. */
const printed = { spawns: 0, bytes: 0 }

const countingSpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, real => ({
    ...real,
    spawn: command =>
      Effect.map(real.spawn(command), handle => {
        printed.spawns++
        return { ...handle, stdout: handle.stdout.pipe(Stream.tap(chunk => Effect.sync(() => (printed.bytes += chunk.length)))) }
      }),
  })),
).pipe(Layer.provide(NodeServices.layer))

const measured = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    printed.spawns = 0
    printed.bytes = 0
    const value = yield* effect

    return { value, spawns: printed.spawns, bytes: printed.bytes }
  })

/** The window's start: after the fixture's dated commits, so the windowed part is empty and the test measures the walk. */
const windowStart = 1_795_000_000_000

const boardItem = (index: number) => `- [ ] board item number ${String(index)} ^bbbb${String(index).padStart(4, '0')}`

const scratchRepository = (commits = 24) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped()
    const config = path.join(root, '..', `${path.basename(root)}-jj.toml`)
    yield* fs.writeFileString(config, 'user.name = "Ada"\nuser.email = "ada@example.invalid"\n')
    const jj = (...args: ReadonlyArray<string>) => jjAt(undefined, ...args)
    // A fixture commit is dated before the board's window on purpose: the windowed `Changelog:` part is bounded by time,
    // and a test that keeps its history inside the window would measure that part instead of the trunk walk.
    const jjAt = (timestamp: string | undefined, ...args: ReadonlyArray<string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make('jj', args, {
              cwd: root,
              stdin: 'ignore',
              env: timestamp === undefined ? { JJ_CONFIG: config } : { JJ_CONFIG: config, JJ_TIMESTAMP: timestamp },
              extendEnv: true,
            }),
          )
          const [stdout, stderr] = yield* Effect.all(
            [Stream.decodeText(handle.stdout).pipe(Stream.mkString), Stream.decodeText(handle.stderr).pipe(Stream.mkString)],
            { concurrency: 2 },
          )
          assert.strictEqual(Number(yield* handle.exitCode), 0, `jj ${args.join(' ')}: ${stderr}`)

          return stdout.trim()
        }),
      )
    const board = (lines: ReadonlyArray<string>) =>
      Effect.flatMap(fs.makeDirectory(path.join(root, 'plans'), { recursive: true }), () =>
        fs.writeFileString(path.join(root, 'plans', 'board.md'), ['---', 'work: workstream', 'id: ws000001', '---', '# The board', ...lines].join('\n')),
      )
    yield* jj('git', 'init')
    // The plugin's own jj reads the repository's config, not this test's: trunk() is `main` there, as on a fork with no remote.
    yield* jj('config', 'set', '--repo', 'revset-aliases."trunk()"', 'main')
    const past = '2026-11-01T00:00:00Z'
    yield* board([boardItem(0)])
    yield* jjAt(past, 'commit', '-m', 'docs: seed the board')
    for (let index = 1; index <= commits; index += 1) {
      yield* board([boardItem(index), `- [x] landed item ${String(index)} ^cccc${String(index).padStart(4, '0')}`])
      yield* jjAt(past, 'commit', '-m', `feat(board): item ${String(index)}\n\nWork-w${String(index % 4)}-board\nChangelog: board item ${String(index)}`)
    }
    yield* jj('bookmark', 'set', 'main', '-r', '@-')

    return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db'), jj, jjAt, board }
  })

/** The board's own answer, as its contract declares it: a row's fields type-check against the schema. */
type BoardView = typeof workstreamBoard.output.Type
/** The rows a person reads, without the fields that follow the wall clock (a live item's `at`, the groups' counts). */
const rowsOf = (board: BoardView) => board.rows.map(row => ({ id: row.id, kind: row.kind, stage: row.stage, commits: row.commits?.map(commit => commit.id) }))

describe('the board reads its trunk revisions incrementally', () => {
  it.effect(
    'a second read answers the same rows while asking jj only for what follows the call',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        const database = SqlitePlatform.node({ filename: scratch.database })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const input = { roots: [scratch.root], since: windowStart }
          const first = yield* measured(kernel.invoke(workstreamBoard, input))
          const second = yield* measured(kernel.invoke(workstreamBoard, input))
          assert.deepStrictEqual(rowsOf(second.value), rowsOf(first.value), 'the cached read answers what the full one did')
          assert.isAbove(first.bytes, 2_000, 'the first read walks the trunk history')
          assert.isBelow(second.bytes, Math.ceil(first.bytes / 2), `a warm read skips the walk (${String(second.bytes)} vs ${String(first.bytes)} bytes)`)
          // Land one more commit that names work: the trunk head moves, so that read pays one full walk (exactly what every
          // read paid before the cache) and remembers the new head; the read after it is cheap again.
          yield* scratch.board([`- [ ] new item ^dddd0001`])
          yield* scratch.jj('commit', '-m', 'feat(board): newest item\n\nWork-w1-board\nChangelog: new item')
          yield* scratch.jj('bookmark', 'set', 'main', '-r', '@-')
          const third = yield* measured(kernel.invoke(workstreamBoard, input))
          assert.isTrue(
            rowsOf(third.value).some(row => row.id === 'dddd0001'),
            'the commit that landed since the cached head is on the board',
          )
          const fourth = yield* measured(kernel.invoke(workstreamBoard, input))
          assert.deepStrictEqual(rowsOf(fourth.value), rowsOf(third.value))
          assert.isBelow(fourth.bytes, Math.ceil(first.bytes / 2), 'the walk is paid once per landing, not per read')
        }).pipe(Effect.provide(database))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'two projects that keep their plans in the same folder each keep their own rows',
    () =>
      Effect.gen(function* () {
        const first = yield* scratchRepository()
        const second = yield* scratchRepository(12)
        const database = SqlitePlatform.node({ filename: first.database })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const input = { roots: [first.root, second.root], since: windowStart }
          const cold = yield* measured(kernel.invoke(workstreamBoard, input))
          const sql = yield* SqlClient.SqlClient
          const kept = sql`SELECT COUNT(*) AS kept FROM workstream_board_revisions`
          assert.deepStrictEqual(yield* kept, [{ kept: 36 }], 'the rows of both histories are kept')
          const warm = yield* measured(kernel.invoke(workstreamBoard, input))
          assert.deepStrictEqual(rowsOf(warm.value), rowsOf(cold.value))
          assert.isBelow(warm.bytes, Math.ceil(cold.bytes / 2), `a warm read skips both walks (${String(warm.bytes)} vs ${String(cold.bytes)} bytes)`)
        }).pipe(Effect.provide(database))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'two reads whose windows start a second apart answer the same held rows, and the second starts no jj read of commits',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          // A panel sends `since` = now minus its window at each call: the two calls differ, the repository did not move.
          const first = yield* measured(kernel.invoke(workstreamBoard, { roots: [scratch.root], since: windowStart, waitMs: 30_000 }))
          const second = yield* measured(kernel.invoke(workstreamBoard, { roots: [scratch.root], since: windowStart + 1000, waitMs: 30_000 }))
          assert.isAbove(first.spawns, 0, 'the first read walks jj')
          assert.strictEqual(second.spawns, 0, 'the held answer covers the later window, so jj is not asked again')
          assert.deepStrictEqual(rowsOf(second.value), rowsOf(first.value))
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'a short process (the CLI, which ends after its answer) waits for the refresh of a move, so its answer is current without waitMs',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const short = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(HostLifetime, { submitOnly: true }))
          // The plan holds the item the commit will mark built; a commit alone names no row.
          yield* scratch.board([boardItem(0), '- [ ] a queued item ^dddd0003'])
          const input = { roots: [scratch.root], since: windowStart, changelog: false }
          yield* short(kernel.invoke(workstreamBoard, input))
          // Work recorded in a second workspace moves the shared heads; the short call asks for no waitMs at all.
          const second = path.join(yield* fs.makeTempDirectoryScoped(), 'second')
          yield* scratch.jj('workspace', 'add', second)
          yield* scratch.jj('--repository', second, 'commit', '-m', 'feat(board): from a short process\n\nWork-Item: dddd0003')
          const moved = yield* measured(short(kernel.invoke(workstreamBoard, input)))
          assert.isAbove(moved.spawns, 0, 'the repository moved')
          assert.strictEqual(moved.value.rows.find(row => row.id === 'dddd0003')?.stage, 'built')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'a read without the changelog answers the same rows, and jj prints none of the window',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        yield* Effect.gen(function* () {
          // The window holds every fixture commit, so a read that still walked it would print them all.
          const input = { roots: [scratch.root], since: 0, waitMs: 30_000 }
          const full = yield* measured(makeKernel([workstreamPlugin()]).pipe(Effect.flatMap(kernel => kernel.invoke(workstreamBoard, input))))
          // A new kernel holds nothing in memory, so the narrow read walks jj too: both bytes are jj's output.
          const narrow = yield* measured(
            makeKernel([workstreamPlugin()]).pipe(Effect.flatMap(kernel => kernel.invoke(workstreamBoard, { ...input, changelog: false }))),
          )
          assert.isAbove(full.value.changelog.length, 0)
          assert.deepStrictEqual(narrow.value.changelog, [])
          assert.deepStrictEqual(narrow.value.rows, full.value.rows)
          assert.isBelow(narrow.bytes, Math.ceil(full.bytes / 2), `${String(narrow.bytes)} vs ${String(full.bytes)} bytes`)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'a read of a repository that did not move starts no jj, and every recorded change is seen at once',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const read = measured(kernel.invoke(workstreamBoard, { roots: [scratch.root], since: windowStart, changelog: false }))
          const built = (board: BoardView, id: string) => board.rows.find(row => row.id === id)?.stage
          yield* read
          const settled = yield* read
          const again = yield* read
          assert.strictEqual(again.spawns, 0, 'nothing moved, so jj has nothing new to say')
          assert.deepStrictEqual(again.value.rows, settled.value.rows)

          // An edit jj has not recorded: the work files are read from disk, so the board has it, still without jj.
          yield* scratch.board([boardItem(0), '- [ ] an unrecorded item ^dddd0002'])
          const edited = yield* read
          assert.isTrue(edited.value.rows.some(row => row.id === 'dddd0002'))
          assert.strictEqual(edited.spawns, 0)

          // Work recorded in a second workspace of the repository, off trunk: its operation moves the shared heads.
          const second = path.join(yield* fs.makeTempDirectoryScoped(), 'second')
          yield* scratch.jj('workspace', 'add', second)
          yield* scratch.jj('--repository', second, 'commit', '-m', 'feat(board): from the second workspace\n\nWork-Item: dddd0002')
          // A call that asks for current commits waits for the refresh that followed the move.
          const moved = yield* measured(kernel.invoke(workstreamBoard, { roots: [scratch.root], since: windowStart, changelog: false, waitMs: 30_000 }))
          assert.isAbove(moved.spawns, 0, 'the repository moved')
          assert.strictEqual(built(moved.value, 'dddd0002'), 'built')
          assert.strictEqual((yield* read).spawns, 0)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'a Git commit jj has not imported changes neither the kept answer nor a fresh one',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository(2)
        const git = (...args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const code = yield* spawner.exitCode(ChildProcess.make('git', args, { cwd: scratch.root, stdin: 'ignore' }))
            assert.strictEqual(Number(code), 0, `git ${args.join(' ')}`)
          })
        yield* scratch.jj('git', 'colocation', 'enable')
        const input = { roots: [scratch.root], since: windowStart, changelog: false }
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          yield* kernel.invoke(workstreamBoard, input)
          yield* git(
            '-c',
            'user.name=Ada',
            '-c',
            'user.email=ada@example.invalid',
            'commit',
            '--allow-empty',
            '-m',
            'feat(board): by git\n\nWork-Item: bbbb0002',
          )
          const kept = yield* kernel.invoke(workstreamBoard, input)
          // A kernel that never read this repository asks jj itself.
          const fresh = yield* Effect.flatMap(makeKernel([workstreamPlugin()]), other => other.invoke(workstreamBoard, input))
          assert.deepStrictEqual(rowsOf(kept), rowsOf(fresh))
          yield* scratch.jj('git', 'import')
          const imported = yield* kernel.invoke(workstreamBoard, { ...input, waitMs: 30_000 })
          assert.strictEqual(imported.rows.find(row => row.id === 'bbbb0002')?.stage, 'built', 'seen as soon as jj has it')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect(
    'a cache this installation no longer has costs a full read, never a wrong one',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        const database = SqlitePlatform.node({ filename: scratch.database })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const input = { roots: [scratch.root], since: windowStart }
          const first = yield* measured(kernel.invoke(workstreamBoard, input))
          const warm = yield* measured(kernel.invoke(workstreamBoard, input))
          assert.isBelow(warm.bytes, first.bytes)
          // Drop the cache the way a rebuilt home would: the next read falls back to the whole walk and answers the same.
          const tables = yield* SqlClient.SqlClient
          yield* tables`DELETE FROM workstream_board_revisions`.pipe(Effect.asVoid)
          yield* tables`DELETE FROM workstream_board_heads`.pipe(Effect.asVoid)
          // A rebuilt home is a new process: its kernel holds nothing in memory either.
          const rebuilt = yield* makeKernel([workstreamPlugin()])
          const cold = yield* measured(rebuilt.invoke(workstreamBoard, input))
          assert.deepStrictEqual(rowsOf(cold.value), rowsOf(first.value))
          assert.isAbove(cold.bytes, Math.ceil(first.bytes / 2), 'with no cache the read walks the history again')
        }).pipe(Effect.provide(database))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, countingSpawner))),
    60_000,
  )

  it.effect(
    'dates each row by the trunk commit that last wrote its line',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository(1)
        yield* scratch.board([boardItem(1), '- [ ] Show a time on every row ^aaaa0001 state:landed seen:#1 owner:agent'])
        yield* scratch.jjAt('2026-11-20T10:00:00Z', 'commit', '-m', 'docs: capture an ask')
        yield* scratch.jj('bookmark', 'set', 'main', '-r', '@-')
        yield* scratch.board([boardItem(1), '- [ ] Show a time on every row ^aaaa0001 state:answered seen:#1 owner:agent'])
        const database = SqlitePlatform.node({ filename: scratch.database })
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const board = yield* kernel.invoke(workstreamBoard, { roots: [scratch.root], since: windowStart })
          const writtenAt = (id: string) => board.rows.find(row => row.id === id)?.writtenAt
          assert.strictEqual(writtenAt('aaaa0001'), Date.parse('2026-11-20T10:00:00Z'), 'the ask line was written by the last commit')
          assert.strictEqual(writtenAt('bbbb0001'), Date.parse('2026-11-01T00:00:00Z'), 'the item line kept its first commit')
        }).pipe(Effect.provide(database))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect(
    'after a restart the board answers from its kept rows at once while jj is silent, and a plan edit shows',
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        const input = { roots: [scratch.root], since: windowStart, changelog: false }
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          yield* kernel.invoke(workstreamBoard, input)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
        yield* scratch.board([boardItem(0), '- [ ] edited while jj is silent ^dddd0004'])
        const reached = yield* Deferred.make<void>()
        const restarted = yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          return yield* Effect.timeout(kernel.invoke(workstreamBoard, input), Duration.seconds(15))
        }).pipe(Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: scratch.database }), silentJj(reached))))

        assert.isTrue(
          restarted.rows.some(row => row.id === 'dddd0004'),
          'the plan edit shows although jj answers nothing',
        )
        assert.isTrue(
          restarted.projects.some(project => project.commits === 'behind'),
          'the kept commits are behind, not current',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  // Live clock: under TestClock the board's one-second wait and the timeout below never fire while jj is silent.
  it.live(
    "a plan edit made during the first read's wait shows in the answer, and jj still answers nothing",
    () =>
      Effect.gen(function* () {
        const scratch = yield* scratchRepository()
        const reached = yield* Deferred.make<void>()
        const input = { roots: [scratch.root], since: windowStart, changelog: false }
        const answer = yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([workstreamPlugin()])
          const waiting = yield* Effect.forkChild(Effect.timeout(kernel.invoke(workstreamBoard, input), Duration.seconds(15)))
          // The first read has started jj and is waiting for it: the edit lands during that wait.
          yield* Deferred.await(reached)
          yield* scratch.board([boardItem(0), '- [ ] added during the wait ^dddd0005'])

          return yield* Fiber.join(waiting)
        }).pipe(Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename: scratch.database }), silentJj(reached))))

        assert.isTrue(
          answer.rows.some(row => row.id === 'dddd0005'),
          'the edit is in the answer that waited',
        )
        assert.isTrue(
          answer.projects.some(project => project.commits === 'unread'),
          'nothing was read from jj',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})

/** A spawner that starts no process: each spawn tells `reached` and then never answers, as a jj that is slow or hung does. */
function silentJj(reached: Deferred.Deferred<void>) {
  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, real => ({
      ...real,
      spawn: () => Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
    })),
  ).pipe(Layer.provide(NodeServices.layer))
}
