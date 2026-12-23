import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Queue, Stream } from 'effect'
import { type AgentDelivery, agentEvents, agentRun, isAgentProgress } from '../src/index.ts'
import { fixtureTools, gatedTurn, scratch, session } from './harness.ts'

/**
 * G3, the client half (`plans/05-execution-durability.md`): a client that attaches to a turn already running starts from
 * its own cursor — the last delivery it saw — and gets what it missed exactly once, then the turn live. Every delivery
 * carries the durable cursor it came from, so attaching is a resume, not a replay from scratch.
 */

const startThread = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'attach' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Call the gate, then answer.' }] })

  return thread.id
})

/** The turn's progress from `after` (the cursor the client last saw), in a queue the test takes from. */
const attach = (threadId: string, after?: number, detail?: 'steps') =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const deliveries = yield* Queue.unbounded<AgentDelivery>()
    yield* kernel.stream(agentEvents, { threadId, ...(after === undefined ? {} : { after }), ...(detail === undefined ? {} : { detail }) }).pipe(
      Stream.filter(isAgentProgress),
      Stream.runForEach(delivery => Queue.offer(deliveries, delivery)),
      Effect.forkChild({ startImmediately: true }),
    )

    return deliveries
  })

const tags = (deliveries: ReadonlyArray<AgentDelivery>) => deliveries.map(delivery => delivery.event._tag)

/** Every delivery until one carries `tag`, which is included: the whole turn, without waiting for a count to guess. */
const until = (deliveries: Queue.Queue<AgentDelivery>, tag: string) =>
  Effect.gen(function* () {
    const collected: Array<AgentDelivery> = []
    while (true) {
      const delivery = yield* Queue.take(deliveries)
      collected.push(delivery)
      if (delivery.event._tag === tag) return collected
    }
  })

const sorted = (cursors: ReadonlyArray<number>) => [...cursors].sort((left, right) => left - right)

describe('attaching to a running turn', () => {
  it.live('a client that attaches from its cursor gets what it missed once, then the turn live', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        { ...gatedTurn, home: dirs.home, workspace: dirs.workspace, plugins: [fixtureTools(gates)] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          // The client that started the turn: it is already watching when the run begins.
          const live = yield* attach(threadId)
          yield* kernel.invoke(agentRun, { threadId, wait: false })
          // The gate is open, so the step started, streamed its text and called the tool: all three are published.
          yield* Deferred.await(gates.reached)

          // A second client attaches now, from the beginning of the durable log: it must see the same prefix, once.
          const attached = yield* attach(threadId, 0)
          const prefix = yield* Queue.takeN(attached, 3)
          assert.deepStrictEqual(tags(prefix), ['StepStarted', 'TextDelta', 'ToolCalled'])
          const cursors = prefix.map(delivery => delivery.cursor)
          assert.deepStrictEqual(cursors, sorted(cursors), 'a resume delivers its history in cursor order')
          assert.strictEqual(new Set(cursors).size, cursors.length, 'and never the same event twice')
          assert.isTrue(cursors[0]! > 0, 'a cursor is a real offset, not a counter this process invented')

          // The client that was there all along saw that same prefix: attaching repeated nothing and skipped nothing.
          const same = yield* Queue.takeN(live, 3)
          assert.deepStrictEqual(
            same.map(delivery => delivery.event),
            prefix.map(delivery => delivery.event),
            'the two clients agree on what the turn streamed',
          )

          // The turn continues, and the attached client streams it to the end.
          yield* Deferred.succeed(gates.release, undefined)
          const turn = [...prefix, ...(yield* until(attached, 'TurnFinished'))]
          const all = turn.map(delivery => delivery.cursor)
          assert.deepStrictEqual(all, sorted(all), 'the replayed prefix and the live tail stay in one order')
          assert.strictEqual(new Set(all).size, all.length, 'one cursor per event across the seam')
          assert.deepStrictEqual(
            turn.flatMap(delivery => (delivery.event._tag === 'TextDelta' ? [delivery.event.delta] : [])),
            ['before the gate ', 'after the gate'],
            'the resumed client has the text streamed before it attached',
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a cursor in the middle resumes from there: nothing at or before it is sent again', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        { ...gatedTurn, home: dirs.home, workspace: dirs.workspace, plugins: [fixtureTools(gates)] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          yield* kernel.invoke(agentRun, { threadId, wait: false })
          yield* Deferred.await(gates.reached)

          const fromStart = yield* attach(threadId, 0)
          const everything = yield* Queue.takeN(fromStart, 3)
          // A client that already rendered the first two lines resumes after the second.
          const resumed = yield* attach(threadId, everything[1]!.cursor)
          const rest = yield* Queue.takeN(resumed, 1)
          assert.deepStrictEqual(
            rest.map(delivery => delivery.event),
            everything.slice(2).map(delivery => delivery.event),
            'the resume starts exactly after the cursor it was given',
          )
          yield* Deferred.succeed(gates.release, undefined)
          const tail = yield* until(resumed, 'TurnFinished')
          assert.deepStrictEqual(tags(tail).at(-1), 'TurnFinished')
          assert.isFalse(
            tail.some(delivery => delivery.cursor <= everything[1]!.cursor),
            'no delivery the resumed client already had comes back',
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('a client that asks for the steps gets no text and no tool input, and the cursors it can resume from', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        { ...gatedTurn, home: dirs.home, workspace: dirs.workspace, plugins: [fixtureTools(gates)] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const everything = yield* attach(threadId)
          const steps = yield* attach(threadId, undefined, 'steps')
          yield* kernel.invoke(agentRun, { threadId, wait: false })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)

          const all = yield* until(everything, 'TurnFinished')
          const drawn = yield* until(steps, 'TurnFinished')
          assert.include(tags(all), 'TextDelta')
          const kept = all.filter(delivery => delivery.event._tag !== 'TextDelta' && delivery.event._tag !== 'ReasoningDelta')
          assert.deepStrictEqual(
            drawn,
            kept.map(delivery => (delivery.event._tag === 'ToolCalled' ? { ...delivery, event: { ...delivery.event, input: null } } : delivery)),
          )
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
