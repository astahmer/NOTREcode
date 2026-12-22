import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsApprove, runsList, runsReplay, runsWatch } from '@notrecode/runs'
import { Runtime } from '@notrecode/runtime'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Option, Queue, Ref, Result, Schema, Stream } from 'effect'
import { agentEvents, agentRun, agentSteer, isAgentProgress } from '../src/index.ts'
import { scratch, session, settled } from './harness.ts'

const read = defineOperation({ id: 'fixture.read', kind: 'query', input: Schema.Struct({ index: Schema.Int }), output: Schema.Int })
const write = defineOperation({ id: 'fixture.write', kind: 'mutation', input: read.input, output: read.output })

const fixture = Effect.gen(function* () {
  const dirs = yield* scratch
  const starts = yield* Queue.unbounded<number>()
  const finishes = yield* Queue.unbounded<number>()
  const seen = yield* Ref.make<ReadonlyArray<number>>([])
  const trace = yield* Ref.make<ReadonlyArray<string>>([])
  const gates = yield* Effect.forEach(Array.from({ length: 10 }), () => Deferred.make<void>())

  const impl = (input: typeof read.input.Type) =>
    Effect.gen(function* () {
      yield* Ref.update(seen, indices => [...indices, input.index])
      yield* Ref.update(trace, entries => [...entries, `start:${input.index}`])
      yield* Queue.offer(starts, input.index)
      const gate = gates[input.index]
      if (gate !== undefined) yield* Deferred.await(gate)
      yield* Ref.update(trace, entries => [...entries, `finish:${input.index}`])
      yield* Queue.offer(finishes, input.index)

      return input.index
    })
  const plugin = definePlugin({
    id: 'fixture-scheduler',
    version: '1.0.0',
    operations: [read, write],
    setup: Effect.succeed([contribute(read).impl({ name: 'read', run: impl }), contribute(write).impl({ name: 'write', run: impl })]),
  })
  return {
    home: dirs.home,
    workspace: dirs.workspace,
    plugins: [plugin],
    starts,
    finishes,
    seen,
    trace,
    release: (index: number) => Effect.forEach(gates.slice(index, index + 1), gate => Deferred.succeed(gate, undefined), { discard: true }),
  }
})

const settings = (toolConcurrency: number, approvalMode: 'inherit' | 'ask' = 'inherit') => ({
  toolConcurrency,
  agents: [{ id: 'default', model: 'scripted/default', tools: [read.id, write.id], approvalMode }],
})

const toolCalls = (indices: ReadonlyArray<number>, writeAt?: number) => ({
  toolCalls: indices.map(index => ({ name: index === writeAt ? 'fixture_write' : 'fixture_read', params: { index } })),
})
const ten = Array.from({ length: 10 }, (_, index) => index)
const answer = { text: ['done'] }

const startThread = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'scheduler' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Run these tools.' }] })

  return thread.id
})

const partsOf = (thread: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const page = yield* kernel.invoke(messagesList, { thread, limit: 20 })

    return page.messages.flatMap(message => message.parts)
  })

const resultsOf = (thread: string) =>
  Effect.map(partsOf(thread), parts =>
    parts.flatMap(part => (part._tag === 'ToolResult' ? [{ id: part.callId, output: part.output, isError: part.isError }] : [])),
  )

const toolJournal = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.stream(runsWatch, { runId }).pipe(
      Stream.takeUntil(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
      Stream.filterMap(entry => {
        const event = entry.event
        if (event._tag === 'Activity' && event.name.startsWith('step:1:tool:')) return Result.succeed(`${event.status}:${event.name}`)
        return Result.fail(undefined)
      }),
      Stream.runCollect,
    )
  })

