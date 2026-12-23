import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Ref, Schedule, type Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { claudeCodeProtocol } from '../src/index.ts'
import { KeeperClient } from '../src/keeper/client.ts'
import { KeeperTurns } from '../src/keeper/turns.ts'
import { decodeKeeperEnd } from '../src/keeper/wire.ts'
import { runExternalProcess } from '../src/process.ts'
import { keeperOf, scratch, type Scratch } from './harness.ts'

/**
 * A warm session's keeper outlives its turns, so two turns of one session share it (a live turn and a wake turn). A
 * hand-over MUST leave that keeper alone while another turn of this process still holds it, and its mark must outlive
 * the other turn ending: the successor reads the keeper after this server exits.
 *
 * Incident 2026-12-22 01:10:28: a draining server (33013) handed its turns over at 01:01:21; the second turn on
 * session-270cc2f2 ended at 01:03:24 and its release dropped the hand-over mark kept by keeperId, so the old server's
 * teardown at 01:10:28 sent `Kill` to a keeper its successor was already reading, and one turn settled `delivery
 * uncertain`.
 */
const timeout = 60_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** A `claude` shim running the warm fake CLI with the given environment. */
const shim = (dirs: Scratch, environment: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const file = path.join(path.dirname(dirs.home), 'claude')
    const exports = Object.entries(environment)
      .map(([name, value]) => `${name}='${value}' `)
      .join('')
    yield* fs.writeFileString(file, `#!/bin/sh\nexec env ${exports}'${process.execPath}' '${script}' "$@"\n`)
    yield* fs.chmod(file, 0o755)

    return file
  })

const filesOf = (dirs: Scratch) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const beside = (name: string) => path.join(path.dirname(dirs.home), name)

    return { spawns: beside('spawns.log'), gate: beside('gate'), inputs: beside('inputs.log') }
  })

/** A deterministic, unique thread id per test process: no wall clock in a test. */
let nextThread = 0
const threadIdOf = (prefix: string) => `${prefix}-${String((nextThread += 1))}`

const linesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).split('\n').filter(line => line !== '')
  })

/** The warm-session keeper record of a thread, once its CLI runs. */
const sessionKeeper = (home: string, threadId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.dirname(KeeperClient.recordOf({ path, home, runId: 'any' }))
    const found = yield* Effect.repeat(
      Effect.gen(function* () {
        const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const records = yield* Effect.forEach(
          names.filter(name => name.startsWith('session-') && name.endsWith('.json') && !name.includes('.wake.')),
          name => KeeperClient.find({ home, runId: name.slice(0, -'.json'.length) }),
          { concurrency: 'unbounded' },
        )

        return records.find(record => Option.isSome(record) && record.value.threadId === threadId && record.value.childPid !== null)
      }),
      { schedule: Schedule.spaced('50 millis'), until: found => found !== undefined },
    ).pipe(Effect.timeout('20 seconds'))
    if (found === undefined) return yield* Effect.die(`no warm session keeper record appeared for ${threadId}`)
    if (Option.isNone(found)) return yield* Effect.die(`no warm session keeper record appeared for ${threadId}`)

    return found.value
  })

