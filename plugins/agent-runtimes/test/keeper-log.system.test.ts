import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Schedule } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { KeeperClient } from '../src/keeper/client.ts'
import { LogNotice } from '../src/keeper/log-notice.ts'
import type { KeeperRecord } from '../src/keeper/wire.ts'

/** A keeper holds only its newest 5,000 lines: what servers get that connect, leave and come back while it prints more. */

const runId = 'run-keeper-log'
/** Prints the numbers from `$1` to `$2`, each on a line of about 130 bytes. */
const numbers = `numbers() { awk -v a="$1" -v b="$2" 'BEGIN { p = sprintf("%120s", ""); for (i = a; i <= b; i++) print i p }'; }`
const numberOf = (text: string) => Number.parseInt(text, 10)
const upTo = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

const keeperOf = Effect.fnUntraced(function* (options: {
  readonly script: string
  readonly attachTimeoutMs?: number
  readonly fileBlocks?: number
  /** A warm session that closes after this long unused. */
  readonly idleMs?: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-log-' })
  // A disk that is full after a while: the system refuses this keeper any file longer than that.
  const limited = path.join(home, 'node-with-a-file-limit')
  yield* fs.writeFileString(limited, `#!/bin/sh\nulimit -S -f ${options.fileBlocks ?? 0}\nexec '${host.execPath}' "$@"\n`)
  yield* fs.chmod(limited, 0o755)
  const record = yield* KeeperClient.start(spawner, {
    home,
    runId,
    binary: '/bin/sh',
    args: ['-c', `${numbers}\n${options.script}`],
    cwd: home,
    env: { PATH: '/usr/bin:/bin' },
    owner: { home, pid: host.pid },
    attachTimeoutMs: options.attachTimeoutMs ?? 30_000,
    listenTimeoutMs: 30_000,
    cleanup: [],
    account: null,
    session: options.idleMs === undefined ? null : { idleMs: options.idleMs, backgroundPinMs: 60_000, unansweredMs: 60_000 },
  }).pipe(Effect.provideService(Host, options.fileBlocks === undefined ? host : { ...host, execPath: limited }))
  yield* Effect.addFinalizer(() => host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore))

  return { home, record }
})

/** One server's connection: every line after `after`, until the one `last` names; it leaves there without a word. */
const server = Effect.fnUntraced(function* (options: {
  readonly record: Effect.Success<ReturnType<typeof keeperOf>>['record']
  readonly after: number
  readonly last: (text: string) => boolean
  readonly write?: string
  readonly watch?: 'working'
  readonly onLine?: (seq: number) => Effect.Effect<void>
}) {
  const got: Array<{ readonly seq: number; readonly text: string }> = []
  let child: number | null = null
  yield* KeeperClient.attach({
    record: options.record,
    authorize: Effect.void,
    launch: { input: null, end: false },
    after: options.after,
    watch: options.watch,
    onConnected: controls => (options.write === undefined ? Effect.void : controls.write(options.write)),
    onAttached: attached => Effect.sync(() => void (child = attached.childPid)),
    onLine: line =>
      Effect.suspend(() => {
        got.push({ seq: line.seq, text: line.text })
        return options.onLine?.(line.seq) ?? Effect.void
      }),
    until: text => Effect.succeed(options.last(text)),
  }).pipe(Effect.scoped)

  return { got, child }
})

const gone = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* host.isAlive(pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('20 seconds'))
  })