describe('tool scheduling', () => {
  it.live('starts ten reads before any finishes and publishes results and journal commits in model order', () =>
    Effect.gen(function* () {
      const tools = yield* fixture
      yield* session(
        { ...tools, agentLoop: settings(10), turns: [toolCalls(ten), answer] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const events = yield* Effect.forkChild(
            kernel.stream(agentEvents, { threadId }).pipe(
              Stream.filter(isAgentProgress),
              Stream.filterMap(delivery => {
                const event = delivery.event
                return event._tag === 'ToolFinished' ? Result.succeed(event.callId) : Result.fail(undefined)
              }),
              Stream.take(10),
              Stream.runCollect,
            ),
            { startImmediately: true },
          )
          const run = yield* kernel.invoke(agentRun, { threadId })
          // No read can finish until all ten have started; execution time is one critical path, not ten in series.
          const starts = yield* Queue.takeN(tools.starts, 10)
          assert.sameMembers([...starts], ten)
          for (const index of ten.toReversed()) {
            yield* tools.release(index)
            assert.strictEqual(yield* Queue.take(tools.finishes), index)
          }
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          const results = yield* resultsOf(threadId)
          assert.deepEqual(
            results.map(result => result.output),
            ten,
          )
          assert.deepEqual(
            yield* Fiber.join(events),
            results.map(result => result.id),
          )
          const journal = yield* toolJournal(run.runId)
          assert.deepEqual(
            journal.filter(entry => entry.startsWith('started:')),
            ten.map(index => `started:step:1:tool:${index}:fixture.read`),
          )
          assert.deepEqual(
            journal.filter(entry => entry.startsWith('committed:')),
            ten.map(index => `committed:step:1:tool:${index}:fixture.read`),
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('caps read concurrency and uses a write as an exclusive barrier', () =>
    Effect.gen(function* () {
      const tools = yield* fixture
      yield* session(
        { ...tools, agentLoop: settings(2), turns: [toolCalls([0, 1, 2, 3, 4], 3), answer] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const run = yield* kernel.invoke(agentRun, { threadId })
          assert.sameMembers([...(yield* Queue.takeN(tools.starts, 2))], [0, 1])
          assert.lengthOf(yield* Ref.get(tools.seen), 2)
          yield* tools.release(0)
          assert.strictEqual(yield* Queue.take(tools.starts), 2)
          yield* tools.release(1)
          yield* tools.release(2)
          assert.strictEqual(yield* Queue.take(tools.starts), 3)
          assert.deepEqual(yield* Ref.get(tools.seen), [0, 1, 2, 3])
          yield* tools.release(3)
          assert.strictEqual(yield* Queue.take(tools.starts), 4)
          yield* tools.release(4)
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.deepEqual(
            (yield* resultsOf(threadId)).map(result => result.output),
            [0, 1, 2, 3, 4],
          )
          const trace = yield* Ref.get(tools.trace)
          assert.sameMembers(trace.slice(0, 6), ['start:0', 'start:1', 'start:2', 'finish:0', 'finish:1', 'finish:2'])
          assert.deepEqual(trace.slice(6), ['start:3', 'finish:3', 'start:4', 'finish:4'])
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('parks a write in order and reuses the preceding reads after approval', () =>
    Effect.gen(function* () {
      const tools = yield* fixture
      yield* session(
        { ...tools, agentLoop: settings(2, 'ask'), turns: [toolCalls([0, 1, 2, 3], 2), answer] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const run = yield* kernel.invoke(agentRun, { threadId })
          assert.sameMembers([...(yield* Queue.takeN(tools.starts, 2))], [0, 1])
          yield* tools.release(1)
          assert.strictEqual(yield* Queue.take(tools.finishes), 1)
          yield* tools.release(0)
          assert.strictEqual((yield* settled(run.runId)).state, 'waitingApproval')
          assert.deepEqual(yield* Ref.get(tools.seen), [0, 1])
          yield* tools.release(2)
          yield* tools.release(3)
          const approved = yield* kernel.invoke(runsApprove, { runId: run.runId })
          assert.strictEqual(approved.run.state, 'completed')
          assert.deepEqual(yield* Ref.get(tools.seen), [0, 1, 2, 3])
          assert.deepEqual(
            (yield* resultsOf(threadId)).map(result => result.output),
            [0, 1, 2, 3],
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a query that asks for approval lets reads in flight finish and parks before later calls', () =>
    Effect.gen(function* () {
      const tools = yield* fixture
      const decision = yield* Deferred.make<void>()
      const guard = definePlugin({
        id: 'fixture-query-approval',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(read).admit({
            name: 'first-read',
            guard: input => (input.index === 0 ? Effect.as(Deferred.await(decision), Verdict.ask('approve fixture.read')) : Effect.succeed(Verdict.allow)),
          }),
        ]),
      })
      yield* session(
        { ...tools, plugins: [...tools.plugins, guard], agentLoop: settings(2), turns: [toolCalls([0, 1, 2]), answer] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const run = yield* kernel.invoke(agentRun, { threadId })
          assert.strictEqual(yield* Queue.take(tools.starts), 1)
          yield* Deferred.succeed(decision, undefined)
          yield* tools.release(1)
          assert.strictEqual(yield* Queue.take(tools.finishes), 1)
          assert.strictEqual((yield* settled(run.runId)).state, 'waitingApproval')
          assert.deepEqual(yield* Ref.get(tools.seen), [1])
          yield* tools.release(0)
          yield* tools.release(2)
          const approved = yield* kernel.invoke(runsApprove, { runId: run.runId })
          assert.strictEqual(approved.run.state, 'completed')
          assert.deepEqual(yield* Ref.get(tools.seen), [1, 0, 1, 2], 'uncommitted reads safely replay after the approved call')
          assert.deepEqual(
            (yield* resultsOf(threadId)).map(result => result.output),
            [0, 1, 2],
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a now steer cancels every running read and skips calls still queued', () =>
    Effect.gen(function* () {
      const tools = yield* fixture
      yield* session(
        { ...tools, agentLoop: settings(2), turns: [toolCalls([0, 1, 2]), answer] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const run = yield* kernel.invoke(agentRun, { threadId })
          assert.sameMembers([...(yield* Queue.takeN(tools.starts, 2))], [0, 1])
          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'Stop those calls.', mode: 'now' })
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.sameMembers([...(yield* Ref.get(tools.seen))], [0, 1])
          const results = yield* resultsOf(threadId)
          assert.include(JSON.stringify(results[0]?.output), 'interrupted:')
          assert.include(JSON.stringify(results[1]?.output), 'interrupted:')
          assert.include(JSON.stringify(results[2]?.output), 'skipped:')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('with batching off a now steer cancels the first read and skips the second', () =>
    Effect.gen(function* () {
      const tools = yield* fixture
      yield* session(
        { ...tools, agentLoop: settings(1), turns: [toolCalls([0, 1]), answer] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const run = yield* kernel.invoke(agentRun, { threadId })
          assert.strictEqual(yield* Queue.take(tools.starts), 0)
          yield* kernel.invoke(agentSteer, { runId: run.runId, text: 'Stop those calls.', mode: 'now' })
          assert.strictEqual((yield* settled(run.runId)).state, 'completed')
          assert.deepEqual(yield* Ref.get(tools.seen), [0])
          const results = yield* resultsOf(threadId)
          assert.include(JSON.stringify(results[0]?.output), 'interrupted:')
          assert.include(JSON.stringify(results[1]?.output), 'skipped:')
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'recovers a partially committed batch and debug-replays the same ordered journal',
    () =>
      Effect.gen(function* () {
        const tools = yield* fixture
        const base = { ...tools, agentLoop: settings(2) }
        const threadId = yield* session(
          { ...base, turns: [toolCalls([0, 1]), answer] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* startThread
            const committed = yield* Effect.forkChild(
              kernel.stream(agentEvents, { threadId }).pipe(
                Stream.filter(isAgentProgress),
                Stream.filter(delivery => delivery.event._tag === 'ToolFinished'),
                Stream.runHead,
              ),
              { startImmediately: true },
            )
            const running = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId, wait: true }))
            assert.sameMembers([...(yield* Queue.takeN(tools.starts, 2))], [0, 1])
            yield* tools.release(0)
            assert.isTrue(Option.isSome(yield* Fiber.join(committed)))
            yield* Fiber.interrupt(running)

            return threadId
          }),
        )
        yield* tools.release(1)
        yield* session(
          { ...base, turns: [answer] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const runtime = yield* Runtime
            const report = Option.getOrThrow(yield* runtime.recovery)
            assert.deepEqual(
              report.resumed.map(run => run.state),
              ['completed'],
            )
            const [run] = yield* kernel.invoke(runsList, { threadId, limit: 10 })
            assert.deepEqual((yield* Ref.get(tools.seen)).toSorted(), [0, 1, 1])
            assert.deepEqual(
              (yield* resultsOf(threadId)).map(result => result.output),
              [0, 1],
            )
            if (run === undefined) return yield* Effect.die('expected a recovered turn run')
            const replay = yield* kernel.invoke(runsReplay, { runId: run.runId })
            assert.strictEqual(replay.outcome, 'identical', replay.message)
            assert.deepEqual(
              replay.replayed.filter(name => name.startsWith('step:1:tool:')),
              ['step:1:tool:0:fixture.read', 'step:1:tool:1:fixture.read'],
            )
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    10_000,
  )
})
