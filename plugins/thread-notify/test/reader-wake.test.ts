import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { questionsAnswer, questionsList } from '@notrecode/agent-loop/questions'
import { agentDelegate } from '@notrecode/delegation'
import { goalsBlock, goalsCreate } from '@notrecode/goals/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsInvoke } from '@notrecode/models/contracts'
import type { ModelRequest } from '@notrecode/models/contracts'
import { awaitEvent, runKind, RunStates, runsCancel, runsGet, runsList, runsStart, WaitOutcome } from '@notrecode/runs'
import { type Message, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { Deferred, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { threadsMute, threadsSubscriptions } from '../src/contracts.ts'
import { ReaderWake } from '../src/reader-wake.ts'
import { agentOn, agentThread, nextNotice, noticeFeed, noticesOf, prompt, scratch, session, settled, textOf } from './harness.ts'

const timeout = 45_000
const startTime = 1_800_000_000_000
const decodeNoticeWake = Schema.decodeUnknownOption(Schema.Struct({ wake: Schema.Boolean }))

/** A notice's `wake` field as its Extension part carries it. */
const wakeOf = (message: Message) => {
  const part = message.parts.find(part => part._tag === 'Extension' && part.kind === 'thread-notify.notice')
  if (part?._tag !== 'Extension') return undefined
  const decoded = decodeNoticeWake(part.data)

  return decoded._tag === 'Some' ? decoded.value.wake : undefined
}

const userText = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [String(message.content)] : [])).join('\n')

/** Waits until `done` holds, yielding between reads so the event bus and forked fibers run, and fails with `what` if it never does. */
const waitFor = <A, E, R>(what: string, read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  Effect.gen(function* () {
    let value = yield* read
    for (let tries = 0; !done(value); tries++) {
      if (tries >= 20_000) return yield* Effect.die(new Error(`waiting for ${what} timed out`))
      yield* Effect.yieldNow
      value = yield* read
    }

    return value
  })

const turnsOf = (kernel: KernelShape, thread: string) => kernel.invoke(runsList, { threadId: thread, kind: 'agent.turn' })

const waitTurns = (kernel: KernelShape, thread: string, count: number) =>
  waitFor(`${String(count)} turns of ${thread}`, turnsOf(kernel, thread), runs => runs.length >= count)

const waitNotices = (kernel: KernelShape, thread: string, count: number) =>
  waitFor(`${String(count)} notices in ${thread}`, noticesOf(kernel, thread), notices => notices.length >= count)

/** A model call whose prompt matches `match` waits until `release` before reaching the provider. */
const holdModel = (options: {
  readonly id: string
  readonly match: string
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}) =>
  definePlugin({
    id: `fixture-model-hold-${options.id}`,
    version: '1.0.0',
    setup: Effect.sync(() => {
      let held = false
      return [
        contribute(modelsInvoke).around({
          name: 'hold',
          band: 'outermost',
          wrap: next => request => {
            if (held || !userText(request).includes(options.match)) return next(request)
            held = true
            return Stream.unwrap(
              Deferred.succeed(options.reached, undefined).pipe(
                Effect.andThen(Deferred.await(options.release)),
                Effect.map(() => next(request)),
              ),
            )
          },
        }),
      ]
    }),
  })

/** A fixture tool that holds its call until `release`, so a turn has a second model call after the notices land. */
const ping = defineOperation({
  id: 'fixture.ping',
  kind: 'mutation',
  description: 'Answers ok: a fixture tool for a multi-step turn. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
})

const gatedPing = (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-gated-ping',
    version: '1.0.0',
    operations: [ping],
    setup: Effect.succeed([
      contribute(ping).impl({
        name: 'fixture',
        run: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(reached, undefined)
            yield* Deferred.await(release)

            return { ok: true }
          }),
      }),
    ]),
  })

