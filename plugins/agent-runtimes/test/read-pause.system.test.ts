import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsStop } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { messagesSend } from '@notrecode/threads/contracts'
import { Deferred, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ClaudeSessions } from '../src/claude-session.ts'
import { KeeperClient } from '../src/keeper/client.ts'
import { firstBootInSetup, messagesOf, session, textOf } from './harness.ts'
import { eventually, sessionsOf, threadSaying, turnHome, turnsOf } from './turn-home.ts'

/**
 * A turn reads what its session printed in pieces, and the server does other work in between. A person's message that
 * arrives in such a pause must wait for the turn that reads, whose own lines may still be printed meanwhile.
 */
firstBootInSetup()

/**
 * Where the first turn is held in its read, and what becomes of it: it goes on, a person stops it there, or its file is
 * gone by then.
 */
type Held = 'before the first piece' | 'between two pieces' | 'stopped between two pieces' | 'its file is gone'

/** Holds the first read of a session's file that starts once `arm` ran. */
const heldRead = (at: Held) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    let armed = false
    const hold = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(go))
    const files = (real: FileSystem.FileSystem) =>
      FileSystem.FileSystem.of({
        ...real,
        open: (name, options) =>
          Effect.gen(function* () {
            const opened = yield* real.open(name, options)
            if (!armed || !name.endsWith('.spool.jsonl')) return opened
            armed = false
            if (at === 'its file is gone') return yield* Effect.andThen(hold, real.open(`${name}.gone`, options))
            if (at === 'before the first piece') {
              yield* hold
              return opened
            }
            let pieces = 0
            // The file is short: small pieces make it many.
            const readAlloc = () =>
              Effect.suspend(() => {
                pieces += 1
                return pieces === 2 ? Effect.andThen(hold, opened.readAlloc(256)) : opened.readAlloc(256)
              })

            return Object.create(opened, { readAlloc: { value: readAlloc } })
          }),
      })

    return { files, arm: Effect.sync(() => (armed = true)), reached: Deferred.await(reached), go: Deferred.succeed(go, undefined) }
  })

const decodeWatch = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ cli: Schema.Int, taskIds: Schema.Array(Schema.String) })))

/** The watches a home's sessions left on disk: the keeper process each one follows, and the tasks it waits for. */
const watchesOf = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(home, 'agent-runtimes', 'keepers')
  const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.wake.json'))
  // One that ends is removed between the list and its read.
  const read = yield* Effect.forEach(names, name => Effect.option(fs.readFileString(path.join(directory, name))))

  return yield* Effect.forEach(read.flatMap(Option.toArray), text => decodeWatch(text))
})

