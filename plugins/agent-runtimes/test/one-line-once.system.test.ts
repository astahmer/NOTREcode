import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it, vi } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsList, runsRecover, runsStart, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { harnessProcesses } from '@notrecode/agent-runtime-contracts/harness-processes'
import { ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { ClaudeSessions } from '../src/claude-session.ts'
import { KeeperClient } from '../src/keeper/client.ts'
import { firstBootInSetup, messagesOf, scratch, session } from './harness.ts'
import { countOf, ended, eventually, reapSessions, serverProcess, sessionsOf, shortLease, threadSaying, turnHome, turnsOf } from './turn-home.ts'

/**
 * Two servers drive the turns of one home (`notre serve` and the shared `notre daemon`), and each may read the same warm
 * session: 2,943 messages were stored twice in the six days before 2026-12-23, answers and tool calls included. What one
 * server knows of the lines it read is its own memory, so only the store can say that a line was already posted.
 */
firstBootInSetup()

/** The plugins as a second process has them: every module evaluated again, on a process state of its own. */
const secondServer = Effect.promise(async () => {
  const own = globalThis.__notrecodeProcessState
  globalThis.__notrecodeProcessState = undefined
  vi.resetModules()
  try {
    return (await import('./harness.ts')).session
  } finally {
    globalThis.__notrecodeProcessState = own
  }
})

const wakesOf = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const runs = yield* kernel.invoke(runsList, { kind: 'agent.external.claude-code', threadId, limit: 50 })

    return runs.filter(run => run.runId.startsWith('wake-'))
  })

/**
 * Starts a wake in the server that asks and answers once it is attached: only a line printed from then on is read by it as
 * new. Named here, since a wake the session's own watcher starts runs in whichever server gets to it first.
 */
const readBeside = (runId: string, input: ExternalTurnInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* Effect.forkScoped(kernel.invoke(runsStart, { kind: 'agent.external.claude-code', runId, input, threadId: input.threadId }))
    yield* eventually(`${runId} is attached to the session`, kernel.invoke(harnessProcesses, {}), running => running.some(each => each.runId === runId))
  })

/** Drives two background tasks of one warm session past a reader in each server, then runs `check` on the thread. */
const twoReaders = (check: (threadId: string) => Effect.Effect<void, unknown, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const beside = (name: string) => path.join(path.dirname(dirs.home), name)
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const claude = beside('claude')
    yield* fs.writeFileString(
      claude,
      `#!/bin/sh\nexec env FAKE_WARM_REPORT_USAGE=1 FAKE_WARM_TASK_GATE='${beside('tasks')}' FAKE_WARM_REPORT_GATE='${beside('report')}' '${process.execPath}' '${script}' "$@"\n`,
    )
    yield* fs.chmod(claude, 0o755)
    const options = { ...dirs, mode: 'claude' as const, keepers: true, claudeBinary: claude, runtimeOptions: { claudeSessions: true } }
    const other = yield* secondServer
    yield* session(
      options,
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'two readers' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'start BACKGROUND2 tasks' }] })
        const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
        const detail = yield* kernel.invoke(runsGet, { runId: first.runId })
        assert.strictEqual(detail.state, 'completed', detail.reason ?? '')
        const keeperId = (yield* sessionsOf(dirs.home))[0] ?? ''
        yield* Effect.addFinalizer(() => reapSessions(dirs.home))
        const printed = Option.getOrThrow(yield* KeeperClient.readSpool({ home: dirs.home, runId: keeperId })).lines.length
        const base = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(detail.input)
        // Both armed one line before the session's own watcher, as the two readers of the incident were at two lines (3380 and 3392).
        const input = Schema.decodeUnknownSync(ExternalTurnInput)({ ...base, wake: { keeperId, after: printed - 1 } })
        const attached = yield* Deferred.make<void>()
        const done = yield* Deferred.make<void>()
        // It stays up to the end, as `notre daemon` does beside `notre serve`.
        const reader = yield* Effect.forkChild(
          other(
            options,
            Effect.gen(function* () {
              yield* readBeside('wake-other-server', input)
              yield* Deferred.succeed(attached, undefined)
              yield* Deferred.await(done)
            }).pipe(Effect.scoped),
          ),
        )
        yield* readBeside('wake-this-server', input)
        yield* Effect.raceFirst(Deferred.await(attached), Fiber.join(reader))
        yield* fs.writeFileString(beside('tasks'), '')
        yield* fs.writeFileString(beside('report'), '')
        yield* eventually('the first report is posted', messagesOf(thread.id), messages => countOf(messages, 'noted the background result') > 0)
        // A reader that ends arms the wake for the task still running before its run settles.
        yield* eventually('both readers of the first report ended', wakesOf(thread.id), runs => runs.every(run => run.state === 'completed'))
        yield* fs.writeFileString(beside('tasks-2'), '')
        yield* eventually('the second report is posted', messagesOf(thread.id), messages => countOf(messages, 'noted the second background result') > 0)
        const wakes = yield* eventually('every reader ended', wakesOf(thread.id), runs => runs.every(run => run.state === 'completed'))
        assert.isAtLeast(wakes.length, 2, 'both servers read the session')
        yield* Deferred.succeed(done, undefined)
        yield* Fiber.join(reader)

        yield* check(thread.id)
      }).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** A new message on the thread gets a turn of its own, which completes. */
