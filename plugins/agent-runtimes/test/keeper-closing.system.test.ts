import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Clock, Deferred, Effect, Fiber, FileSystem, Option, Path, Schedule, type Scope, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { claudeCodeProtocol } from '../src/index.ts'
import { KeeperClient } from '../src/keeper/client.ts'
import { dialKeeper } from '../src/keeper/node.ts'
import { decodeKeeperEnd, decodeKeeperFrame, encodeClientFrame, type KeeperRecord, socketLines } from '../src/keeper/wire.ts'
import { runExternalProcess } from '../src/process.ts'
import { scratch, type Scratch } from './harness.ts'

/**
 * A turn that arrives while its thread's warm session closes runs all the same: on that session when the turn was there
 * first, else on a fresh one.
 *
 * Incident 2026-12-24 00:59:13 and 01:07:11: a server making room for a new session read the list of idle ones, then
 * closed them one after another. A turn that started in between attached to a session about to be closed, its message
 * went to a closed stdin, and the run failed (runs 88179076 and e6560a00).
 */
const timeout = 60_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

const linesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).split('\n').filter(line => line !== '')
  })

const threadId = 'closing-thread'

/** One thread whose warm session runs the fake CLI: its turns, the session's keeper and the files the CLI leaves. */
const threadOf = (dirs: Scratch, options: { readonly idleMs: number; readonly holdsExit: boolean; readonly unansweredMs?: number }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const beside = (name: string) => path.join(path.dirname(dirs.home), name)
    const files = { spawns: beside('spawns.log'), inputs: beside('inputs.log'), exit: beside('exit'), task: beside('task') }
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const claude = beside('claude')
    const held = options.holdsExit ? `FAKE_WARM_EXIT_GATE='${files.exit}' ` : ''
    yield* fs.writeFileString(
      claude,
      `#!/bin/sh\nexec env FAKE_CLI_SPAWNS='${files.spawns}' FAKE_WARM_INPUTS='${files.inputs}' FAKE_WARM_TASK_GATE='${files.task}' ${held}'${process.execPath}' '${script}' "$@"\n`,
    )
    yield* fs.chmod(claude, 0o755)
    const turn = (uuid: string, onStart: Effect.Effect<void> = Effect.void, other: { readonly threadId?: string; readonly maxWarmIdle?: number } = {}) =>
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
        askQuestion: () => Effect.succeed([]),
        // The person allows what the CLI asked before this turn joined.
        askMissed: () => Effect.succeed(true),
        register: () => undefined,
        unregister: () => undefined,
        onEvents: () => Effect.void,
        keeper: {
          home: dirs.workspace,
          runId: `closing-${uuid}`,
          account: null,
          cleanup: [],
          attachTimeoutMs: 10_000,
          authorize: Effect.void,
          session: {
            threadId: other.threadId ?? threadId,
            messages: [{ uuid, text: `message ${uuid}`, images: [] }],
            idleMs: options.idleMs,
            backgroundPinMs: 1_800_000,
            unansweredMs: options.unansweredMs ?? 900_000,
            maxWarmIdle: other.maxWarmIdle ?? 8,
            onStart: () => onStart,
          },
        },
      }).pipe(Effect.timeout('30 seconds'))
    const keepers = Effect.gen(function* () {
      const names = yield* fs
        .readDirectory(path.dirname(KeeperClient.recordOf({ path, home: dirs.workspace, runId: 'any' })))
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      const found = yield* Effect.forEach(
        names.filter(name => name.startsWith('session-') && name.endsWith('.json')),
        name => KeeperClient.find({ home: dirs.workspace, runId: name.slice(0, -'.json'.length) }),
      )

      return found.flatMap(record => (Option.isSome(record) ? [record.value] : []))
    })
    yield* Effect.addFinalizer(() =>
      Effect.flatMap(keepers, left =>
        Effect.forEach(left, record =>
          Effect.all([
            host.signalGroup({ pid: record.childPid ?? 0, signal: 'SIGKILL' }).pipe(Effect.ignore),
            host.signal({ pid: record.pid, signal: 'SIGKILL' }).pipe(Effect.ignore),
          ]),
        ),
      ).pipe(Effect.ignore),
    )
    const keeper = Effect.flatMap(keepers, ([record]) => (record === undefined ? Effect.die('the warm session has no keeper') : Effect.succeed(record)))

    return { files, turn, keeper }
  })

