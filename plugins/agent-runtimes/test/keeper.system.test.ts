import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Deferred, Effect, Fiber, FileSystem, Logger, Option, Path, Ref, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsApprove, runsStop, runsGet, runsRecover, runsWatch } from '@notrecode/runs'
import { approvalsPlugin } from '@notrecode/tools-core'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { KeeperClient } from '../src/keeper/client.ts'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { decodeKeeperRecord } from '../src/keeper/wire.ts'
import { messagesOf, scratch, session, textOf } from './harness.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The keeper across processes, with a fake CLI (`/bin/sh` writing a marker file and printing two lines). A server that
 * gave up waiting for its keeper (seen at load 27: the keeper listened after the server's limit) never attaches, so a
 * CLI the keeper started on its own would answer nobody and the whole turn would be lost.
 */

const fakeTurn = (options: {
  readonly attachTimeoutMs: number
  readonly script?: string
  readonly session?: { readonly idleMs: number; readonly backgroundPinMs: number; readonly unansweredMs: number }
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-' })
    const marker = path.join(home, 'cli-ran')
    const record = yield* KeeperClient.start(spawner, {
      home,
      runId: 'run-keeper-test',
      binary: '/bin/sh',
      args: ['-c', `echo ran > '${marker}'; ${options.script ?? 'echo one; echo two'}`],
      cwd: home,
      env: { PATH: '/usr/bin:/bin' },
      owner: { home, pid: host.pid },
      attachTimeoutMs: options.attachTimeoutMs,
      // Starting a keeper from source takes seconds on a busy machine: only its own wait is short here.
      listenTimeoutMs: 30_000,
      cleanup: [],
      account: null,
      session: options.session ?? null,
    })
    // A case that fails leaves no keeper behind (golden rule 13); one that passed already saw it exit.
    yield* Effect.addFinalizer(() => host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore))

    return { home, marker, record, recordPath: KeeperClient.recordOf({ path, home, runId: 'run-keeper-test' }) }
  })

const exited = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* host.isAlive(pid).pipe(
      Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }),
      // A bound for a loaded shared host, not a speed claim: the kill escalation alone takes 3 s.
      Effect.timeout('20 seconds'),
    )
  })