const nextMessageRuns = (threadId: string, before: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'and now this' }] })
    const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
    assert.deepStrictEqual([run.started, run.state], [true, 'completed'], 'the thread takes a new turn')
    assert.lengthOf(yield* turnsOf(threadId), before + 1)
  })

describe('one message two servers start a turn for', () => {
  it.live(
    'one turn runs: the message reaches the CLI once, its answer is stored once and its usage counted once',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        const here = yield* Deferred.make<void>()
        const go = yield* Deferred.make<void>()
        /** Holds this server's start until the other process is about to start one too. */
        const held = definePlugin({
          id: 'test-holds-start',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsStart).around({
              name: 'held',
              wrap: next => input =>
                input.kind === 'agent.external.claude-code'
                  ? Effect.andThen(Effect.andThen(Deferred.succeed(here, undefined), Deferred.await(go)), next(input))
                  : next(input),
            }),
          ]),
        })
        yield* session(
          { ...home.options, plugins: [held] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadSaying('hello once')
            const other = yield* serverProcess(home.dirs)
            const asked = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true }))
            yield* other.tell({ _tag: 'ask', threadId, wait: true, holdAt: 'start' })
            yield* Deferred.await(here)
            yield* other.next('held')
            // Both have read the thread with no turn on it, and neither has written one.
            yield* Deferred.succeed(go, undefined)
            yield* other.tell({ _tag: 'go' })
            const mine = yield* Fiber.join(asked)
            const theirs = yield* other.next('answer')
            const turns = yield* eventually('every turn ended', turnsOf(threadId), ended)
            assert.strictEqual(mine.runId, theirs.runId, 'both callers are answered with the one turn')
            assert.deepStrictEqual([mine.started, theirs.started].sort(), [false, true], 'one started it, the other joined it')
            assert.deepStrictEqual(
              turns.map(run => run.state),
              ['completed'],
            )
            assert.strictEqual(countOf(yield* messagesOf(threadId), 'echo: '), 1, 'the answer is stored once')
            const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
            const counted = usage.groups.find(group => group.key === threadId)
            // The fake CLI spends 5 output tokens on a turn.
            assert.deepStrictEqual([counted?.calls, counted?.outputTokens], [1, 5], 'the turn is counted once')
            assert.lengthOf(yield* home.read, 1, 'the CLI read the message once')
            yield* nextMessageRuns(threadId, 1)
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two boots of the built-in plugins, one in a process of its own.
    60_000,
  )

  it.live(
    'a server killed after it wrote the turn down and before it drove it: the other runs that turn, and the thread takes the next',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        yield* session(
          { ...home.options, runs: shortLease },
          Effect.gen(function* () {
            const threadId = yield* threadSaying('hello from a server that dies')
            const other = yield* serverProcess(home.dirs)
            yield* other.tell({ _tag: 'ask', threadId, wait: false, holdAt: 'drive' })
            yield* other.next('held')
            yield* other.kill
            assert.deepStrictEqual(
              (yield* turnsOf(threadId)).map(run => run.state),
              ['queued'],
              'the turn is written down and nobody drives it',
            )
            const turns = yield* eventually('the other server ran the turn', turnsOf(threadId), ended)
            assert.deepStrictEqual(
              turns.map(run => run.state),
              ['completed'],
            )
            assert.strictEqual(countOf(yield* messagesOf(threadId), 'echo: '), 1, 'the message is answered once')
            assert.lengthOf(yield* home.read, 1, 'the CLI read the message once')
            yield* nextMessageRuns(threadId, 1)
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two boots of the built-in plugins, one in a process of its own.
    60_000,
  )

  it.live(
    'a server killed in the middle of a turn: the other finishes it, and the thread takes the next',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        yield* session(
          { ...home.options, runs: shortLease },
          Effect.gen(function* () {
            const threadId = yield* threadSaying('a LATE answer')
            const other = yield* serverProcess({ ...home.dirs, runs: shortLease })
            yield* other.tell({ _tag: 'ask', threadId, wait: false })
            yield* eventually('the CLI read the message', home.read, lines => lines.length === 1)
            yield* other.kill
            assert.deepStrictEqual(
              (yield* turnsOf(threadId)).map(run => run.state),
              ['running'],
            )
            yield* home.answerLate
            const turns = yield* eventually('the other server finished the turn', turnsOf(threadId), ended)
            assert.deepStrictEqual(
              turns.map(run => run.state),
              ['completed'],
            )
            assert.strictEqual(countOf(yield* messagesOf(threadId), 'echo: '), 1, 'the message is answered once')
            assert.lengthOf(yield* home.read, 1, 'the CLI read the message once')
            yield* nextMessageRuns(threadId, 1)
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two boots of the built-in plugins, one in a process of its own.
    60_000,
  )
})

/** One warm session, its first turn run by another server and its second by this one: the report of its task wakes both. */
const twoWatchers = (options: { readonly killReader: boolean }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const beside = (name: string) => path.join(path.dirname(dirs.home), name)
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-claude-warm.mjs', import.meta.url))
    const claude = beside('claude')
    yield* fs.writeFileString(
      claude,
      `#!/bin/sh\nexec env FAKE_WARM_TASK_GATE='${beside('tasks')}' FAKE_WARM_REPORT_GATE='${beside('report')}' '${process.execPath}' '${script}' "$@"\n`,
    )
    yield* fs.chmod(claude, 0o755)
    yield* Effect.addFinalizer(() => reapSessions(dirs.home))
    const go = yield* Deferred.make<void>()
    /** The other server's wake reads the session first: this one's starts wait for it. */
    const second = definePlugin({
      id: 'test-goes-second',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(runsStart).around({
          name: 'second',
          wrap: next => input => (input.runId?.startsWith('wake-') === true ? Effect.andThen(Deferred.await(go), next(input)) : next(input)),
        }),
      ]),
    })
    yield* session(
      {
        ...dirs,
        mode: 'claude',
        keepers: true,
        claudeBinary: claude,
        runtimeOptions: { claudeSessions: true },
        runs: shortLease,
        plugins: [second],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const other = yield* serverProcess({ ...dirs, claudeBinary: claude, runs: shortLease })
        const threadId = yield* threadSaying('start a BACKGROUND task')
        yield* other.tell({ _tag: 'ask', threadId, wait: true })
        yield* other.next('answer')
        yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'a question meanwhile' }] })
        assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
        if (!options.killReader) {
          // The other server watches the session for its task, and reads the answer this server's turn already posted.
          const woken = yield* wakesOf(threadId).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 0 }),
            Effect.timeoutOption('3 seconds'),
          )
          assert.isTrue(Option.isNone(woken), 'the answer to a message starts no wake turn')
        }
        yield* fs.writeFileString(beside('tasks'), '')
        const [reader] = yield* eventually("the other server's wake reads the session", wakesOf(threadId), runs => runs.some(run => run.state === 'running'))
        yield* Deferred.succeed(go, undefined)
        const everyRun = kernel.invoke(runsList, { threadId, limit: 100 })
        const asideOf = (runs: Effect.Success<typeof everyRun>) =>
          runs.flatMap(run =>
            run.state === 'waiting' && run.pendingWait?.reason?.detail?.includes('reads the same session') === true ? [run.pendingWait.reason.detail] : [],
          )
        const isWake = (run: { readonly runId: string }) => run.runId.startsWith('wake-')
        const held = yield* eventually("this server's wake started or was put aside", everyRun, runs => runs.filter(isWake).length + asideOf(runs).length === 2)
        assert.deepStrictEqual(
          held.filter(isWake).map(run => run.runId),
          [reader?.runId],
          'one wake reads the session',
        )
        assert.include(asideOf(held)[0], reader?.runId ?? 'none', 'the other says which run it waits for')
        if (options.killReader) yield* other.kill
        yield* fs.writeFileString(beside('report'), '')
        yield* eventually(
          'both wakes ended',
          everyRun,
          each => each.filter(isWake).length === 2 && each.filter(isWake).every(run => RunStates.isTerminal(run.state)),
        )
        // A dead server leaves its "background task is still running" entry, which the next pass of a server ends.
        if (options.killReader) yield* kernel.invoke(runsRecover, {})
        const runs = yield* eventually('every run ended', everyRun, each => each.every(run => RunStates.isTerminal(run.state)))
        assert.deepStrictEqual(
          runs.filter(isWake).map(run => run.state),
          ['completed', 'completed'],
          'the wake that waited ran once',
        )
        assert.strictEqual(countOf(yield* messagesOf(threadId), 'noted the background result'), 1, 'the report is stored once')
      }).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('one session whose report wakes two servers', () => {
  // Two boots of the built-in plugins, one in a process of its own.
  it.live(
    'the answer to a message wakes neither; the report wakes both, and the later wake waits for the first, says so, and then runs',
    () => twoWatchers({ killReader: false }),
    60_000,
  )

  it.live('the server of the first wake dies: its wake is finished here, and the waiting one runs once', () => twoWatchers({ killReader: true }), 60_000)
})