/** Stops the notifier inside its agent.run wake, after the notice was posted and marked waiting. */
const stopsAtWake = (reached: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-stops-notifier-wake',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentRun).around({
        name: 'stop at wake',
        wrap: next => input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation

            return invocation.participant.id === 'thread-notify'
              ? yield* Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
              : yield* next(input)
          }),
      }),
    ]),
  })

/** A thread fact with only a dev server job under `jobs`, standing in for the processes plugin's count. */
const devServerFacts = (which: { thread: string }) =>
  definePlugin({
    id: 'fixture-dev-server-facts',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsFacts).finalize({
        name: 'zz-fixture-dev-server',
        band: 'resilience',
        map: output =>
          Effect.succeed({
            facts: output.facts.map(fact => (fact.thread === which.thread ? { ...fact, jobs: 1 } : fact)),
          }),
      }),
    ]),
  })

/** A CLI turn kind run by a fixture runtime: answers, or holds until cancelled. */
const externalKind = 'agent.external.fixture'

const externalRuntime = (held: Deferred.Deferred<void>, release?: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-external-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: externalKind,
        description: 'A fixture CLI turn.',
        input: Schema.Struct({ threadId: Schema.String, mode: Schema.Literals(['answer', 'hold']) }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: input =>
          Effect.gen(function* () {
            if (input.mode === 'hold') {
              yield* Deferred.succeed(held, undefined)
              if (release === undefined) return yield* Effect.never
              yield* Deferred.await(release)

              return {}
            }

            return {}
          }),
      }),
    ]),
  })

/** A CLI background-work run waiting on its named jobs event, as an external runtime journals one. */
const backgroundKind = 'agent.external.fixture.background'

const backgroundRuntime = definePlugin({
  id: 'fixture-background-runtime',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: backgroundKind,
      description: 'A fixture background command waiting on its jobs.',
      input: Schema.Struct({ threadId: Schema.String, event: Schema.String, tasks: Schema.Number }),
      output: WaitOutcome,
      startOperation: agentRun.id,
      run: input => awaitEvent(input.event, { key: 'event' }),
    }),
  ]),
})

const TriggerCreated = Schema.Struct({ id: Schema.String })

const createWakeTrigger = (kernel: KernelShape, input: { readonly name: string; readonly threadId: string; readonly source: Schema.Json }) =>
  Effect.map(
    kernel.invokeEncoded('triggers.create', {
      name: input.name,
      source: input.source,
      action: { _tag: 'Wake', threadId: input.threadId },
    }),
    value => Schema.decodeUnknownSync(TriggerCreated)(value),
  )

const superviseTriggers = (kernel: KernelShape) =>
  Effect.forkScoped(
    kernel.streamEncoded('triggers.run', {}).pipe(
      Stream.runDrain,
      Effect.catchCause(() => Effect.void),
    ),
  )

const ChildInfo = Schema.Struct({
  threadId: Schema.String,
  state: Schema.String,
  reported: Schema.Boolean,
  current: Schema.String,
})

const childrenOf = (kernel: KernelShape, threadId: string) =>
  Effect.map(kernel.invokeEncoded('agent.children', { threadId, limit: 500 }), value => Schema.decodeUnknownSync(Schema.Array(ChildInfo))(value))

const writeHomeConfig = (home: string, config: Schema.Json) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(config))
  }).pipe(Effect.provide(NodeServices.layer))

const captureDatabase = (database: Deferred.Deferred<SqlClient.SqlClient>) =>
  definePlugin({
    id: 'fixture-database-probe',
    version: '1.0.0',
    setup: Effect.gen(function* () {
      yield* Deferred.succeed(database, yield* SqlClient.SqlClient)

      return []
    }),
  })

/** One row per recorded notice: its waiting flag and the seq of the message it posted. */
const waitingRows = (sql: SqlClient.SqlClient, subscriber: string) =>
  sql<{
    readonly waiting: number
    readonly message_seq: number | null
  }>`SELECT waiting, message_seq FROM thread_turn_notices WHERE subscriber_thread = ${subscriber} AND notice IS NOT NULL ORDER BY claimed_at, rowid`.pipe(
    Effect.map(rows => rows.map(row => ({ waiting: row.waiting, seq: row.message_seq }))),
  )