/** How a server from before `Hello.reap` asks for room: it connects as a turn does, closes the input and waits for the end. */
const olderReap = (record: KeeperRecord) =>
  Effect.scoped(
    Effect.gen(function* () {
      const conn = yield* socketLines(yield* dialKeeper(record.port))
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: record.token, after: null, pid: process.pid }))
      yield* conn.write(encodeClientFrame({ _tag: 'EndInput' }))
      yield* conn.lines.pipe(
        Stream.takeUntil(line => Option.exists(decodeKeeperFrame(line), frame => frame._tag === 'Exit')),
        Stream.runDrain,
        Effect.ignore,
      )
    }),
  ).pipe(Effect.timeoutOption('3 seconds'))

/** The `Kill` of the server `pid`: a connection of its own, as one that takes over an old run record of the session opens it. */
const killAs = (record: KeeperRecord, pid: number, reader: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const conn = yield* socketLines(yield* dialKeeper(record.port))
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: record.token, after: 0, control: false, pid }))
      yield* conn.write(encodeClientFrame({ _tag: 'Kill', ...(reader ? { reader } : {}) }))
      const frames = yield* conn.lines.pipe(
        Stream.map(line => decodeKeeperFrame(line)),
        Stream.takeUntil(frame => Option.exists(frame, each => each._tag === 'Exit' || each._tag === 'Kept')),
        Stream.runCollect,
      )

      return [...frames].flatMap(frame => (Option.isSome(frame) ? [frame.value._tag] : [])).at(-1)
    }),
  ).pipe(Effect.timeout('15 seconds'))

/** A session's end log. */
const endLog = (home: string, runId: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const lines = yield* linesOf(KeeperClient.endLogOf({ path, home, runId }))

    return lines.flatMap(line => Option.toArray(decodeKeeperEnd(line)))
  })

/** The causes in a session's end log, each with the server that asked. */
const endsOf = (home: string, runId: string) => Effect.map(endLog(home, runId), ends => ends.map(end => ({ cause: end.cause, by: end.by, usedBy: end.usedBy })))

/** Asks for room until the turn before has left: its connection closes a moment after its result, and until then the session is in use by it. */
const askOnceLeft = <A, E, R>(home: string, record: KeeperRecord, ask: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const answer = yield* ask
    const last = (yield* endsOf(home, record.runId)).at(-1)

    return { answer, usedBy: last?.usedBy }
  }).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: asked => asked.usedBy !== 'turn' }))

const askers: ReadonlyArray<{
  readonly by: string
  readonly ask: (record: KeeperRecord) => Effect.Effect<unknown, unknown, NodeServices.NodeServices>
}> = [
  { by: 'a server making room', ask: KeeperClient.reap },
  { by: 'an older server making room', ask: olderReap },
]

/**
 * Incident 2026-12-24: 16 of 36 sessions had their input closed for room while a background task held their CLI. The CLI
 * ran on without reading, so every later message was lost and 11 turns never ended.
 */