/** Waits until the journal of a run says its CLI's own command reached `phase`. */
const callOf = (runId: string, phase: 'started' | 'succeeded') =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel.stream(runsWatch, { runId }).pipe(
      Stream.takeUntil(({ event }) => event._tag === 'Progress' && event.key === 'toolu-own' && event.phase === phase),
      Stream.runDrain,
      Effect.timeoutOrElse({ duration: '20 seconds', orElse: () => Effect.die(new Error(`${runId}: its command never ${phase}`)) }),
    )
  })

/**
 * Incident 2026-12-24 05:05: a restart left the wake turns of a warm session to another server, whose 30-minute check
 * failed one for a command without a result and stopped the CLI, while a newer turn of the thread was running in it.
 * The clock is real and the limit short: the servers and the CLI are processes of their own.
 */
describe('a wake turn left by a killed server, while the session goes on with a newer turn', () => {
  it.live(
    'its open command passes the limit: its record fails, and the newer turn is answered by the same CLI',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        yield* session(
          // Room for the takeover and the newer message, counted from the start of the command.
          { ...home.options, runs: { ...shortLease, hungCallAfterMillis: 10_000 } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadSaying('start a BACKGROUND task whose report CALLS a command')
            const newer = yield* serverProcess(home.dirs)
            const other = yield* serverProcess({ ...home.dirs, runs: shortLease })
            yield* other.tell({ _tag: 'ask', threadId, wait: true })
            yield* other.next('answer')
            yield* home.report
            yield* home.endTask
            const [wake] = yield* eventually('the wake turn runs', wakesOf(threadId), runs => runs.length > 0)
            const wakeId = wake?.runId ?? ''
            yield* callOf(wakeId, 'started')
            yield* other.kill
            yield* eventually('this server took the wake turn over', kernel.invoke(harnessProcesses, {}), running =>
              running.some(each => each.runId === wakeId),
            )
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'a newer question' }] })
            yield* newer.tell({ _tag: 'ask', threadId, wait: true })
            yield* eventually('the CLI has the newer message', home.read, lines => lines.length === 2)
            const settled = yield* eventually('the wake record is settled', kernel.invoke(runsGet, { runId: wakeId }), run => RunStates.isTerminal(run.state))
            assert.strictEqual(settled.state, 'failed')
            assert.include(settled.reason ?? '', 'toolu-own')
            const ends = yield* eventually('the session was asked to end', home.ends, asked => asked.length > 0)
            assert.deepStrictEqual(ends[0], { cause: 'kept', usedBy: 'turn' }, 'the newer turn keeps the session')
            yield* home.endCall
            yield* newer.next('answer')
            const [live] = (yield* turnsOf(threadId)).filter(run => !run.runId.startsWith('wake-')).toSorted((a, b) => b.createdAt - a.createdAt)
            assert.strictEqual(live?.state, 'completed', live?.reason ?? '')
            assert.strictEqual(countOf(yield* messagesOf(threadId), 'echo: a newer question'), 1, 'it is answered once')
            assert.lengthOf(yield* home.starts, 1, 'one CLI did it all')
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three boots of the built-in plugins, two in processes of their own.
    90_000,
  )

  it.live(
    'its open command passes the limit and no newer turn runs: the CLI is stopped with its command',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        yield* session(
          { ...home.options, runs: { ...shortLease, hungCallAfterMillis: 1000 } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadSaying('start a BACKGROUND task whose report CALLS a command')
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
            yield* home.report
            yield* home.endTask
            const [wake] = yield* eventually('the wake turn runs', wakesOf(threadId), runs => runs.length > 0)
            const wakeId = wake?.runId ?? ''
            const settled = yield* eventually('the wake record is settled', kernel.invoke(runsGet, { runId: wakeId }), run => RunStates.isTerminal(run.state))
            assert.include(settled.reason ?? '', 'toolu-own')
            const ends = yield* eventually('the session ended', home.ends, asked => asked.length > 0)
            assert.strictEqual(ends[0]?.cause, 'kill')
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'its record is settled as soon as the CLI starts the newer message',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        yield* session(
          { ...home.options, runs: shortLease },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadSaying('start a BACKGROUND task')
            const newer = yield* serverProcess(home.dirs)
            const other = yield* serverProcess({ ...home.dirs, runs: shortLease })
            yield* other.tell({ _tag: 'ask', threadId, wait: true })
            yield* other.next('answer')
            yield* home.endTask
            const [wake] = yield* eventually('the wake turn runs', wakesOf(threadId), runs => runs.some(run => run.state === 'running'))
            const wakeId = wake?.runId ?? ''
            yield* other.kill
            yield* eventually('this server took the wake turn over', kernel.invoke(harnessProcesses, {}), running =>
              running.some(each => each.runId === wakeId),
            )
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'a LATE answer' }] })
            yield* newer.tell({ _tag: 'ask', threadId, wait: true })
            yield* eventually('the CLI has the newer message', home.read, lines => lines.length === 2)
            const settled = yield* eventually('the wake record is settled', kernel.invoke(runsGet, { runId: wakeId }), run => RunStates.isTerminal(run.state))
            assert.strictEqual(settled.state, 'completed', settled.reason ?? '')
            const open = (yield* turnsOf(threadId)).filter(run => !RunStates.isTerminal(run.state))
            assert.lengthOf(open, 1, 'only the newer turn is still open')
            assert.isFalse(open[0]?.runId.startsWith('wake-'))
            yield* home.answerLate
            yield* newer.next('answer')
            const live = yield* eventually('the newer turn ended', kernel.invoke(runsGet, { runId: open[0]?.runId ?? '' }), run =>
              RunStates.isTerminal(run.state),
            )
            assert.strictEqual(live.state, 'completed', live.reason ?? '')
            assert.strictEqual(countOf(yield* messagesOf(threadId), 'echo: a LATE answer'), 1, 'it is answered once')
            assert.lengthOf(yield* home.starts, 1, 'one CLI did it all')
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Three boots of the built-in plugins, two in processes of their own.
    90_000,
  )

  it.live(
    'a command it recorded ends in its record too when another reader took the line with the result first',
    () =>
      Effect.gen(function* () {
        const home = yield* turnHome
        yield* session(
          home.options,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadSaying('start a BACKGROUND task whose report CALLS a command')
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
            yield* home.report
            yield* home.endTask
            const [wake] = yield* eventually('the wake turn runs', wakesOf(threadId), runs => runs.length > 0)
            yield* callOf(wake?.runId ?? '', 'started')
            const [keeperId = ''] = yield* sessionsOf(home.dirs.home)
            const record = Option.getOrThrow(yield* KeeperClient.find({ home: home.dirs.home, runId: keeperId }))
            // What a turn of the thread in this process notes for each line it read; far past the lines still to come.
            yield* Effect.sync(() => ClaudeSessions.read({ keeperId, token: record.token, seq: 10_000 }))
            yield* home.endCall
            yield* callOf(wake?.runId ?? '', 'succeeded')
          }).pipe(Effect.scoped),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})