describe('a keeper shared by two turns of one session', () => {
  live('a handed-over turn survives the other turn ending and the old server exiting, and the next drive finishes on the same CLI', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const threadId = threadIdOf('shared-keeper')
      const driveOf = (runId: string, uuid: string, text: string) =>
        Effect.forkChild(
          runExternalProcess(spawner, {
            binary: claude,
            extraArgs: [],
            cwd: dirs.workspace,
            environment: {},
            protocol: claudeCodeProtocol,
            prompt: '',
            sessionId: null,
            model: null,
            exportDir: null,
            approvalMode: 'ask',
            register: () => undefined,
            unregister: () => undefined,
            onEvents: () => Effect.void,
            keeper: {
              home: dirs.workspace,
              runId,
              account: null,
              cleanup: [],
              attachTimeoutMs: 10_000,
              authorize: Effect.void,
              session: { threadId, messages: [{ uuid, text, images: [] }], idleMs: 600_000, backgroundPinMs: 1_800_000, unansweredMs: 900_000, maxWarmIdle: 8 },
            },
          }),
        )
      // Turn A attaches to a fresh session keeper and waits mid-turn (its result is held by the missing gate).
      const first = yield* driveOf('shared-session-turn-a', 'uuid-a', 'first message')
      const record = yield* sessionKeeper(dirs.workspace, threadId)
      yield* Effect.addFinalizer(() =>
        Effect.all([
          host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
          host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
        ]),
      )
      // Turn B shares the same session keeper (a live turn beside a wake turn); its message reaches the CLI.
      const second = yield* driveOf('shared-session-turn-b', 'uuid-b', 'second message')
      yield* Effect.repeat(linesOf(files.inputs), {
        schedule: Schedule.spaced('50 millis'),
        until: inputs => inputs.length >= 2,
      }).pipe(Effect.timeout('20 seconds'))
      yield* Effect.sync(() => KeeperTurns.handOver())
      // The other turn ends after the hand-over: its release must not drop the mark the still-held turn relies on.
      yield* Fiber.interrupt(first)
      // The old server's scope closes while turn B is still held: it must not stop a keeper it handed over.
      yield* Fiber.interrupt(second)
      const died = yield* host
        .isAlive(record.childPid ?? 0)
        .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }), Effect.timeoutOption('4 seconds'))
      assert.isTrue(Option.isNone(died), 'the exiting server stopped the CLI of a keeper it had handed over')
      // The next drive re-attaches to the same CLI and finishes its turn.
      const third = yield* Effect.forkChild(
        runExternalProcess(spawner, {
          binary: claude,
          extraArgs: [],
          cwd: dirs.workspace,
          environment: {},
          protocol: claudeCodeProtocol,
          prompt: '',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: 'ask',
          register: () => undefined,
          unregister: () => undefined,
          onEvents: () => Effect.void,
          keeper: {
            home: dirs.workspace,
            runId: 'shared-session-turn-c',
            account: null,
            cleanup: [],
            attachTimeoutMs: 10_000,
            authorize: Effect.void,
            session: {
              threadId,
              messages: [{ uuid: 'uuid-c', text: 'third message', images: [] }],
              idleMs: 600_000,
              backgroundPinMs: 1_800_000,
              unansweredMs: 900_000,
              maxWarmIdle: 8,
            },
          },
        }),
      )
      yield* fs.writeFileString(files.gate, '')
      const result = yield* Fiber.join(third).pipe(Effect.timeout('20 seconds'))
      assert.strictEqual(result.exitCode, 0, result.signal ?? '')
      assert.lengthOf(yield* linesOf(files.spawns), 1, 'the next drive read the same session CLI, not a second claude')
    }),
  )
})

describe('a turn that carries several messages', () => {
  // Incident 2026-12-22 18:27: a turn sent its queued messages together, the CLI printed the first one's result and went
  // on with the next, and the permission request of a later command was never answered: the turn froze for 30 minutes.
  live('answers a permission request that comes after an earlier message of the same turn got its result', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_INPUTS: files.inputs })
      const threadId = threadIdOf('asks-after-result')
      const said = yield* Ref.make<ReadonlyArray<string>>([])
      const drive = yield* Effect.forkChild(
        runExternalProcess(spawner, {
          binary: claude,
          extraArgs: [],
          cwd: dirs.workspace,
          environment: {},
          protocol: claudeCodeProtocol,
          prompt: '',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: 'full-access',
          askQuestion: () => Effect.succeed([]),
          register: () => undefined,
          unregister: () => undefined,
          onEvents: events => Ref.update(said, all => [...all, ...events.flatMap(event => (event._tag === 'Text' ? [event.text] : []))]),
          keeper: {
            home: dirs.workspace,
            runId: 'asks-after-result',
            account: null,
            cleanup: [],
            attachTimeoutMs: 10_000,
            authorize: Effect.void,
            session: {
              threadId,
              messages: [
                { uuid: 'uuid-a', text: 'first message', images: [] },
                { uuid: 'uuid-b', text: 'second message ASKS', images: [] },
              ],
              idleMs: 600_000,
              backgroundPinMs: 1_800_000,
              unansweredMs: 900_000,
              maxWarmIdle: 8,
            },
          },
        }),
      )
      const record = yield* sessionKeeper(dirs.workspace, threadId)
      yield* Effect.addFinalizer(() =>
        Effect.all([
          host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
          host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
        ]),
      )
      const result = yield* Fiber.join(drive).pipe(Effect.timeoutOption('15 seconds'))
      assert.isTrue(Option.isSome(result), `the permission request was never answered; the turn said ${JSON.stringify(yield* Ref.get(said))}`)
      assert.include((yield* Ref.get(said)).join('\n'), 'permission: allow')
    }),
  )
})