describe('a session whose background task works', () => {
  for (const asker of askers)
    live(`stays open when asked by ${asker.by}: its task reports once and the next message is answered`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        const thread = yield* threadOf(dirs, { idleMs: 600_000, holdsExit: false })
        assert.strictEqual((yield* thread.turn('BACKGROUND')).exitCode, 0)
        const record = yield* thread.keeper
        const asked = yield* askOnceLeft(dirs.workspace, record, asker.ask(record))
        assert.strictEqual(asked.usedBy, 'task', 'the log says the task keeps it open')
        yield* fs.writeFileString(thread.files.task, '')
        const reports = yield* KeeperClient.readSpool({ home: dirs.workspace, runId: record.runId }).pipe(
          Effect.map(spool => (Option.isNone(spool) ? [] : spool.value.lines.filter(line => line.text.includes('noted the background result')))),
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.length > 0 }),
          Effect.timeout('10 seconds'),
        )
        assert.lengthOf(reports, 1, 'the task reported once')
        assert.strictEqual((yield* thread.turn('second')).exitCode, 0)
        assert.deepStrictEqual(yield* linesOf(thread.files.inputs), ['BACKGROUND', 'second'])
        assert.lengthOf(yield* linesOf(thread.files.spawns), 1, 'one CLI did it all')
        assert.deepStrictEqual(
          (yield* endsOf(dirs.workspace, record.runId)).at(-1),
          { cause: 'kept', by: process.pid, usedBy: 'task' },
          'the log names who asked',
        )
      }),
    )

  live('is passed over when another thread needs room, and answers its next message', () =>
    Effect.gen(function* () {
      const thread = yield* threadOf(yield* scratch, { idleMs: 600_000, holdsExit: false })
      assert.strictEqual((yield* thread.turn('BACKGROUND')).exitCode, 0)
      assert.strictEqual((yield* thread.turn('other', Effect.void, { threadId: 'other-thread', maxWarmIdle: 1 })).exitCode, 0)
      assert.strictEqual((yield* thread.turn('second')).exitCode, 0)
      assert.deepStrictEqual(yield* linesOf(thread.files.inputs), ['BACKGROUND', 'other', 'second'])
      assert.lengthOf(yield* linesOf(thread.files.spawns), 2, 'one CLI per thread')
    }),
  )

  // The keeper gives a CLI 10 s to end after its input closed, so this test takes as long.
  live('is closed for room when the task only polls, and its CLI really ends', () =>
    Effect.gen(function* () {
      const host = yield* Host
      const dirs = yield* scratch
      const thread = yield* threadOf(dirs, { idleMs: 600_000, holdsExit: false })
      assert.strictEqual((yield* thread.turn('BACKGROUND POLLS')).exitCode, 0)
      const record = yield* thread.keeper
      assert.strictEqual((yield* askOnceLeft(dirs.workspace, record, KeeperClient.reap(record))).answer, 'closed')
      assert.isFalse(yield* host.isAlive(record.childPid ?? 0), 'a CLI held by its poll outlived its closed input')
      assert.strictEqual((yield* thread.turn('second')).exitCode, 0)
      assert.lengthOf(yield* linesOf(thread.files.spawns), 2)
    }),
  )

  live('stays open while a server follows its waiting command, and that server hears the end', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dirs = yield* scratch
      const thread = yield* threadOf(dirs, { idleMs: 600_000, holdsExit: false })
      assert.strictEqual((yield* thread.turn('BACKGROUND POLLS')).exitCode, 0)
      const record = yield* thread.keeper
      const following = yield* Deferred.make<void>()
      const heard = yield* Deferred.make<void>()
      yield* KeeperClient.attach({
        record,
        authorize: Effect.void,
        launch: { input: null, end: false },
        control: false,
        onAttached: () => Effect.asVoid(Deferred.succeed(following, undefined)),
        onLine: () => Effect.void,
        until: text => (text.includes('task_notification') ? Deferred.succeed(heard, undefined) : Effect.succeed(false)),
      }).pipe(Effect.scoped, Effect.forkScoped)
      yield* Deferred.await(following).pipe(Effect.timeout('10 seconds'))
      // Another thread's whole turn passes first, so the first turn's own connection is gone: only the follower is left.
      assert.strictEqual((yield* thread.turn('other', Effect.void, { threadId: 'other-thread' })).exitCode, 0)
      assert.strictEqual(yield* KeeperClient.reap(record), 'kept')
      yield* fs.writeFileString(thread.files.task, '')
      yield* Deferred.await(heard).pipe(Effect.timeout('10 seconds'))
      assert.strictEqual((yield* thread.turn('second')).exitCode, 0)
      assert.lengthOf(yield* linesOf(thread.files.spawns), 2, 'one CLI per thread')
    }),
  )
})