describe('keeper', () => {
  it.live(
    'a keeper nobody attaches to exits without running its CLI',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const turn = yield* fakeTurn({ attachTimeoutMs: 300 })
        assert.isNull(turn.record.childPid, 'the CLI waits for a server to attach')
        yield* exited(turn.record.pid)
        assert.isFalse(yield* fs.exists(turn.marker), 'the CLI never ran')
        assert.isFalse(yield* fs.exists(turn.recordPath), 'the keeper removed its record')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )

  it.live("a turn whose folder is gone says so instead of the spawn's NotFound", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-' })
      // A thread workspace removed behind NOTREcode's back (seen 2026-12-16: `jj workspace forget` plus the folder deleted).
      const gone = path.join(home, 'thread-gone')
      const refused = yield* KeeperClient.start(spawner, {
        home,
        runId: 'run-keeper-gone',
        binary: '/bin/sh',
        args: ['-c', 'echo one'],
        cwd: gone,
        env: { PATH: '/usr/bin:/bin' },
        owner: { home, pid: host.pid },
        attachTimeoutMs: 300,
        listenTimeoutMs: 30_000,
        cleanup: [],
        account: null,
        session: null,
      }).pipe(Effect.flip)
      assert.include(refused.message, `the folder this turn runs in is gone: ${gone}`)
      assert.include(refused.hint, 'workspaces.remove')
      assert.notInclude(refused.hint, 'Retry')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // 2026-12-23: the server waited its whole limit (2 min) for a keeper that had already exited, then blamed a loaded host.
  for (const early of [
    {
      name: 'cannot read the spec',
      fault: 'spec',
      reason: 'it could not read what this server sent it',
      hint: 'notre serve --restart',
    },
    { name: 'cannot write its record', fault: 'record', reason: 'it could not write in', hint: 'writable' },
  ])
    it.live(
      `a keeper that ${early.name} fails the turn when it exits, with the reason and nothing of the spec`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const host = yield* Host
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-' })
          // A file where the records' folder goes: the keeper listens, then cannot say so.
          if (early.fault === 'record') {
            yield* fs.makeDirectory(path.join(home, 'agent-runtimes'))
            yield* fs.writeFileString(path.join(home, 'agent-runtimes', 'keepers'), '')
          }
          // A server of another build: the field this keeper needs reaches it under a name it does not know.
          const otherBuild = path.join(home, 'node-of-another-build')
          yield* fs.writeFileString(otherBuild, `#!/bin/sh\nsed 's/"attachTimeoutMs"/"renamedMs"/' | '${host.execPath}' "$@"\n`)
          yield* fs.chmod(otherBuild, 0o755)
          const refused = yield* KeeperClient.start(spawner, {
            home,
            runId: 'run-keeper-early',
            binary: '/bin/sh',
            args: ['-c', 'echo one'],
            cwd: home,
            env: { PATH: '/usr/bin:/bin', TOKEN: 'not-for-messages' },
            owner: { home, pid: host.pid },
            attachTimeoutMs: 300,
            // Longer than this case may take: only the keeper's own exit can answer it.
            listenTimeoutMs: 600_000,
            cleanup: [],
            account: null,
            session: null,
          }).pipe(Effect.provideService(Host, early.fault === 'spec' ? { ...host, execPath: otherBuild } : host), Effect.flip)
          assert.include(refused.message, early.reason)
          assert.include(refused.hint, early.hint)
          assert.notInclude(`${refused.message} ${refused.hint}`, 'not-for-messages')
          assert.notInclude(refused.hint, 'loaded host')
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // A keeper starts as a node process from source: seconds on a loaded machine.
      40_000,
    )

  it.live(
    'a server that cannot record the launch never starts the CLI',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const turn = yield* fakeTurn({ attachTimeoutMs: 300 })
        const refused = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.fail('the run record is unavailable'),
          launch: { input: null, end: true },
          onAttached: () => Effect.void,
          onLine: () => Effect.void,
        }).pipe(Effect.scoped, Effect.flip)
        assert.strictEqual(refused, 'the run record is unavailable')
        yield* exited(turn.record.pid)
        assert.isFalse(yield* fs.exists(turn.marker), 'attached but never launched: the CLI never ran')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )

  for (const duringProbe of [false, true]) {
    it.live(
      duringProbe
        ? 'a background watcher stops the CLI when its first failed connection still sees the keeper pid'
        : 'attaching to the record of a keeper that died before the connection stops its orphaned CLI',
      () =>
        Effect.gen(function* () {
          const host = yield* Host
          const turn = yield* fakeTurn({
            attachTimeoutMs: 10_000,
            session: { idleMs: 60_000, backgroundPinMs: 60_000, unansweredMs: 60_000 },
            script: 'echo up; while :; do sleep 1; done',
          })
          const cli = yield* Deferred.make<number>()
          // The first server reads its turn's line and leaves: the warm keeper and its CLI run on.
          yield* KeeperClient.attach({
            record: turn.record,
            authorize: Effect.void,
            launch: { input: null, end: false },
            onAttached: handle => Deferred.succeed(cli, handle.childPid ?? 0).pipe(Effect.asVoid),
            onLine: () => Effect.void,
            until: text => Effect.succeed(text.includes('up')),
          }).pipe(Effect.scoped)
          const childPid = yield* Deferred.await(cli)
          assert.isAbove(childPid, 1, 'the keeper started its CLI')
          yield* Effect.addFinalizer(() => host.signalGroup({ pid: childPid, signal: 'SIGKILL' }).pipe(Effect.ignore))
          const record = Option.getOrThrow(
            yield* KeeperClient.find({ home: turn.home, runId: 'run-keeper-test' }).pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => Option.exists(found, each => each.childPid === childPid) }),
              Effect.timeout('10 seconds'),
            ),
          )
          const killKeeper = Effect.gen(function* () {
            yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })
            yield* exited(record.pid)
            assert.isTrue(yield* host.isAlive(childPid), 'the CLI ran on after its keeper was killed')
            if (duringProbe) {
              // A concurrent spool release must leave the evidence needed to check the child's identity.
              const place = { home: turn.home, runId: record.runId }
              yield* KeeperClient.finish(place)
              assert.strictEqual(Option.getOrThrow(yield* KeeperClient.recorded(place)).childPid, childPid)
            }
          })
          if (!duringProbe) yield* killKeeper
          // Port zero refuses the first connection. Kill the real keeper just after the OS answers the
          // first probe, preserving that answer as when the OS has yet to reap the keeper.
          let observed = false
          yield* KeeperClient.attach({
            record: duringProbe ? { ...record, port: 0 } : record,
            ...(duringProbe ? { watch: 'working' as const, control: false } : {}),
            authorize: Effect.void,
            launch: { input: null, end: false },
            onAttached: () => Effect.void,
            onLine: () => Effect.void,
          }).pipe(
            Effect.provideService(Host, {
              ...host,
              isAlive: pid =>
                host.isAlive(pid).pipe(
                  Effect.tap(alive => {
                    if (!duringProbe || observed || pid !== record.pid || !alive) return Effect.void
                    observed = true

                    return killKeeper.pipe(Effect.orDie)
                  }),
                ),
            }),
            Effect.scoped,
            Effect.ignore,
          )
          assert.strictEqual(observed, duringProbe)
          yield* exited(childPid)
          yield* KeeperClient.finish({ home: turn.home, runId: record.runId })
          const fs = yield* FileSystem.FileSystem
          assert.isFalse(yield* fs.exists(turn.recordPath))
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // A keeper starts as a node process from source: seconds on a loaded machine.
      40_000,
    )
  }

  for (const refusal of ['a reused keeper pid behind a refusing port', 'a live keeper that refuses its token'] as const) {
    it.live(
      `a background watcher stops dialing ${refusal} and fails`,
      () =>
        Effect.gen(function* () {
          const host = yield* Host
          // A live keeper, not attached: its pid, port and token are real.
          const turn = yield* fakeTurn({ attachTimeoutMs: 30_000 })
          // A pid no system hands out: stopping it would be a bug, and nothing here may stop a real process.
          const childPid = 2_147_483_000
          const record =
            refusal === 'a reused keeper pid behind a refusing port'
              ? // This test's own pid stands for one the OS gave to another process after the keeper died.
                { ...turn.record, pid: host.pid, port: 0, childPid }
              : { ...turn.record, token: 'not-this-keepers-token', childPid }
          const ended = yield* KeeperClient.attach({
            record,
            watch: 'working',
            control: false,
            lostMs: 300,
            authorize: Effect.void,
            launch: { input: null, end: false },
            onAttached: () => Effect.void,
            onLine: () => Effect.void,
          }).pipe(
            Effect.scoped,
            Effect.exit,
            // Without a bound the watcher dials 20 times a second for as long as the pid lives: this ends the case red.
            Effect.timeoutOption('8 seconds'),
          )
          assert.isTrue(Option.isSome(ended), 'the attach stopped dialing on its own')
          assert.strictEqual(Option.getOrThrow(ended)._tag, 'Failure', 'the attach failed')
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // A keeper starts as a node process from source: seconds on a loaded machine.
      40_000,
    )
  }

  it.live(
    'the record of a dead keeper naming a process that started after it was written stops nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-reused-pid-' })
        const keepers = path.join(home, 'agent-runtimes', 'keepers')
        yield* fs.makeDirectory(keepers, { recursive: true })
        const runId = 'run-reused-pid'
        const child = yield* ChildProcess.make('sleep', ['120'], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        yield* Effect.addFinalizer(() => host.signalGroup({ pid: child.pid, signal: 'SIGKILL' }).pipe(Effect.ignore))
        const recordPath = KeeperClient.recordOf({ path, home, runId })
        yield* fs.writeFileString(
          recordPath,
          JSON.stringify({
            runId,
            pid: 9_999_999,
            port: 1,
            token: 'token',
            childPid: child.pid,
            owner: { home, pid: host.pid },
            account: null,
          }),
        )
        const written = 1_700_000_000
        yield* fs.utimes(recordPath, written, written)
        const stopped = yield* KeeperClient.stopOrphaned({ home, runId })
        assert.isFalse(stopped, 'a pid that started long after the record was written is not its CLI')
        assert.isTrue(yield* host.isAlive(child.pid), 'the program that holds the reused pid still runs')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  it.live(
    'the record of a dead keeper naming a pid that no longer exists stops nothing and logs nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'keeper-gone-pid-' })
        const keepers = path.join(home, 'agent-runtimes', 'keepers')
        yield* fs.makeDirectory(keepers, { recursive: true })
        const runId = 'run-gone-pid'
        // A process that has ended: its pid is free again, so the record names a pid that no longer exists.
        const ended = yield* ChildProcess.make('true', [], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
        yield* ended.exitCode
        yield* fs.writeFileString(
          KeeperClient.recordOf({ path, home, runId }),
          JSON.stringify({
            runId,
            pid: 9_999_999,
            port: 1,
            token: 'token',
            childPid: ended.pid,
            owner: { home, pid: host.pid },
            account: null,
          }),
        )
        const logged: Array<unknown> = []
        const logger = Logger.make<unknown, void>(options => {
          logged.push(options.message)
        })
        const stopped = yield* KeeperClient.stopOrphaned({ home, runId }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })))
        assert.isFalse(stopped, 'a pid that no longer exists is not a CLI to stop')
        assert.deepStrictEqual(logged, [], 'nothing is logged for a pid that no longer exists')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  it.live(
    "the CLI starts on a server's launch, and that server reads every line",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000 })
        const seen: Array<string> = []
        const result = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.sync(() => seen.push('authorized')),
          launch: { input: null, end: true },
          onAttached: attached => Effect.sync(() => seen.push(attached.childPid === null ? 'no pid' : 'pid')),
          onLine: line => Effect.sync(() => seen.push(line.text)),
        }).pipe(Effect.scoped)
        assert.deepStrictEqual(seen, ['authorized', 'pid', 'one', 'two'])
        assert.strictEqual(result.exitCode, 0)
        assert.isTrue(yield* fs.exists(turn.marker))
        // The keeper leaves once the server, its receipt stored, says Done.
        yield* KeeperClient.finish({ home: turn.home, runId: 'run-keeper-test' })
        yield* exited(turn.record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )

  it.live(
    'every line a CLI printed just before it exited is kept, however long the keeper takes over them',
    () =>
      Effect.gen(function* () {
        const printed = 30_000
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000, script: `awk 'BEGIN { for (i = 1; i <= ${printed}; i++) print i }'` })
        let last = ''
        let read = 0
        const result = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: null, end: true },
          onAttached: () => Effect.void,
          onLine: line =>
            Effect.sync(() => {
              read += 1
              last = line.text
            }),
        }).pipe(Effect.scoped)
        assert.strictEqual(result.exitCode, 0)
        assert.strictEqual(last, String(printed), 'the last line, which for a real CLI is its answer')
        assert.strictEqual(read, printed)
        yield* KeeperClient.finish({ home: turn.home, runId: 'run-keeper-test' })
        yield* exited(turn.record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source, then appends each line to its spool: tens of seconds on a loaded machine.
    60_000,
  )

  it.live(
    'a turn that still reads a line when its keeper is gone ends, instead of waiting to acknowledge it',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000, script: 'echo up; while :; do sleep 1; done' })
        const gone = yield* Deferred.make<Effect.Effect<void>>()
        const cli = yield* Deferred.make<number>()
        // Detached: before the fix this drive could not even be interrupted, and would hold the test's own scope open.
        const drive = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          lostMs: 50,
          launch: { input: null, end: true },
          onConnected: controls => Deferred.succeed(gone, controls.ended).pipe(Effect.asVoid),
          onAttached: handle => Deferred.succeed(cli, handle.childPid ?? 0).pipe(Effect.asVoid),
          // The keeper leaves while this line is handled, as a spent plan's stop does to a turn that prints a lot.
          onLine: () =>
            Effect.gen(function* () {
              const childPid = yield* Deferred.await(cli)
              yield* host.signal({ pid: turn.record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
              yield* host.signalGroup({ pid: childPid, signal: 'SIGKILL' }).pipe(Effect.ignore)
              yield* Effect.flatten(Deferred.await(gone))
            }),
        }).pipe(Effect.scoped, Effect.forkDetach)
        const ended = yield* Fiber.await(drive).pipe(Effect.timeoutOption('20 seconds'))
        assert.isTrue(Option.isSome(ended), 'the turn still waits on a connection nobody reads')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source: seconds on a loaded machine.
    40_000,
  )

  it.live(
    'a Kill stops a CLI that ignores SIGTERM, its whole process group, and the keeper leaves',
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000, script: "trap '' TERM; echo up; while :; do sleep 1; done" })
        const up = yield* Deferred.make<{ readonly childPid: number | null; readonly kill: Effect.Effect<void> }>()
        const attached = yield* Deferred.make<{ readonly childPid: number | null; readonly kill: Effect.Effect<void> }>()
        const drive = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: null, end: true },
          onAttached: handle => Deferred.succeed(attached, handle).pipe(Effect.asVoid),
          onLine: line => (line.text === 'up' ? Effect.andThen(Deferred.await(attached), handle => Deferred.succeed(up, handle)) : Effect.void),
        }).pipe(Effect.scoped, Effect.ignore, Effect.forkChild)
        const cli = yield* Deferred.await(up)
        assert.isNotNull(cli.childPid)
        const host = yield* Host
        yield* Effect.addFinalizer(() => host.signalGroup({ pid: cli.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore))
        yield* cli.kill
        // SIGTERM is ignored by the CLI and its `sleep`: only the SIGKILL after the grace ends them.
        yield* exited(cli.childPid ?? 0)
        yield* exited(turn.record.pid)
        yield* Fiber.interrupt(drive)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A keeper starts as a node process from source, and the kill waits out its grace.
    40_000,
  )
})

