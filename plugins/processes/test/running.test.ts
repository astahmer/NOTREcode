import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { emptyFacts, threadsFacts } from '@notrecode/threads/facts'
import { Deferred, Effect, Fiber, FileSystem, Path, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { type Process, processOperations, processesList, processesLogs, processesRunning } from '../src/contracts.ts'
import { makeSpawnGuard } from '../src/guard.ts'
import { heldTable } from '../src/held-table.ts'
import { processContributions } from '../src/processes.ts'
import { processPaths } from '../src/protocol.ts'
import { countRunning } from '../src/running.ts'
import type { SupervisorClient } from '../src/supervisor/client.ts'
import { threadFactsContribution } from '../src/thread-facts.ts'

const record = (name: string, fields: Partial<Process> = {}): Process => ({
  name,
  command: 'true',
  cwd: '/',
  thread: 'a',
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 1,
  exitCode: null,
  restarts: 0,
  startedAt: 0,
  updatedAt: 0,
  log: '/dev/null',
  note: null,
  terminal: false,
  ...fields,
})

/** A supervisor's table and mark a test changes, and how often the table was read. */
const supervisor = (mark: string | undefined) => {
  const state = { mark, table: [record('web')], reads: 0 }
  const counts = Effect.map(
    heldTable({
      mark: Effect.sync(() => state.mark),
      table: Effect.sync(() => {
        state.reads += 1
        return [...state.table]
      }),
    }),
    countRunning,
  )

  return { state, counts }
}

describe('the jobs each thread runs', () => {
  it.effect('counts running jobs per thread, without terminals, ended ones and those of no thread', () =>
    Effect.gen(function* () {
      const { state, counts } = supervisor('one')
      state.table = [
        record('web'),
        record('api'),
        record('shell', { terminal: true }),
        record('build', { status: 'exited' }),
        record('away', { status: 'unknown' }),
        record('loose', { thread: null }),
        record('docs', { thread: 'b' }),
      ]
      assert.deepStrictEqual(yield* counts, [
        { thread: 'a', running: 2 },
        { thread: 'b', running: 1 },
      ])
    }),
  )

  it.effect('keeps the counts while the supervisor changes nothing, and has a start and an exit in the next answer', () =>
    Effect.gen(function* () {
      const { state, counts } = supervisor('one')
      yield* Effect.all([counts, counts, counts], { concurrency: 'unbounded' })
      assert.deepStrictEqual(yield* counts, [{ thread: 'a', running: 1 }])
      assert.strictEqual(state.reads, 1, 'four reads of an unchanged table, three of them together, cost one')

      state.table.push(record('api'))
      state.mark = 'two'
      assert.deepStrictEqual(yield* counts, [{ thread: 'a', running: 2 }])
      state.table = []
      state.mark = 'three'
      assert.deepStrictEqual(yield* counts, [])
      assert.strictEqual(state.reads, 3)
    }),
  )

  it.effect('reads the table again after 30 s for a supervisor that was killed, and each time while there is no mark', () =>
    Effect.gen(function* () {
      const killed = supervisor('one')
      yield* killed.counts
      yield* TestClock.adjust('29 seconds')
      yield* killed.counts
      assert.strictEqual(killed.state.reads, 1)
      yield* TestClock.adjust('1 second')
      yield* killed.counts
      assert.strictEqual(killed.state.reads, 2)

      const unmarked = supervisor(undefined)
      yield* unmarked.counts
      yield* unmarked.counts
      assert.strictEqual(unmarked.state.reads, 2)
    }),
  )

  it.live("a thread row's job count reads the counts and never the list of processes", () =>
    Effect.gen(function* () {
      let lists = 0
      const table = definePlugin({
        id: 'process-table',
        version: '0.0.0',
        operations: [processesList, processesRunning, threadsFacts],
        setup: Effect.succeed([
          contribute(processesList).impl({ name: 'table', strength: 'default', run: () => Effect.sync(() => ((lists += 1), [record('web')])) }),
          contribute(processesRunning).impl({ name: 'table', strength: 'default', run: () => Effect.succeed({ threads: [{ thread: 'a', running: 2 }] }) }),
          contribute(threadsFacts).impl({ name: 'rows', strength: 'default', run: input => Effect.succeed({ facts: input.threads.map(emptyFacts) }) }),
          threadFactsContribution,
        ]),
      })
      const kernel = yield* makeKernel([table])
      const { facts } = yield* kernel.invoke(threadsFacts, { threads: ['a', 'b'] })
      assert.deepStrictEqual(
        facts.map(each => each.jobs),
        [2, 0],
      )
      assert.strictEqual(lists, 0)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('heldTable coalesces concurrent reads, invalidates on mark change or 30 s, and skips cache when mark is empty or undefined', () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      let mark: string | undefined = 'm1'
      const state = { table: [record('web')], reads: 0 }
      const cached = heldTable({
        mark: Effect.sync(() => mark),
        table: Effect.gen(function* () {
          state.reads += 1
          if (state.reads === 1) yield* Deferred.await(gate)

          return [...state.table]
        }),
      })

      const first = yield* Effect.forkChild(cached)
      const second = yield* Effect.forkChild(cached)
      const third = yield* Effect.forkChild(cached)
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)
      const burst = yield* Fiber.joinAll([first, second, third])
      assert.strictEqual(state.reads, 1, 'three overlapping fibers share one underlying table read')
      assert.deepStrictEqual(
        burst.map(rows => rows[0]?.name),
        ['web', 'web', 'web'],
      )

      // Mark change invalidates immediately.
      state.table = [record('web'), record('api')]
      mark = 'm2'
      const updated = yield* cached
      assert.strictEqual(state.reads, 2)
      assert.deepStrictEqual(
        updated.map(each => each.name),
        ['web', 'api'],
      )

      // 30 s readAnyway expiry refreshes even when mark is unchanged.
      yield* TestClock.adjust('30 seconds')
      yield* cached
      assert.strictEqual(state.reads, 3)

      // Empty or undefined mark is never cached.
      mark = ''
      yield* cached
      yield* cached
      mark = undefined
      yield* cached
      yield* cached
      assert.strictEqual(state.reads, 7)
    }),
  )

  it.live('processes.logs uses the cached table for known processes and falls back to get for unknown ones', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'processes-logs-cache-' })
      const paths = processPaths(path, home)
      yield* fs.makeDirectory(path.dirname(paths.mark), { recursive: true })
      yield* fs.writeFileString(paths.mark, '1')
      const logFile = path.join(home, 'web.log')
      yield* fs.writeFileString(logFile, 'hello\n')

      const web = record('web', { log: logFile })
      const ops: Array<string> = []
      const client: SupervisorClient = {
        paths,
        spawnable: true,
        attach: Effect.succeed(true),
        running: Effect.succeed(1),
        shutdown: () => Effect.succeed({ stopped: [] }),
        prepare: Effect.void,
        replaceIdle: Effect.succeed(false),
        call: options =>
          Effect.gen(function* () {
            ops.push(options.op)
            if (options.op === 'list') return yield* Schema.decodeUnknownEffect(options.output)([web]).pipe(Effect.orDie)
            if (options.op === 'get') return yield* Schema.decodeUnknownEffect(options.output)(record('other', { log: logFile })).pipe(Effect.orDie)

            return yield* Effect.die(`unexpected op: ${options.op}`)
          }),
      }
      const guard = makeSpawnGuard({ limits: [], client })
      const plugin = definePlugin({
        id: 'processes-cache-test',
        version: '0.0.0',
        operations: processOperations,
        setup: processContributions({ client, home, followPollMs: 100, scratchDirectory: path.join(home, 'scratch'), guard }),
      })
      const kernel = yield* makeKernel([plugin])

      const listed = yield* kernel.invoke(processesList, {})
      const knownLogs = yield* kernel.invoke(processesLogs, { name: 'web' })
      const running = yield* kernel.invoke(processesRunning, {})
      assert.deepStrictEqual(ops, ['list'], 'list, logs(known), and running share a single supervisor list IPC')
      assert.strictEqual(listed[0]?.name, 'web')
      assert.strictEqual(knownLogs.process.name, 'web')
      assert.strictEqual(knownLogs.text, 'hello\n')
      assert.deepStrictEqual(running.threads, [{ thread: 'a', running: 1 }])

      const unknownLogs = yield* kernel.invoke(processesLogs, { name: 'other' })
      assert.deepStrictEqual(ops, ['list', 'get'], 'logs(unknown) falls back to supervisor get')
      assert.strictEqual(unknownLogs.process.name, 'other')
      assert.strictEqual(unknownLogs.text, 'hello\n')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