describe('the lines of a keeper', () => {
  it.live(
    'servers that leave in the middle of old lines and come back get every line once, in order, while more are printed',
    () =>
      Effect.gen(function* () {
        // Each line on its input prints 20,000 more.
        const { home, record } = yield* keeperOf({ script: 'numbers 1 30000; read x; numbers 30001 50000; read x; numbers 50001 70000; cat' })
        const first = yield* server({ record, after: 0, last: text => numberOf(text) === 1_000 })
        // Behind by far more than memory holds, it leaves while it still catches up and the CLI prints.
        const second = yield* server({ record, after: 1_000, write: 'more\n', last: text => numberOf(text) === 12_000 })
        const third = yield* server({ record, after: 12_000, write: 'more\n', last: text => numberOf(text) === 70_000 })
        const all = [...first.got, ...second.got, ...third.got]
        assert.deepStrictEqual(
          all.map(line => line.seq),
          upTo(1, 70_000),
        )
        assert.deepStrictEqual(
          all.map(line => numberOf(line.text)),
          upTo(1, 70_000),
        )
        // A server that stored nothing starts over.
        const again = yield* server({ record, after: 0, last: text => numberOf(text) === 70_000 })
        assert.deepStrictEqual(again.got, all)
        yield* KeeperClient.stop(record)
        yield* KeeperClient.finish({ home, runId })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )

  it.live(
    'a keeper killed while a server catches up leaves every line in its spool',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const { home, record } = yield* keeperOf({ script: 'numbers 1 30000; cat' })
        // All printed, nothing acknowledged.
        yield* server({ record, after: 0, watch: 'working', last: text => numberOf(text) === 30_000 })
        const midway = yield* Deferred.make<void>()
        const killed = yield* Deferred.make<void>()
        // It stays at line 1,000 until the keeper is dead, so it acknowledged the 999 before it and no more.
        const stay = Effect.andThen(Deferred.succeed(midway, undefined), Deferred.await(killed))
        const reader = yield* Effect.forkChild(server({ record, after: 0, last: () => false, onLine: seq => (seq === 1_000 ? stay : Effect.void) }))
        yield* Deferred.await(midway)
        yield* KeeperClient.readSpool({ home, runId }).pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: spool => Option.exists(spool, ({ acked }) => acked === 999) }),
          Effect.timeout('20 seconds'),
        )
        yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
        yield* Deferred.succeed(killed, undefined)
        yield* Fiber.await(reader)
        const spool = Option.getOrThrow(yield* KeeperClient.readSpool({ home, runId }))
        assert.deepStrictEqual(
          spool.lines.map(line => numberOf(line.text)),
          upTo(1, 30_000),
        )
        assert.strictEqual(spool.acked, 999)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )

  it.live(
    'on a full disk every line stays readable, the thread is told, and the keeper waits for a server that takes them',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const path = yield* Path.Path
        // 1 or 2 MB, as the shell counts its blocks; the CLI prints 4 MB.
        const { home, record } = yield* keeperOf({ script: 'numbers 1 30000; cat', attachTimeoutMs: 1_000, fileBlocks: 2_048 })
        const watcher = yield* server({ record, after: 0, watch: 'working', last: text => numberOf(text) === 30_000 })
        const printed = watcher.got.filter(line => Option.isNone(LogNotice.read(line.text)))
        assert.deepStrictEqual(
          printed.map(line => numberOf(line.text)),
          upTo(1, 30_000),
        )
        const spoolFile = path.join(home, 'agent-runtimes', 'keepers', `${runId}.spool.jsonl`)
        const kept = Option.getOrThrow(yield* KeeperClient.readSpoolFile(spoolFile)).lines.length
        assert.isAbove(kept, 1_000)
        assert.isBelow(kept, 30_000, 'the disk was full before the last line')
        assert.isAtMost(Number((yield* fs.stat(spoolFile)).size), 2_048 * 1024)

        // Nobody is attached for longer than it waits, so it stops its CLI; the lines it could not write keep it.
        yield* gone(watcher.child ?? 0)
        assert.isTrue(yield* host.isAlive(record.pid))
        const told: Array<string> = []
        const next = yield* server({
          record,
          after: 0,
          last: text => {
            const notice = Option.getOrUndefined(LogNotice.read(text))
            if (notice !== undefined) told.push(notice)
            return told.length > 0 && numberOf(text) === 30_000
          },
        })
        assert.deepStrictEqual(next.got.slice(0, watcher.got.length), watcher.got)
        assert.lengthOf(told, 1)
        assert.include(told[0] ?? '', 'cannot be saved to disk')
        assert.include(told[0] ?? '', 'Free some disk space')
        // This server has them all now.
        yield* gone(record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    60_000,
  )

  for (const { name, idleMs, end } of [
    { name: 'killed', idleMs: 60_000, end: (record: KeeperRecord) => Effect.asVoid(KeeperClient.stop(record)) },
    // Nobody ends it: its own limit does.
    { name: 'left idle', idleMs: 1_000, end: () => Effect.void },
  ])
    it.live(
      `a warm session ${name} on a full disk stops its CLI, and a turn that comes later still reads every line`,
      () =>
        Effect.gen(function* () {
          const host = yield* Host
          const { record } = yield* keeperOf({ script: 'numbers 1 30000; cat', fileBlocks: 2_048, idleMs })
          const watcher = yield* server({ record, after: 0, watch: 'working', last: text => numberOf(text) === 30_000 })
          yield* end(record)
          yield* gone(watcher.child ?? 0)
          assert.isTrue(yield* host.isAlive(record.pid), 'the lines nobody has keep it')
          const reader = yield* KeeperClient.attach({
            record,
            authorize: Effect.void,
            launch: { input: null, end: false },
            after: 0,
            control: false,
            // It stores nothing, so the lines still keep the keeper for the turn below.
            watch: 'working',
            onAttached: () => Effect.void,
            onLine: () => Effect.void,
          }).pipe(Effect.scoped)
          assert.isFalse(reader.endedItself, 'a reader without a message of its own resumes nothing that was stopped')
          const got: Array<number> = []
          const result = yield* KeeperClient.attach({
            record,
            authorize: Effect.void,
            launch: { input: null, end: false },
            after: 0,
            onAttached: () => Effect.void,
            onLine: line => Effect.sync(() => void (Option.isNone(LogNotice.read(line.text)) && got.push(numberOf(line.text)))),
          }).pipe(Effect.scoped)
          assert.deepStrictEqual(got, upTo(1, 30_000))
          assert.isTrue(result.endedItself, 'the turn is told to go on in the session, not that somebody stopped it')
          yield* gone(record.pid)
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // A keeper starts as a node process from source: seconds on a loaded machine.
      60_000,
    )

  it.live(
    'a keeper with lines nobody has leaves once its folder is gone, where no server finds it again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const host = yield* Host
        const { home, record } = yield* keeperOf({ script: 'numbers 1 30000; cat', attachTimeoutMs: 1_000, fileBlocks: 2_048 })
        const watcher = yield* server({ record, after: 0, watch: 'working', last: text => numberOf(text) === 30_000 })
        yield* gone(watcher.child ?? 0)
        assert.isTrue(yield* host.isAlive(record.pid))
        yield* fs.remove(home, { recursive: true })
        yield* gone(record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    60_000,
  )

  it.live(
    'a disk that has room again gets every line, once and in order',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        // Only Linux lets one process lift the limit of another.
        const linux = (yield* spawner.string(ChildProcess.make('uname', []))).trim() === 'Linux'
        if (!linux) return
        const { home, record } = yield* keeperOf({ script: 'numbers 1 30000; cat', fileBlocks: 2_048 })
        yield* server({ record, after: 0, watch: 'working', last: text => numberOf(text) === 30_000 })
        yield* spawner.string(ChildProcess.make('prlimit', ['--fsize=unlimited:', '--pid', String(record.pid)]))
        const back = yield* server({
          record,
          after: 0,
          watch: 'working',
          last: text => Option.exists(LogNotice.read(text), notice => notice.includes('saved to disk again')),
        })
        const spool = Option.getOrThrow(yield* KeeperClient.readSpool({ home, runId }))
        assert.deepStrictEqual(
          spool.lines.map(({ seq, text }) => ({ seq, text })),
          back.got,
        )
        assert.deepStrictEqual(
          spool.lines.filter(line => Option.isNone(LogNotice.read(line.text))).map(line => numberOf(line.text)),
          upTo(1, 30_000),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )
})