/** Completes a watched thread's turn so one notice lands in `lead`. */
const noticeFromChild = (kernel: KernelShape, creator: string, title: string, text: string) =>
  Effect.gen(function* () {
    const child = yield* agentThread(kernel, { creator, title })
    yield* prompt(kernel, child.id, text)

    return child
  })

describe('thread-notify: when a waiting notice wakes its reader', () => {
  it.effect(
    'a sleeping reader with nothing armed wakes exactly once for a completed turn',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Fix the parser' })
            const feed = yield* noticeFeed(kernel, lead.id)

            yield* prompt(kernel, child.id, 'fix it')
            const notice = yield* nextNotice(feed)
            assert.include(textOf(notice), 'status: completed')
            assert.strictEqual(wakeOf(notice), false, 'a waiting notice carries wake:false')

            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the reader is woken exactly once')
            assert.lengthOf(yield* noticesOf(kernel, lead.id), 1)
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a reader turn running while five completed turns arrive is not woken meanwhile, and ends normally with one turn after it',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['answer'] })
        yield* session(
          { home: dirs.home, script, plugins: [externalRuntime(held, release)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Five turns' })
            yield* Effect.forkChild(
              kernel.invoke(runsStart, { kind: externalKind, input: { threadId: lead.id, mode: 'hold' }, threadId: lead.id, runId: 'reader-turn' }),
            )
            yield* Deferred.await(held)

            yield* Effect.forEach([1, 2, 3, 4, 5], index => prompt(kernel, child.id, `job ${String(index)}`), { discard: true })
            yield* waitNotices(kernel, lead.id, 5)
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'no turn started meanwhile')

            yield* Deferred.succeed(release, undefined)
            yield* waitFor('the reader turn to end', kernel.invoke(runsGet, { runId: 'reader-turn' }), run => run.state === 'completed')
            yield* waitTurns(kernel, lead.id, 1)
            yield* waitFor(
              'the follow-up turn to end',
              turnsOf(kernel, lead.id),
              runs => runs.length >= 1 && runs.every(run => RunStates.isTerminal(run.state)),
            )
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the turn that read none leaves exactly one turn to read them')
            assert.lengthOf(yield* noticesOf(kernel, lead.id), 5)
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a force-cancelled reader is not started again; its waiting rows stay and a later turn reads and clears them',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const database = yield* Deferred.make<SqlClient.SqlClient>()
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['answer'] })
        yield* session(
          {
            home: dirs.home,
            script,
            plugins: [holdModel({ id: 'lead-cancelled', match: 'lead work', reached, release }), captureDatabase(database)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Five turns' })
            yield* kernel.invoke(messagesSend, { thread: lead.id, parts: [{ _tag: 'Text', text: 'lead work' }] })
            const running = yield* kernel.invoke(agentRun, { threadId: lead.id })
            yield* Deferred.await(reached)
            yield* Effect.forEach([1, 2, 3, 4, 5], index => prompt(kernel, child.id, `job ${String(index)}`), { discard: true })
            yield* waitNotices(kernel, lead.id, 5)
            yield* TestClock.adjust('1 second')

            yield* kernel.invoke(runsCancel, { runId: running.runId, reason: 'stopped before reading', force: true })
            yield* waitFor('the lead turn to be cancelled', kernel.invoke(runsGet, { runId: running.runId }), run => run.state === 'cancelled')
            yield* Effect.repeat(Effect.yieldNow, { times: 200 })
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'a force-cancelled reader is not restarted')

            const sql = yield* Deferred.await(database)
            const still = yield* waitingRows(sql, lead.id)
            assert.deepStrictEqual(
              still.map(row => row.waiting),
              [1, 1, 1, 1, 1],
              'its notices stay waiting',
            )

            yield* prompt(kernel, lead.id, 'read them now')
            yield* waitFor('the later turn to end', turnsOf(kernel, lead.id), runs => runs.length === 2 && runs.every(run => RunStates.isTerminal(run.state)))
            yield* waitFor('the waiting rows to clear', waitingRows(sql, lead.id), rows => rows.every(row => row.waiting === 0))
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 2, 'the later turn reads them and no turn follows')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a turn that reads a waiting notice clears it while the reader is armed, so the arm going away starts no turn',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const database = yield* Deferred.make<SqlClient.SqlClient>()
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script, plugins: [captureDatabase(database)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* superviseTriggers(kernel)
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const trigger = yield* createWakeTrigger(kernel, {
              name: 'wake later',
              threadId: lead.id,
              source: { type: 'timer', config: { after: '20 minutes' } },
            })
            yield* noticeFromChild(kernel, lead.id, 'Watched child', 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'armed by the clock wake')

            yield* prompt(kernel, lead.id, 'please read it')
            const sql = yield* Deferred.await(database)
            yield* waitFor('the waiting rows to clear', waitingRows(sql, lead.id), rows => rows.every(row => row.waiting === 0))
            yield* kernel.invokeEncoded('triggers.disable', { id: trigger.id })
            yield* TestClock.adjust('19 minutes')
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'no further turn once the arm is gone')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a reader turn that read the notices needs no other turn: NothingToRun only after a turn read them',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const seenNotices: Array<string> = []
        const script = (request: ModelRequest) => {
          const text = userText(request)
          if (text.includes('[thread notice]')) {
            if (text.includes('lead work')) seenNotices.push(text)
            return { text: ['lead finished'] }
          }
          if (text.includes('lead work')) return { toolCalls: [{ name: 'fixture_ping', params: {} }] }
          return { text: ['child done'] }
        }
        yield* session(
          {
            home: dirs.home,
            script,
            agent: { tools: ['fixture.ping'] },
            plugins: [gatedPing(reached, release)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Five turns' })
            yield* kernel.invoke(messagesSend, { thread: lead.id, parts: [{ _tag: 'Text', text: 'lead work' }] })
            const running = yield* kernel.invoke(agentRun, { threadId: lead.id })
            yield* Deferred.await(reached)

            yield* Effect.forEach([1, 2, 3, 4, 5], index => prompt(kernel, child.id, `job ${String(index)}`), { discard: true })
            yield* waitNotices(kernel, lead.id, 5)
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'no turn started while the reader turn runs')

            yield* Deferred.succeed(release, undefined)
            yield* settled(kernel, running.runId)
            yield* TestClock.adjust('1 second')
            assert.isAtLeast(seenNotices.filter(text => text.includes('[thread notice]')).length, 1, 'the second model call of the same turn read the notices')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'no second turn for notices the turn read')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a running subagent keeps the reader asleep for a waiting notice',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const script = (request: ModelRequest) => (userText(request).includes('long child') ? { text: ['child finished'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script, plugins: [holdModel({ id: 'long-child', match: 'long child', reached, release })] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            yield* kernel.invoke(agentDelegate, { tasks: [{ task: 'long child', title: 'long' }] }).pipe(withInvocation(agentOn(lead.id)))
            yield* waitFor('the long child to work', childrenOf(kernel, lead.id), children => children.some(child => child.current === 'working'))

            yield* noticeFromChild(kernel, lead.id, 'Watched child', 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'a running subagent keeps the reader asleep')
            yield* Deferred.succeed(release, undefined)
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a queued subagent keeps the reader asleep for a waiting notice',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        yield* writeHomeConfig(dirs.home, { plugins: { builtin: { runs: { config: { maxRunningTurns: 2 } } } } })
        const watchedReached = yield* Deferred.make<void>()
        const watchedRelease = yield* Deferred.make<void>()
        const holderReached = yield* Deferred.make<void>()
        const holderRelease = yield* Deferred.make<void>()
        const script = (request: ModelRequest) => {
          const text = userText(request)
          if (text.includes('watched job')) return { text: ['watched done'] }
          if (text.includes('hold a slot')) return { text: ['held'] }
          return { text: ['child done'] }
        }
        yield* session(
          {
            home: dirs.home,
            script,
            plugins: [
              holdModel({ id: 'watched', match: 'watched job', reached: watchedReached, release: watchedRelease }),
              holdModel({ id: 'holder', match: 'hold a slot', reached: holderReached, release: holderRelease }),
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const watched = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            const holder = yield* kernel.invoke(threadsCreate, { title: 'Holder' })
            yield* noticeFeed(kernel, lead.id)

            // Both slots of the installation are taken, so the delegated child's turn waits in line.
            yield* kernel.invoke(messagesSend, { thread: watched.id, parts: [{ _tag: 'Text', text: 'watched job' }] })
            yield* kernel.invoke(agentRun, { threadId: watched.id })
            yield* Deferred.await(watchedReached)
            yield* kernel.invoke(messagesSend, { thread: holder.id, parts: [{ _tag: 'Text', text: 'hold a slot' }] })
            yield* kernel.invoke(agentRun, { threadId: holder.id })
            yield* Deferred.await(holderReached)

            yield* kernel.invoke(agentDelegate, { tasks: [{ task: 'queued child', title: 'queued' }] }).pipe(withInvocation(agentOn(lead.id)))
            yield* waitFor('the queued child', childrenOf(kernel, lead.id), children => children.some(child => child.state === 'queued'))

            // The watched turn ends and its completed turn posts a waiting notice while the subagent is still queued.
            yield* Deferred.succeed(watchedRelease, undefined)
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'a queued subagent keeps the reader asleep')
            yield* Deferred.succeed(holderRelease, undefined)
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a far timer and a watch do not arm the reader, so a waiting notice wakes it exactly once',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            yield* createWakeTrigger(kernel, { name: 'far timer', threadId: lead.id, source: { type: 'timer', config: { after: '2 hours' } } })
            yield* createWakeTrigger(kernel, { name: 'a watch', threadId: lead.id, source: { type: 'thread', config: { threadId: child.id } } })

            yield* prompt(kernel, child.id, 'job')
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'woken exactly once')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a clock wake in 20 minutes keeps the reader asleep now, and its turn reads the notice with no second turn',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* superviseTriggers(kernel)
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            yield* createWakeTrigger(kernel, { name: 'wake later', threadId: lead.id, source: { type: 'timer', config: { after: '20 minutes' } } })

            yield* prompt(kernel, child.id, 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'not woken before the clock wake is due')

            yield* TestClock.adjust('19 minutes')
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no wake turn'))
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the clock wake reads the notice and no second turn follows')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a clock wake cancelled before it is due wakes the reader at the re-check',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* superviseTriggers(kernel)
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            const trigger = yield* createWakeTrigger(kernel, {
              name: 'wake later',
              threadId: lead.id,
              source: { type: 'timer', config: { after: '20 minutes' } },
            })

            yield* prompt(kernel, child.id, 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'not woken while the clock wake is armed')

            yield* kernel.invokeEncoded('triggers.disable', { id: trigger.id })
            yield* TestClock.adjust('19 minutes')
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'woken at the re-check')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a pending background job keeps the reader asleep; only a dev server under jobs wakes it',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script, plugins: [backgroundRuntime] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const started = yield* kernel.invoke(runsStart, {
              kind: backgroundKind,
              input: { threadId: lead.id, event: 'agent.background:keeper:line', tasks: 2 },
              threadId: lead.id,
            })
            yield* waitFor(
              'the background run to wait',
              kernel.invoke(runsGet, { runId: started.runId }),
              run => run.state === 'waiting' && run.pendingWait?.kind === 'event',
            )

            yield* noticeFromChild(kernel, lead.id, 'Watched child', 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'a pending background job keeps the reader asleep')
            yield* kernel.invoke(runsCancel, { runId: started.runId })
          }),
        )

        const jobsHome = yield* scratch
        const devServer = { thread: '' }
        yield* session(
          { home: jobsHome.home, script, plugins: [devServerFacts(devServer)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead with a dev server' })
            devServer.thread = lead.id
            yield* noticeFromChild(kernel, lead.id, 'Watched child', 'job')
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'a dev server under jobs does not arm the reader')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a subagent running for hours does not hold a waiting notice past its 30 minutes: the reader is woken then, and again when it is gone',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const script = (request: ModelRequest) => {
          const text = userText(request)
          if (text.includes('[thread notice]')) return { text: ['acknowledged'] }
          if (text.includes('Subagent results')) return { text: ['summarized'] }
          return { text: ['child finished'] }
        }
        yield* writeHomeConfig(dirs.home, { plugins: { builtin: { runs: { config: { hungCallMinutes: 0 } } } } })
        yield* session(
          {
            home: dirs.home,
            script,
            modelRetry: { firstPartTimeoutSeconds: 0, stepTimeoutSeconds: 0 },
            plugins: [holdModel({ id: 'long-child', match: 'long child', reached, release })],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* superviseTriggers(kernel)
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            yield* kernel.invoke(agentDelegate, { tasks: [{ task: 'long child', title: 'long' }] }).pipe(withInvocation(agentOn(lead.id)))
            yield* Deferred.await(reached)
            yield* waitFor('the long child to work', childrenOf(kernel, lead.id), children => children.some(child => child.current === 'working'))

            yield* noticeFromChild(kernel, lead.id, 'Watched child', 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('29 minutes')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'held for 29 minutes while the subagent runs')

            const turns = yield* turnsOf(kernel, lead.id).pipe(
              Effect.tap(() => TestClock.adjust('1 minute')),
              Effect.repeat({ until: runs => runs.length >= 1 }),
            )
            assert.lengthOf(turns, 1, 'woken at the 30-minute mark although the subagent still runs')
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            yield* Deferred.succeed(release, undefined)
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a question wakes at once even with a clock wake in 5 minutes',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => {
          const text = userText(request)
          if (text.includes('[thread notice]')) return { text: ['acknowledged'] }
          if (request.messages.at(-1)?.role === 'tool') return { text: ['asked'] }
          if (text.includes('ask me'))
            return { toolCalls: [{ name: 'questions_ask', params: { questions: [{ question: 'Which parser?', options: [{ label: 'json' }] }] } }] }
          return { text: ['done'] }
        }
        yield* session(
          { home: dirs.home, script, agent: { tools: ['questions.ask'] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Curious child' })
            yield* createWakeTrigger(kernel, { name: 'soon', threadId: lead.id, source: { type: 'timer', config: { after: '5 minutes' } } })

            yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'ask me' }] })
            yield* kernel.invoke(agentRun, { threadId: child.id })
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the question woke the reader at once')
            const pending = yield* kernel.invoke(questionsList, { threadId: child.id })
            yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['json'] })
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a failed turn wakes at once even with a clock wake in 5 minutes',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => {
          const text = userText(request)
          if (text.includes('[thread notice]')) return { text: ['acknowledged'] }
          if (text.includes('break it')) return { fail: 'auth' as const }
          return { text: ['done'] }
        }
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Flaky child' })
            yield* createWakeTrigger(kernel, { name: 'soon', threadId: lead.id, source: { type: 'timer', config: { after: '5 minutes' } } })

            yield* prompt(kernel, child.id, 'break it').pipe(Effect.ignore)
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the failed turn woke the reader at once')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a cancelled turn wakes at once even with a clock wake in 5 minutes',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const held = yield* Deferred.make<void>()
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['done'] })
        yield* session(
          { home: dirs.home, script, plugins: [externalRuntime(held)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const source = yield* agentThread(kernel, { creator: lead.id, title: 'CLI child' })
            yield* createWakeTrigger(kernel, { name: 'soon', threadId: lead.id, source: { type: 'timer', config: { after: '5 minutes' } } })

            yield* Effect.forkChild(
              kernel.invoke(runsStart, {
                kind: externalKind,
                input: { threadId: source.id, mode: 'hold' },
                threadId: source.id,
                runId: 'held-turn',
              }),
            )
            yield* Deferred.await(held)
            yield* kernel.invoke(runsCancel, { runId: 'held-turn', reason: 'user stopped it', force: true })
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the cancelled turn woke the reader at once')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a blocked goal wakes at once even with a clock wake in 5 minutes',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['done'] })
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Goal child' })
            yield* createWakeTrigger(kernel, { name: 'soon', threadId: lead.id, source: { type: 'timer', config: { after: '5 minutes' } } })

            const goal = yield* kernel.invoke(goalsCreate, { threadId: child.id, objective: 'Ship it', start: false })
            yield* kernel.invoke(goalsBlock, { id: goal.id, reason: 'the token is missing' })
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'the blocked goal woke the reader at once')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a muted subscription never wakes its reader, not even after a restart',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const { home } = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        const ids = yield* session(
          { home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            yield* waitFor('the creator watch', kernel.invoke(threadsSubscriptions, {}).pipe(withInvocation(agentOn(lead.id))), listed =>
              listed.watching.some(entry => entry.thread === child.id),
            )
            const muted = yield* kernel.invoke(threadsMute, { target: child.id, muted: true }).pipe(withInvocation(agentOn(lead.id)))
            assert.isTrue(muted.changed, 'the watch was recorded before it was muted')
            yield* prompt(kernel, child.id, 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'a muted subscription never wakes')

            return { lead: lead.id }
          }),
        )

        yield* session(
          { home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* turnsOf(kernel, ids.lead), 0, 'still no wake after a restart')
            assert.lengthOf(yield* noticesOf(kernel, ids.lead), 1, 'the notice stays in the thread')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a restart between posting a waiting notice and waking keeps one message and wakes one turn',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const { home } = yield* scratch
        const reached = yield* Deferred.make<void>()
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        const ids = yield* session(
          { home, script, plugins: [stopsAtWake(reached)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            yield* prompt(kernel, child.id, 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* Deferred.await(reached)

            return { lead: lead.id }
          }),
        )

        yield* session(
          { home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const turns = yield* waitTurns(kernel, ids.lead, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* noticesOf(kernel, ids.lead), 1, 'the notice is in the thread once')
            assert.lengthOf(yield* turnsOf(kernel, ids.lead), 1, 'one turn reads it after the restart')
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'a restart while the reader is armed runs the check again',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const { home } = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        const ids = yield* session(
          { home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* superviseTriggers(kernel)
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Watched child' })
            yield* createWakeTrigger(kernel, { name: 'wake later', threadId: lead.id, source: { type: 'timer', config: { after: '20 minutes' } } })
            yield* prompt(kernel, child.id, 'job')
            yield* waitNotices(kernel, lead.id, 1)
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 0, 'armed by the clock wake, not woken')

            return { lead: lead.id }
          }),
        )

        yield* session(
          { home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* superviseTriggers(kernel)
            yield* TestClock.adjust('1 minute')
            assert.lengthOf(yield* turnsOf(kernel, ids.lead), 0, 'the restarted check saw the clock wake again')
            yield* TestClock.adjust('18 minutes')
            const turns = yield* waitTurns(kernel, ids.lead, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no wake turn'))
            yield* TestClock.adjust('1 second')
            assert.lengthOf(yield* turnsOf(kernel, ids.lead), 1)
          }),
        )
      }),
    timeout,
  )

  it.effect(
    'with the triggers plugin switched off, a waiting notice wakes the reader',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startTime)
        const dirs = yield* scratch
        const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['child done'] })
        yield* session(
          { home: dirs.home, script, off: ['triggers'] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            yield* noticeFromChild(kernel, lead.id, 'Watched child', 'job')
            yield* waitNotices(kernel, lead.id, 1)
            const turns = yield* waitTurns(kernel, lead.id, 1)
            yield* settled(kernel, turns[0]?.runId ?? assert.fail('no reader turn'))
            assert.lengthOf(yield* turnsOf(kernel, lead.id), 1, 'an unreadable armed state counts as not armed')
          }),
        )
      }),
    timeout,
  )
})