/** A CLI that asks in a turn of its own waits for a person, with no server attached: closing its stdin would lose the request. */
describe('a session that waits for a permission or an answer with nobody attached', () => {
  /** One turn starts a background task and leaves; the task ends (`aloneMs` later), and the CLI asks in a turn of its own. */
  const asking = (options: {
    readonly idleMs: number
    readonly unansweredMs?: number
    readonly aloneMs?: number
    readonly asks?: 'WAKE-ASK' | 'WAKE-QUESTION'
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dirs = yield* scratch
      const thread = yield* threadOf(dirs, { ...options, holdsExit: false })
      const first = `BACKGROUND ${options.asks ?? 'WAKE-ASK'}`
      assert.strictEqual((yield* thread.turn(first)).exitCode, 0)
      const record = yield* thread.keeper
      const printed = (text: string) =>
        KeeperClient.readSpool({ home: dirs.workspace, runId: record.runId }).pipe(
          Effect.map(spool => Option.isSome(spool) && spool.value.lines.some(line => line.text.includes(text))),
        )
      const leftBefore = yield* Clock.currentTimeMillis
      yield* Clock.currentTimeMillis.pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: now => now - leftBefore >= (options.aloneMs ?? 0) }))
      const askedAfter = yield* Clock.currentTimeMillis
      yield* fs.writeFileString(thread.files.task, '')
      yield* printed('can_use_tool').pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: asked => asked }), Effect.timeout('10 seconds'))
      const ends = endsOf(dirs.workspace, record.runId)
      /** The next turn shows the request, the person allows it, and the same CLI goes on. */
      const nextTurnAnswers = (others: ReadonlyArray<string> = []) =>
        Effect.gen(function* () {
          assert.strictEqual((yield* thread.turn('second')).exitCode, 0)
          assert.isTrue(yield* printed('wake permission: allow'), 'the request was still open')
          assert.deepStrictEqual(yield* linesOf(thread.files.inputs), [first, ...others, 'second'])
          assert.lengthOf(yield* linesOf(thread.files.spawns), 1 + others.length, 'one CLI per thread did it all')
        })

      return { dirs, thread, record, ends, askedAfter, nextTurnAnswers }
    })

  for (const asker of askers)
    live(`stays open when asked by ${asker.by}`, () =>
      Effect.gen(function* () {
        const session = yield* asking({ idleMs: 600_000 })
        const asked = yield* askOnceLeft(session.dirs.workspace, session.record, asker.ask(session.record))
        assert.strictEqual(asked.usedBy, 'ask', 'the log says the request keeps it open')
        yield* session.nextTurnAnswers()
      }),
    )

  for (const asks of ['WAKE-ASK', 'WAKE-QUESTION'] as const)
    live(`is passed over when another thread needs room (${asks === 'WAKE-ASK' ? 'a permission' : 'a question'})`, () =>
      Effect.gen(function* () {
        const session = yield* asking({ idleMs: 600_000, asks })
        // Asked until the first turn's connection is gone, so only the request can keep it open below.
        const asked = yield* askOnceLeft(session.dirs.workspace, session.record, KeeperClient.reap(session.record))
        assert.strictEqual(asked.usedBy, 'ask')
        assert.strictEqual((yield* session.thread.turn('other', Effect.void, { threadId: 'other-thread', maxWarmIdle: 1 })).exitCode, 0)
        yield* session.nextTurnAnswers(['other'])
      }),
    )

  live('is not closed as idle before the limit for an unanswered request', () =>
    Effect.gen(function* () {
      const session = yield* asking({ idleMs: 200 })
      // The keeper looks every 250 ms: an idle close is in its end log well within this wait, which ends at once then.
      const ended = yield* session.ends.pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: ends => ends.length > 0 }),
        Effect.timeoutOption('2 seconds'),
      )
      assert.deepStrictEqual(ended, Option.none())
      yield* session.nextTurnAnswers()
    }),
  )

  live('is stopped at the limit for an unanswered request, not at the shorter idle one', () =>
    Effect.gen(function* () {
      const session = yield* asking({ idleMs: 200, unansweredMs: 3_000 })
      const ended = yield* session.ends.pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: ends => ends.length > 0 }),
        Effect.timeout('20 seconds'),
      )
      assert.deepStrictEqual(
        ended.map(end => end.cause),
        ['unanswered'],
      )
    }),
  )

  // The session is alone for longer than the limit before it asks: that takes the limit twice, so the limit is short here.
  live('that asked long after the last server left is kept for the whole limit from its request', () =>
    Effect.gen(function* () {
      const session = yield* asking({ idleMs: 600_000, unansweredMs: 2_000, aloneMs: 2_500 })
      const ended = yield* endLog(session.dirs.workspace, session.record.runId).pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: ends => ends.length > 0 }),
        Effect.timeout('20 seconds'),
      )
      assert.deepStrictEqual(
        ended.map(end => end.cause),
        ['unanswered'],
      )
      const kept = (ended[0]?.at ?? 0) - session.askedAfter
      assert.isAbove(kept, 2_000, 'stopped before its request had the whole limit')
    }),
  )
})