/** A hanging CLI turn under a keeper, stopped by `stop` once the keeper launched it: the CLI and the keeper must exit. */
const stoppedTurn = (stop: (input: { readonly runId: string; readonly drive: Fiber.Fiber<unknown, unknown> }) => Effect.Effect<void, unknown, Kernel>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const dirs = yield* scratch
    yield* session(
      { ...dirs, mode: 'hang', keepers: true },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'stop under a keeper' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work until stopped' }] })
        const runId = WallClock.randomId()
        const drive = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', runId, wait: true }))
        const recordPath = KeeperClient.recordOf({ path, home: dirs.home, runId })
        // The keeper rewrites its record with the CLI's pid once it launched it.
        const launched = yield* fs
          .readFileString(recordPath)
          .pipe(
            Effect.option,
            Effect.map(Option.flatMap(decodeKeeperRecord)),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: record => Option.exists(record, each => each.childPid !== null) }),
            Effect.timeout('15 seconds'),
          )
        const record = Option.getOrThrow(launched)
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
            host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
          ),
        )
        yield* stop({ runId, drive })
        yield* exited(record.childPid ?? 0)
        yield* exited(record.pid)
      }).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the keeper spool', () => {
  it.live(
    "keeps every line and the CLI's end until the server says Done after its receipt, then removes it and exits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000 })
        const result = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: null, end: true },
          onAttached: () => Effect.void,
          onLine: () => Effect.void,
        }).pipe(Effect.scoped)
        assert.strictEqual(result.exitCode, 0)
        // The CLI ended and its server left without Done: the keeper still runs, and its spool holds the whole turn.
        const host = yield* Host
        assert.isTrue(yield* host.isAlive(turn.record.pid), 'the keeper waits for the receipt')
        const spooled = Option.getOrThrow(yield* KeeperClient.readSpool({ home: turn.home, runId: 'run-keeper-test' }))
        assert.deepStrictEqual(
          spooled.lines.map(line => line.text),
          ['one', 'two'],
        )
        // Acks are not asserted: the keeper may not have read them yet, and an unacknowledged line is applied again by its key.
        assert.strictEqual(spooled.exit?.exitCode, 0)
        yield* KeeperClient.finish({ home: turn.home, runId: 'run-keeper-test' })
        yield* exited(turn.record.pid)
        assert.isFalse(yield* fs.exists(KeeperClient.spoolOf({ path, home: turn.home, runId: 'run-keeper-test' })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  it.live(
    "reports the CLI's end and exits even when a process the CLI left behind still holds the CLI's output",
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000, script: 'echo one; sleep 120 & echo two' })
        const host = yield* Host
        const childPid = yield* Ref.make(Option.none<number>())
        yield* Effect.addFinalizer(() =>
          Ref.get(childPid).pipe(
            Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: pid => host.signalGroup({ pid, signal: 'SIGKILL' }) })),
            Effect.ignore,
          ),
        )
        const result = yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: null, end: true },
          onAttached: handle => Ref.set(childPid, Option.fromNullishOr(handle.childPid)),
          onLine: () => Effect.void,
        }).pipe(Effect.scoped)
        assert.strictEqual(result.exitCode, 0)
        yield* KeeperClient.finish({ home: turn.home, runId: 'run-keeper-test' })
        // Keepers on a fleet host stayed for days after their turn, held only by such a pipe (2026-12-20).
        yield* exited(turn.record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  it.live(
    'a keeper nobody finishes leaves its spool when it gives up',
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({ attachTimeoutMs: 300 })
        yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: null, end: true },
          onAttached: () => Effect.void,
          onLine: () => Effect.void,
        }).pipe(Effect.scoped)
        yield* exited(turn.record.pid)
        const spooled = Option.getOrThrow(yield* KeeperClient.readSpool({ home: turn.home, runId: 'run-keeper-test' }))
        assert.strictEqual(spooled.lines.length, 2)
        assert.isNotNull(spooled.exit)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )
})