describe('thread-notify: the pure armed decision', () => {
  const base = { ownTurnActive: false, backgroundJobs: false, clockWakes: [], subagents: [], oldestWaitingAt: null, now: startTime }
  const ended = (over: Partial<{ running: boolean; reported: boolean; endedAt: number | null; stalled: boolean }>) => ({
    running: false,
    reported: false,
    endedAt: startTime - 10 * 60_000,
    stalled: false,
    ...over,
  })

  it('arms for an ended unreported child only for 30 minutes after its end, and never if the end is unreadable or it stalled', () => {
    assert.strictEqual(ReaderWake.check({ ...base, subagents: [ended({})] })._tag, 'Wait')
    assert.strictEqual(ReaderWake.check({ ...base, subagents: [ended({ endedAt: startTime - 31 * 60_000 })] })._tag, 'Wake')
    assert.strictEqual(ReaderWake.check({ ...base, subagents: [ended({ endedAt: null })] })._tag, 'Wake')
    assert.strictEqual(ReaderWake.check({ ...base, subagents: [ended({ stalled: true })] })._tag, 'Wake')
    assert.strictEqual(ReaderWake.check({ ...base, subagents: [ended({ reported: true })] })._tag, 'Wake')
    assert.strictEqual(ReaderWake.check({ ...base, subagents: [{ ...ended({}), running: true }] })._tag, 'Wait')
  })

  it('gives a reader its turn once its oldest waiting notice is 30 minutes old, even while something else arms it', () => {
    const armed = {
      ...base,
      subagents: [{ ...ended({}), running: true }],
      backgroundJobs: true,
      clockWakes: [{ at: startTime + 10 * 60_000 }],
    }
    assert.strictEqual(ReaderWake.check({ ...armed, oldestWaitingAt: startTime - 30 * 60_000 })._tag, 'Wake')
    assert.strictEqual(ReaderWake.check({ ...armed, oldestWaitingAt: startTime - 60 * 60_000 })._tag, 'Wake')
  })

  it('waits for the 30-minute mark of the oldest waiting notice, before the other wake times', () => {
    const armed = { ...base, subagents: [{ ...ended({}), running: true }], clockWakes: [{ at: startTime + 10 * 60_000 }] }
    assert.deepStrictEqual(ReaderWake.check({ ...armed, oldestWaitingAt: startTime - 29 * 60_000 }), {
      _tag: 'Wait',
      at: startTime + 60_000,
    })
  })

  it('keeps a reader whose own turn runs on waiting for that turn, however old the notice is', () => {
    assert.strictEqual(ReaderWake.check({ ...base, ownTurnActive: true, oldestWaitingAt: startTime - 90 * 60_000 })._tag, 'Wait')
  })

  it('skips only a dead clock wake and still counts another clock wake', () => {
    const dead = { at: startTime - 60 * 60_000, dead: 'its timer was due and did not wake it' }
    const live = { at: startTime + 20 * 60_000 }
    assert.deepStrictEqual(ReaderWake.check({ ...base, clockWakes: [dead, live] }), {
      _tag: 'Wait',
      at: startTime + 20 * 60_000,
    })
    assert.strictEqual(ReaderWake.check({ ...base, clockWakes: [dead] })._tag, 'Wake')
    assert.strictEqual(ReaderWake.check({ ...base, clockWakes: [{ at: startTime + 2 * 60 * 60_000 }] })._tag, 'Wake')
  })
})