describe('a turn whose session is stopped for the run of another reader', () => {
  const otherServer = process.pid + 1
  const killers = [
    { by: 'another server', pid: otherServer, reader: false },
    { by: 'another server that only read it', pid: otherServer, reader: true },
    { by: 'a wake turn of its own server', pid: process.pid, reader: true },
  ]
  for (const killer of killers)
    live(`goes on in the same CLI when ${killer.by} asks`, () =>
      Effect.gen(function* () {
        const services = yield* Effect.context<NodeServices.NodeServices>()
        const dirs = yield* scratch
        const thread = yield* threadOf(dirs, { idleMs: 600_000, holdsExit: false })
        assert.strictEqual((yield* thread.turn('first')).exitCode, 0)
        const record = yield* thread.keeper
        const second = yield* thread.turn(
          'second',
          Effect.map(killAs(record, killer.pid, killer.reader), last => assert.strictEqual(last, 'Kept')).pipe(Effect.orDie, Effect.provideContext(services)),
        )
        assert.strictEqual(second.exitCode, 0, second.signal ?? '')
        assert.deepStrictEqual((yield* endsOf(dirs.workspace, record.runId)).at(-1), { cause: 'kept', by: killer.pid, usedBy: 'turn' })
        assert.deepStrictEqual(yield* linesOf(thread.files.inputs), ['first', 'second'])
        assert.lengthOf(yield* linesOf(thread.files.spawns), 1, 'one CLI did it all')
      }),
    )

  live('ends with the CLI when its own server stops it', () =>
    Effect.gen(function* () {
      const services = yield* Effect.context<NodeServices.NodeServices>()
      const dirs = yield* scratch
      const thread = yield* threadOf(dirs, { idleMs: 600_000, holdsExit: false })
      assert.strictEqual((yield* thread.turn('first')).exitCode, 0)
      const record = yield* thread.keeper
      yield* thread.turn('second', killAs(record, process.pid, false).pipe(Effect.asVoid, Effect.orDie, Effect.provideContext(services))).pipe(Effect.ignore)
      // The keeper tells the turn that the CLI ended before it writes its own last line.
      const ends = yield* endsOf(dirs.workspace, record.runId).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.length > 0 }))
      assert.deepStrictEqual(ends[0], { cause: 'kill', by: process.pid, usedBy: undefined })
    }),
  )
})