const racing = (at: Held) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* turnHome
    const read = yield* heldRead(at)
    yield* session(
      { ...home.options, files: read.files },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = yield* threadSaying('start a BACKGROUND task')
        assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
        const keeperId = (yield* sessionsOf(home.dirs.home))[0] ?? ''
        yield* read.arm
        yield* home.endTask
        yield* read.reached.pipe(Effect.timeout('20 seconds'))
        const reading = (yield* turnsOf(threadId)).filter(run => run.state === 'running').map(run => run.runId)
        assert.lengthOf(reading, 1)
        assert.match(reading[0] ?? '', /^wake-/, 'the turn that started by itself reads')

        yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'a question meanwhile' }] })
        const asked = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
        assert.isTrue(asked.started)
        yield* eventually(
          "the message's turn waits for the one that reads",
          Effect.sync(() => ClaudeSessions.startingIn(threadId)),
          users => users === 2,
        )
        // Saved and taken on at once, whatever holds the turn: that is what a page shows of it.
        assert.include(
          (yield* messagesOf(threadId)).map(message => textOf([message]).trim()),
          'a question meanwhile',
        )
        assert.strictEqual((yield* turnsOf(threadId)).find(run => run.runId === asked.runId)?.state, 'running')
        // The file grows under the held read.
        yield* home.report
        const spool = KeeperClient.spoolOf({ path, home: home.dirs.home, runId: keeperId })
        yield* eventually('the report is printed', fs.readFileString(spool), text => text.includes('noted the background result'))
        assert.lengthOf(yield* home.read, 1, 'the CLI has not been given the message')
        const stopped = at === 'stopped between two pieces'
        // A stop is written down at once and ends the turn when it has read its session.
        if (stopped) yield* kernel.invoke(runsStop, { runId: reading[0] ?? '' })
        yield* read.go

        const runs = yield* eventually('every turn ended', turnsOf(threadId), all => all.every(run => RunStates.isTerminal(run.state)))
        yield* eventually("the session's report is stored", messagesOf(threadId), all =>
          all.some(message => textOf([message]).trim() === 'noted the background result'),
        )
        // What the session printed after the stop is stored by a run of its own, or by the message's turn if that reads it first.
        const others = runs.filter(run => run.runId === reading[0] || !run.runId.startsWith('wake-'))
        assert.isTrue(runs.every(run => others.includes(run) || run.state === 'completed'))
        assert.isAtMost(runs.length - others.length, stopped ? 1 : 0)
        assert.deepStrictEqual(others.map(run => [run.runId === reading[0], run.state]).toSorted(), [
          [false, 'completed'],
          [false, 'completed'],
          [true, stopped ? 'cancelled' : 'completed'],
        ])
        const history = (yield* messagesOf(threadId)).map(message => textOf([message]).trim())
        const said = [
          'start a BACKGROUND task',
          'echo: start a BACKGROUND task',
          'a question meanwhile',
          'noted the background result',
          'echo: a question meanwhile',
        ]
        assert.deepStrictEqual(
          history.filter(text => said.includes(text)),
          said,
          'each message once, in order',
        )
        assert.strictEqual(ClaudeSessions.startingIn(threadId), 0, 'no turn holds the lock or waits for it')
        assert.lengthOf(yield* home.read, 2, 'the CLI read each message once')
        // A stop interrupts the turn alone: the CLI stays, and the message goes to the same process.
        assert.lengthOf(yield* home.starts, 1, 'one CLI ran the whole session')
        assert.deepStrictEqual(yield* sessionsOf(home.dirs.home), [keeperId], 'one session, the one the thread began with')
        const results = (yield* fs.readFileString(spool)).split('\\"type\\":\\"result\\"').length - 1
        assert.strictEqual(results, 3, 'the CLI ended each of its three turns, the stopped one too')
        const live = (yield* Effect.forEach(yield* sessionsOf(home.dirs.home), runId => KeeperClient.find({ home: home.dirs.home, runId }))).flatMap(
          Option.toArray,
        )
        assert.lengthOf(live, 1)
        yield* eventually(
          'only the open session is watched, for no task',
          watchesOf(home.dirs.home),
          watches => watches.length === 1 && watches.every(watch => watch.taskIds.length === 0 && watch.cli === live[0]?.pid),
        )
      }).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** The number of a line in a session's file. */
const decodeSeq = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ seq: Schema.Int })))

/** The message's own turn is held in its read, after it took the session over, while the CLI prints its report. */
const reportMeanwhile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* turnHome
  const read = yield* heldRead('before the first piece')
  yield* session(
    { ...home.options, files: read.files },
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* threadSaying('start a BACKGROUND task')
      assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
      const keeperId = (yield* sessionsOf(home.dirs.home))[0] ?? ''
      yield* home.endTask
      yield* eventually('the turn that started by itself runs', turnsOf(threadId), all =>
        all.some(run => run.runId.startsWith('wake-') && run.state === 'running'),
      )
      const spool = KeeperClient.spoolOf({ path, home: home.dirs.home, runId: keeperId })
      const token = Option.getOrUndefined(yield* KeeperClient.find({ home: home.dirs.home, runId: keeperId }))?.token ?? ''
      // The last line the CLI prints before its report: a turn that read it over its connection reads the file no more.
      yield* eventually(
        'it reads the session as it is printed',
        Effect.map(fs.readFileString(spool), text => {
          const [, ...after] = text.split('task_notification')
          const last = after
            .join('')
            .split('\n')
            .find(line => line.includes('background_tasks_changed'))
          return { seq: last === undefined ? undefined : decodeSeq(last).seq, read: ClaudeSessions.lastRead({ keeperId, token }) }
        }),
        ({ seq, read: at }) => seq !== undefined && at !== undefined && at >= seq,
      )

      yield* read.arm
      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'a question meanwhile' }] })
      yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
      yield* read.reached.pipe(Effect.timeout('20 seconds'))
      yield* home.report
      yield* eventually('the report is printed', fs.readFileString(spool), text => text.includes('noted the background result'))
      yield* read.go

      yield* eventually('every turn ended', turnsOf(threadId), all => all.every(run => RunStates.isTerminal(run.state)))
      const said = ['a question meanwhile', 'noted the background result', 'echo: a question meanwhile']
      assert.deepStrictEqual(
        (yield* messagesOf(threadId)).map(message => textOf([message]).trim()).filter(text => said.includes(text)),
        said,
        'the report is stored once, before the answer',
      )
    }).pipe(Effect.scoped),
  )
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/**
 * Holds the watcher of the first turn's background task before it looks at the session: the first look at the keeper's
 * record after the pending wake was written down.
 */