describe('a warm session keeper', () => {
  it.live(
    'nobody attached does not close a turn it is still answering, and keeps the answer nobody acknowledged',
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({
          attachTimeoutMs: 10_000,
          // A CLI that works is not one that waits for an answer: the shorter limit leaves it alone.
          session: { idleMs: 1_000, backgroundPinMs: 60_000, unansweredMs: 500 },
          script: `read turn; echo '{"type":"system","subtype":"init"}'; sleep 3; echo '{"type":"result"}'; read next`,
        })
        // The server leaves mid-turn (a crash or a takeover): nobody attached while the CLI still answers.
        yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: '{"type":"user"}\n', end: false },
          onAttached: () => Effect.void,
          onLine: () => Effect.void,
          until: text => Effect.succeed(text.includes('init')),
        }).pipe(Effect.scoped)
        yield* exited(turn.record.pid)
        const spooled = Option.getOrThrow(yield* KeeperClient.readSpool({ home: turn.home, runId: 'run-keeper-test' }))
        assert.include(
          spooled.lines.map(line => line.text),
          '{"type":"result"}',
          'the next server settles the turn from the answer',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  const asks = `echo '{"type":"control_request","request_id":"ask-1","request":{"subtype":"can_use_tool"}}'`

  it.live(
    'a CLI whose question was answered is left to finish with nobody attached',
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({
          attachTimeoutMs: 10_000,
          session: { idleMs: 1_000, backgroundPinMs: 60_000, unansweredMs: 500 },
          script: `read turn; ${asks}; read answer; echo '{"type":"system","subtype":"answered"}'; sleep 3; echo '{"type":"result"}'; read next`,
        })
        const controls = yield* Deferred.make<{ readonly write: (text: string) => Effect.Effect<void> }>()
        yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: '{"type":"user"}\n', end: false },
          onConnected: each => Effect.asVoid(Deferred.succeed(controls, each)),
          onAttached: () => Effect.void,
          onLine: line =>
            line.text.includes('control_request')
              ? Effect.flatMap(Deferred.await(controls), each => each.write('{"type":"control_response","response":{"request_id":"ask-1"}}\n'))
              : Effect.void,
          until: text => Effect.succeed(text.includes('answered')),
        }).pipe(Effect.scoped)
        yield* exited(turn.record.pid)
        const spooled = Option.getOrThrow(yield* KeeperClient.readSpool({ home: turn.home, runId: 'run-keeper-test' }))
        assert.include(
          spooled.lines.map(line => line.text),
          '{"type":"result"}',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  it.live(
    'a CLI that asks is not ended while a wake turn, which may answer it, is attached; it is once that one leaves',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const turn = yield* fakeTurn({
          attachTimeoutMs: 10_000,
          session: { idleMs: 60_000, backgroundPinMs: 60_000, unansweredMs: 500 },
          script: `read turn; ${asks}; read go; sleep 2; echo '{"type":"system","subtype":"still-here"}'; read answer`,
        })
        const reader = yield* Deferred.make<void>()
        const reading = yield* Effect.forkChild(
          Effect.andThen(
            Deferred.await(reader),
            KeeperClient.attach({
              record: turn.record,
              control: false,
              after: 0,
              authorize: Effect.void,
              launch: { input: null, end: false },
              onAttached: () => Effect.void,
              onLine: () => Effect.void,
              until: text => Effect.succeed(text.includes('still-here')),
            }).pipe(Effect.scoped),
          ),
        )
        yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: '{"type":"user"}\n', end: false },
          onConnected: each => each.write('go\n'),
          onAttached: () => Effect.void,
          onLine: () => Effect.void,
          until: text => Effect.as(Deferred.succeed(reader, undefined), text.includes('control_request')),
        }).pipe(Effect.scoped)
        yield* Fiber.join(reading)
        yield* exited(turn.record.pid)
        const spooled = Option.getOrThrow(yield* KeeperClient.readSpool({ home: turn.home, runId: 'run-keeper-test' }))
        assert.isTrue(
          spooled.lines.some(line => line.text.includes('still-here')),
          'the CLI outlived the limit while the reader was there',
        )
        const log = yield* fs.readFileString(KeeperClient.endLogOf({ path, home: turn.home, runId: 'run-keeper-test' }))
        assert.include(log, '"cause":"unanswered"')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )
})