describe('one line of a session read by two servers', () => {
  it.live(
    'two background tasks report to a reader in each server: every line and answer is stored once',
    () =>
      twoReaders(threadId =>
        Effect.gen(function* () {
          const messages = yield* messagesOf(threadId)
          assert.strictEqual(countOf(messages, 'noted the background result'), 1)
          assert.strictEqual(countOf(messages, 'noted the second background result'), 1)
          const positions = messages.flatMap(message => {
            const at = /:(?:retry:)?(\d+\.\d+\/.+)$/.exec(message.correlationId)?.[1]
            return at === undefined ? [] : [`${at} ${message.parts.map(part => (part._tag === 'Extension' ? part.kind : part._tag)).join()}`]
          })
          assert.deepStrictEqual(positions, [...new Set(positions)], 'each position of the session is stored once')
        }),
      ),
    // Two boots of the built-in plugins, the second with its modules loaded again.
    60_000,
  )

  it.live(
    'a report that names what it spent since the last one is counted once, whichever server read it',
    () =>
      twoReaders(threadId =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          const counted = usage.groups.find(group => group.key === threadId)
          // The fake CLI spends 5 output tokens on the turn and on each report.
          assert.deepStrictEqual([counted?.calls, counted?.outputTokens], [3, 15], 'the turn and the two reports are each counted once')
        }),
      ),
    // Two boots of the built-in plugins, the second with its modules loaded again.
    60_000,
  )
})