describe('a keeper with no hand-over', () => {
  live('stops its CLI when the only turn leaves it, and logs the kill and its caller', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      const runId = 'keeper-end-kill'
      const attached = yield* Deferred.make<number>()
      const drive = yield* Effect.forkChild(
        runExternalProcess(spawner, {
          binary: process.execPath,
          extraArgs: [dirs.fakeCli, '--fake-hang'],
          cwd: dirs.workspace,
          environment: {},
          protocol: claudeCodeProtocol,
          prompt: 'work',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: 'ask',
          register: started => void Deferred.doneUnsafe(attached, Effect.succeed(started.pid ?? 0)),
          unregister: () => undefined,
          onEvents: () => Effect.void,
          keeper: { home: dirs.workspace, runId, account: null, cleanup: [], attachTimeoutMs: 10_000, authorize: Effect.void },
        }),
      )
      const record = yield* keeperOf(dirs.workspace, runId)
      yield* Effect.addFinalizer(() =>
        Effect.all([
          host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
          host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
        ]),
      )
      yield* Deferred.await(attached)
      // No hand-over: the only turn of this keeper leaves, so its CLI must be stopped (no leaked CLI).
      yield* Fiber.interrupt(drive)
      const died = yield* host
        .isAlive(record.childPid ?? 0)
        .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }), Effect.timeoutOption('8 seconds'))
      assert.isTrue(Option.isSome(died), 'a keeper CLI outlived the only turn that held it with no hand-over')
      const logFile = KeeperClient.endLogOf({ path, home: dirs.workspace, runId })
      const lines = yield* Effect.repeat(
        Effect.gen(function* () {
          const text = yield* fs.readFileString(logFile).pipe(Effect.orElseSucceed(() => ''))

          return text.split('\n').filter(line => line !== '')
        }),
        { schedule: Schedule.spaced('100 millis'), until: found => found.length > 0 },
      ).pipe(Effect.timeout('5 seconds'))
      const end = decodeKeeperEnd(lines[lines.length - 1] ?? '')
      assert.isTrue(Option.isSome(end), 'the keeper wrote no end line')
      if (Option.isSome(end)) {
        assert.strictEqual(end.value.cause, 'kill')
        assert.strictEqual(end.value.by, process.pid, 'the end line names the server pid that sent the Kill')
        assert.strictEqual(end.value.keeper, record.pid)
        assert.strictEqual(end.value.runId, runId)
      }
    }),
  )
})

describe('a wake reader sharing a session keeper', () => {
  // A wake reader (control: false) never writes the session's stdin; in one process the session's live turn folds a
  // wake run instead of attaching beside it, so the reader's hold here stands for the reader another server follows.
  live('a live turn leaving beside a wake reader stops its CLI', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const files = yield* filesOf(dirs)
      const claude = yield* shim(dirs, { FAKE_CLI_SPAWNS: files.spawns, FAKE_WARM_GATE: files.gate, FAKE_WARM_INPUTS: files.inputs })
      const threadId = threadIdOf('live-beside-wake')
      const live = yield* Effect.forkChild(
        runExternalProcess(spawner, {
          binary: claude,
          extraArgs: [],
          cwd: dirs.workspace,
          environment: {},
          protocol: claudeCodeProtocol,
          prompt: '',
          sessionId: null,
          model: null,
          exportDir: null,
          approvalMode: 'ask',
          register: () => undefined,
          unregister: () => undefined,
          onEvents: () => Effect.void,
          onReplayed: () => Effect.void,
          keeper: {
            home: dirs.workspace,
            runId: 'live-beside-wake-a',
            account: null,
            cleanup: [],
            attachTimeoutMs: 10_000,
            authorize: Effect.void,
            session: {
              threadId,
              messages: [{ uuid: 'uuid-live', text: 'live message', images: [] }],
              idleMs: 600_000,
              backgroundPinMs: 1_800_000,
              unansweredMs: 900_000,
              maxWarmIdle: 8,
            },
          },
        }),
      )
      const record = yield* sessionKeeper(dirs.workspace, threadId)
      yield* Effect.addFinalizer(() =>
        Effect.all([
          host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
          host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
        ]),
      )
      yield* Effect.repeat(linesOf(files.inputs), { schedule: Schedule.spaced('50 millis'), until: inputs => inputs.length >= 1 }).pipe(
        Effect.timeout('20 seconds'),
      )
      // A wake reader of the same session still holds the keeper when the live turn leaves.
      yield* Effect.sync(() => KeeperTurns.hold({ keeperId: record.runId, runId: 'wake-reader-beside-live', session: true, live: false }))
      yield* Fiber.interrupt(live)
      const died = yield* host
        .isAlive(record.childPid ?? 0)
        .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: alive => alive }), Effect.timeoutOption('8 seconds'))
      assert.isTrue(Option.isSome(died), 'a wake reader kept the CLI running when the live turn left')
      yield* Effect.sync(() => KeeperTurns.release({ keeperId: record.runId, runId: 'wake-reader-beside-live' }))
    }),
  )
})