describe('a turn under a keeper', () => {
  // A kernel boot, a keeper started from source and a CLI, on a loaded machine.
  const bootAndCli = 40_000

  it.live(
    'runs.stop stops the CLI through its keeper, not 2 min later',
    () => stoppedTurn(input => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsStop, { runId: input.runId }))),
    bootAndCli,
  )

  it.live(
    'a drive interrupted without a hand-over stops its CLI before it closes the connection',
    () => stoppedTurn(input => Fiber.interrupt(input.drive)),
    bootAndCli,
  )

  it.live(
    'a server that does not follow the turn stops its CLI through the keeper',
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000, script: "trap '' TERM; echo up; while :; do sleep 1; done" })
        const up = yield* Deferred.make<number | null>()
        const pid = yield* Deferred.make<number | null>()
        yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: null, end: true },
          onAttached: handle => Deferred.succeed(pid, handle.childPid).pipe(Effect.asVoid),
          onLine: line => (line.text === 'up' ? Effect.andThen(Deferred.await(pid), childPid => Deferred.succeed(up, childPid)) : Effect.void),
        }).pipe(Effect.scoped, Effect.ignore, Effect.forkChild)
        const childPid = (yield* Deferred.await(up)) ?? 0
        const host = yield* Host
        yield* Effect.addFinalizer(() => host.signalGroup({ pid: childPid, signal: 'SIGKILL' }).pipe(Effect.ignore))
        yield* KeeperClient.stop(turn.record)
        yield* exited(childPid)
        yield* exited(turn.record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )
})