describe('a turn that meets its closing session', () => {
  live('keeps stdin when an older server asks for room while the turn is attached', () =>
    Effect.gen(function* () {
      const thread = yield* threadOf(yield* scratch, { idleMs: 600_000, holdsExit: false })
      assert.strictEqual((yield* thread.turn('first')).exitCode, 0)
      const listed = yield* thread.keeper
      const second = yield* thread.turn(
        'second',
        Effect.map(olderReap(listed), ended => assert.isTrue(Option.isSome(ended), 'the older server is let go at once')).pipe(Effect.orDie),
      )
      assert.strictEqual(second.exitCode, 0, second.signal ?? '')
      assert.deepStrictEqual(yield* linesOf(thread.files.inputs), ['first', 'second'])
      assert.lengthOf(yield* linesOf(thread.files.spawns), 1, 'the turn went on in the session it was attached to')
    }),
  )

  live('keeps the session a server wants to close for room, when the turn attached first', () =>
    Effect.gen(function* () {
      const services = yield* Effect.context<NodeServices.NodeServices>()
      const thread = yield* threadOf(yield* scratch, { idleMs: 600_000, holdsExit: false })
      assert.strictEqual((yield* thread.turn('first')).exitCode, 0)
      // The server's list, read while the session was idle.
      const listed = yield* thread.keeper
      // Between the turn's connection and its message: the moment both lost messages went to a closed stdin.
      const second = yield* thread.turn('second', Effect.asVoid(KeeperClient.reap(listed)).pipe(Effect.provideContext(services)))
      assert.strictEqual(second.exitCode, 0, second.signal ?? '')
      assert.deepStrictEqual(yield* linesOf(thread.files.inputs), ['first', 'second'])
      assert.lengthOf(yield* linesOf(thread.files.spawns), 1, 'the turn went on in the session it was attached to')
    }),
  )

  const closers: ReadonlyArray<{
    readonly by: string
    readonly idleMs: number
    readonly close: (record: KeeperRecord, home: string) => Effect.Effect<unknown, unknown, NodeServices.NodeServices>
  }> = [
    { by: 'a server making room', idleMs: 600_000, close: (record, home) => askOnceLeft(home, record, KeeperClient.reap(record)) },
    { by: 'its own idle timer', idleMs: 200, close: () => Effect.void },
    { by: 'a server that stopped it', idleMs: 600_000, close: record => KeeperClient.stop(record) },
  ]
  for (const closer of closers)
    live(`starts a fresh session when its own is being closed by ${closer.by}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const dirs = yield* scratch
        const thread = yield* threadOf(dirs, { idleMs: closer.idleMs, holdsExit: true })
        assert.strictEqual((yield* thread.turn('first')).exitCode, 0)
        const record = yield* thread.keeper
        const closing = yield* Effect.forkChild(closer.close(record, dirs.workspace).pipe(Effect.ignore))
        // The CLI read the end of its stdin and has not ended yet; a killed one ends at once.
        yield* fs
          .exists(`${thread.files.exit}.closing`)
          .pipe(
            Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: seen => seen }),
            Effect.timeoutOption(closer.by === 'a server that stopped it' ? '10 millis' : '10 seconds'),
          )
        const attached = yield* Deferred.make<void>()
        const second = yield* Effect.forkChild(thread.turn('second', Effect.asVoid(Deferred.succeed(attached, undefined))))
        // A turn that takes the closing session says so here; one that waits for it to leave cannot, so the wait is bounded.
        yield* Deferred.await(attached).pipe(Effect.timeoutOption('2 seconds'))
        yield* fs.writeFileString(thread.files.exit, '')
        const result = yield* Fiber.join(second)
        assert.strictEqual(result.exitCode, 0, result.signal ?? '')
        assert.deepStrictEqual(yield* linesOf(thread.files.inputs), ['first', 'second'], 'the message reached one CLI, once')
        assert.lengthOf(yield* linesOf(thread.files.spawns), 2, 'the closing session was not used again')
        yield* Fiber.join(closing)
      }),
    )
})
