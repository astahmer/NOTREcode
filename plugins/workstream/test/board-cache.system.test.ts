import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Path, Stream } from 'effect'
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
          const cold = yield* measured(kernel.invoke(workstreamBoard, input))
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
})