describe('keeper stdin', () => {
  it.live(
    "a line written after Welcome reaches the CLI's stdin, and EndInput closes it",
    () =>
      Effect.gen(function* () {
        const turn = yield* fakeTurn({ attachTimeoutMs: 10_000, script: 'while read line; do echo "got:$line"; done; echo closed' })
        const seen: Array<string> = []
        yield* KeeperClient.attach({
          record: turn.record,
          authorize: Effect.void,
          launch: { input: 'first\n', end: false },
          onConnected: controls => Effect.andThen(controls.write('second\n'), controls.endInput),
          onAttached: () => Effect.void,
          onLine: line => Effect.sync(() => seen.push(line.text)),
        }).pipe(Effect.scoped)
        assert.deepStrictEqual(seen, ['got:first', 'got:second', 'closed'])
        yield* KeeperClient.finish({ home: turn.home, runId: 'run-keeper-test' })
        yield* exited(turn.record.pid)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )
})

describe('a turn that asks, under a keeper', () => {
  it.live(
    'the person answers on the approval card and the answer reaches the CLI through its keeper',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* session(
          { ...dirs, mode: 'claude', keepers: true, plugins: [approvalsPlugin({ defaultMode: 'ask' })] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'ask under a keeper' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'write hello' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(1),
              Stream.runDrain,
            )
            // The CLI that asks runs under a keeper: its record is there while the person decides.
            assert.isTrue(yield* fs.exists(KeeperClient.recordOf({ path, home: dirs.home, runId: started.runId })), 'the asking CLI runs under a keeper')
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval?.request?.tool, 'Write')
            yield* kernel.invoke(runsApprove, { runId: started.runId })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.take(1),
              Stream.runDrain,
            )
            assert.include(textOf(yield* messagesOf(thread.id)), 'permission:allow mode:default')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  /**
   * l-q3-stuck: the keeper of a CLI that asked was SIGKILLed while the person had not answered yet. The drive kept its
   * lease and the approval card kept waiting for an answer nothing could read; an approve then left the run `running`
   * forever, its drive blocked writing to the dead connection, and the `notre chat` holding it ignored SIGTERM.
   */
  it.live(
    'a keeper killed while its CLI asks withdraws the card and settles the run as delivery uncertain, with the fresh-start command',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const dirs = yield* scratch
        yield* session(
          { ...dirs, mode: 'claude', keepers: true, plugins: [approvalsPlugin({ defaultMode: 'ask' })] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'keeper killed while asking' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'write hello' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(1),
              Stream.runDrain,
            )
            const record = Option.getOrThrow(
              Option.flatMap(
                yield* Effect.option(fs.readFileString(KeeperClient.recordOf({ path, home: dirs.home, runId: started.runId }))),
                decodeKeeperRecord,
              ),
            )
            // Nothing this case started outlives it (golden rule 13), the orphaned CLI included.
            yield* Effect.addFinalizer(() =>
              record.childPid === null ? Effect.void : host.signal({ pid: record.childPid, signal: 'SIGKILL' }).pipe(Effect.ignore),
            )
            yield* host.signal({ pid: record.pid, signal: 'SIGKILL' })

            // A bound for a loaded shared host, not a speed claim: the drive notices the closed connection at once.
            const settled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && (entry.event.state === 'failed' || entry.event.state === 'completed')),
              Stream.runHead,
              Effect.timeout('20 seconds'),
            )
            assert.isTrue(Option.isSome(settled), 'the run settled instead of waiting on a CLI that is gone')
            const run = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(run.state, 'failed')
            assert.include(run.reason ?? '', 'delivery uncertain')
            assert.include(run.reason ?? '', `"threadId":"${thread.id}","agent":"claude-code","freshSession":true`)
            assert.isNull(run.pendingApproval, 'no approval card is left waiting')
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    40_000,
  )

  /**
   * qs-remote-2026-12-11 #1: a server restart (takeover) while the CLI waited on its approval card. The new server's
   * drive re-attached to the keeper, but without a way to answer: Allow was journaled, nothing reached the CLI, the keeper
   * stopped it 30 s later and the run read `running` forever.
   */
  it.live(
    'a hand-over while the CLI asks: the new server answers the card through the keeper and the run completes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const host = yield* Host
        const plugins = [approvalsPlugin({ defaultMode: 'ask' })]
        const asked = yield* session(
          { ...dirs, mode: 'claude', keepers: true, plugins },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'hand-over while asking' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'write hello' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(1),
              Stream.runDrain,
            )

            // The old server hands its turns over and stops: the keeper and its waiting CLI stay.
            KeeperTurns.handOver()
            return { threadId: thread.id, runId: started.runId }
          }).pipe(Effect.scoped),
        )
        const record = yield* keeperRecordOf(dirs.home, asked.runId)
        yield* Effect.addFinalizer(() => host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore))
        const settled = yield* session(
          { ...dirs, mode: 'claude', keepers: true, plugins },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkChild(kernel.invoke(runsRecover, {}))
            yield* kernel
              .invoke(runsGet, { runId: asked.runId })
              .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: run => run.pendingApproval !== null }), Effect.timeout('15 seconds'))
            yield* kernel.invoke(runsApprove, { runId: asked.runId })
            // A bound for a loaded shared host: the answer reaches the CLI at once, or the run settles uncertain.
            yield* kernel.stream(runsWatch, { runId: asked.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && (entry.event.state === 'completed' || entry.event.state === 'failed')),
              Stream.runHead,
              Effect.timeout('15 seconds'),
            )

            return { run: yield* kernel.invoke(runsGet, { runId: asked.runId }), messages: yield* messagesOf(asked.threadId) }
          }).pipe(Effect.scoped),
        )
        assert.strictEqual(settled.run.state, 'completed', settled.run.reason ?? '')
        assert.include(textOf(settled.messages), 'permission:allow mode:default')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  /**
   * runtime-hardening R7 (QR#6): "Allow for this thread" was kept in the old server's drive memory, so after a takeover
   * the new server asked the same question again. A grant is a stored row, and the new server reads it.
   */
  it.live(
    'Allow for this thread before a hand-over is honoured after it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const plugins = [approvalsPlugin({ defaultMode: 'ask' })]
        const allowed = yield* session(
          { ...dirs, mode: 'claude', keepers: true, plugins },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'allow for this thread, then a hand-over' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'write hello' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(1),
              Stream.runDrain,
            )
            // The person answers the card with "Allow for this thread", not a one-off Allow.
            const asked = (yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval
            yield* kernel.invoke(runsApprove, { runId: started.runId, approval: asked?.key ?? '', remember: 'thread' })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.take(1),
              Stream.runDrain,
            )

            // The old server hands its turns over and stops: the grant is all the next server gets.
            KeeperTurns.handOver()
            return { threadId: thread.id }
          }).pipe(Effect.scoped),
        )
        const next = yield* session(
          { ...dirs, mode: 'claude', keepers: true, plugins },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(messagesSend, { thread: allowed.threadId, parts: [{ _tag: 'Text', text: 'write it again' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: allowed.threadId, agent: 'claude-code' })
            const settled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && (entry.event.state === 'completed' || entry.event.state === 'failed')),
              Stream.runHead,
              // A bound for a loaded shared host: an answer the new server already holds settles the turn at once.
              Effect.timeout('20 seconds'),
            )

            return { settled, run: yield* kernel.invoke(runsGet, { runId: started.runId }), messages: yield* messagesOf(allowed.threadId) }
          }).pipe(Effect.scoped),
        )
        assert.isTrue(Option.isSome(next.settled), 'the new server did not leave the turn waiting on an approval it was already given')
        assert.isNull(next.run.pendingApproval, 'the remembered approval came back as a card after the hand-over')
        assert.include(textOf(next.messages), 'permission:allow mode:default')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})

/** The keeper record a run's keeper wrote, once it names the CLI it launched. */
const keeperRecordOf = (home: string, runId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const read = yield* fs
      .readFileString(KeeperClient.recordOf({ path, home, runId }))
      .pipe(
        Effect.option,
        Effect.map(Option.flatMap(decodeKeeperRecord)),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: record => Option.exists(record, each => each.childPid !== null) }),
        Effect.timeout('15 seconds'),
      )

    return Option.getOrThrow(read)
  })