const heldWatcher = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>()
  const go = yield* Deferred.make<void>()
  let pending: string | undefined
  let held = false
  const files = (real: FileSystem.FileSystem) =>
    FileSystem.FileSystem.of({
      ...real,
      writeFileString: (name, data, options) =>
        Effect.tap(real.writeFileString(name, data, options), () =>
          Effect.sync(() => {
            if (name.endsWith('.wake.json')) pending ??= name
          }),
        ),
      readFileString: (name, encoding) =>
        Effect.gen(function* () {
          if (pending !== undefined && !held && /session-[^/]*\.json$/.test(name) && !name.endsWith('.wake.json')) {
            held = true
            yield* Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(go))
          }
          return yield* real.readFileString(name, encoding)
        }),
    })

  return { files, reached: Deferred.await(reached), go: Deferred.succeed(go, undefined), pending: () => pending ?? '' }
})

/** The CLI prints its whole report while no turn reads the session, and a person's turn begins before the watcher sees it. */
const reportUnread = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* turnHome
  const watcher = yield* heldWatcher
  yield* session(
    { ...home.options, files: watcher.files },
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const threadId = yield* threadSaying('start a BACKGROUND task')
      assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
      yield* watcher.reached.pipe(Effect.timeout('20 seconds'))
      const keeperId = (yield* sessionsOf(home.dirs.home))[0] ?? ''
      yield* home.endTask
      yield* home.report
      const spool = KeeperClient.spoolOf({ path, home: home.dirs.home, runId: keeperId })
      // The echo's result and the report's.
      yield* eventually('the whole report is printed', fs.readFileString(spool), text => text.split('\\"type\\":\\"result\\"').length === 3)

      yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'a LATE question' }] })
      const asked = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
      yield* eventually("the person's turn reads its own lines", messagesOf(threadId), all =>
        all.some(message => textOf([message]).trim() === 'echo: a LATE question'),
      )
      yield* watcher.go
      yield* eventually('the watcher leaves the session to it', fs.exists(watcher.pending()), exists => !exists)
      assert.strictEqual(
        (yield* turnsOf(threadId)).find(run => run.runId === asked.runId)?.state,
        'running',
        "the report's own result does not end the person's turn",
      )
      yield* home.answerLate

      const runs = yield* eventually('every turn ended', turnsOf(threadId), all => all.every(run => RunStates.isTerminal(run.state)))
      assert.deepStrictEqual(
        runs.map(run => run.state),
        ['completed', 'completed'],
        'no turn started by itself',
      )
      const said = ['a LATE question', 'noted the background result', 'echo: a LATE question']
      assert.deepStrictEqual(
        (yield* messagesOf(threadId)).map(message => textOf([message]).trim()).filter(text => said.includes(text)),
        said,
        'the report is stored once, before the answer',
      )
    }).pipe(Effect.scoped),
  )
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('a message that arrives while a turn that started by itself reads the session', () => {
  // A boot of the built-in plugins and three turns.
  it.live('before the first piece', () => racing('before the first piece'), 60_000)
  it.live('between two pieces', () => racing('between two pieces'), 60_000)
  it.live('and is stopped there', () => racing('stopped between two pieces'), 60_000)
  it.live('and finds its file gone', () => racing('its file is gone'), 60_000)
  it.live('and the report is printed as the next turn reads', () => reportMeanwhile, 60_000)
  it.live('and no turn read the report before it', () => reportUnread, 60_000)
})
