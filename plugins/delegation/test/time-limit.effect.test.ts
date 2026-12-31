import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runKind, runsCancel, runsList, runsPlugin, runsStart } from '@notrecode/runs'
import { layerEnvSecrets } from '@notrecode/runtime'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { triggersCreate, triggersList, triggersPlugin, triggersRun } from '@notrecode/triggers'
import { Array, ConfigProvider, Effect, Layer, Schema, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import subagentsScreen from '../src/tui/subagents.ts'
import { agentChildren, agentDelegate, agentTimeLimit } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * An optional limit on one subagent, off by default (owner, 2026-12-23): most end in minutes, some may take days, and only
 * who hands the work out knows which.
 */

const start = Date.UTC(2026, 11, 27, 14, 40)

const TurnInput = Schema.Struct({ threadId: Schema.String, agent: Schema.String })

const turn = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  description: 'Starts a turn in a thread. Runs only when the person asked.',
  input: Schema.Struct({ threadId: Schema.String, runId: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ runId: Schema.String, started: Schema.Boolean, state: Schema.String }),
})

const person = human('local')

/** One server's lifetime on the database it is given. A turn of a thread titled "works …" never ends by itself, any other ends at once. */
const boot = Effect.gen(function* () {
  const scope = yield* Effect.scope
  const turns: Array<string> = []
  const fixture = definePlugin({
    id: 'fixture-turns',
    version: '1.0.0',
    operations: [turn],
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.turn',
        description: 'A turn.',
        input: TurnInput,
        output: Schema.Json,
        startOperation: 'agent.run',
        run: ({ threadId }) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsGet, { thread: threadId }).pipe(Effect.orDie)

            return thread.title.startsWith('works') ? yield* Effect.never : 'done'
          }),
      }),
      contribute(turn).impl({
        name: 'turn',
        run: ({ threadId, runId = `turn-${threadId}-${turns.length}` }) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const input = { kind: 'fixture.turn', input: { threadId, agent: 'worker' }, threadId, runId }
            turns.push(threadId)
            const run = yield* kernel.invoke(runsStart, { ...input, deferDrive: true }).pipe(Effect.orDie)
            yield* kernel.invoke(runsStart, input).pipe(Effect.forkIn(scope))

            return { runId, started: true, state: run.state }
          }),
      }),
    ]),
  })
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    runsPlugin(),
    triggersPlugin({ reconcileInterval: '1 minute', restartDelay: '1 second' }),
    fixture,
    // The next one of a batch waits for the first answer of a real model otherwise.
    delegationPlugin({ stalledMinutes: 0, limitResume: { enabled: false }, stagger: { enabled: false } }),
  ])
  yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))

  return { kernel, turns }
})

/** Lets what is due run to its end: the database is in memory, so it never leaves the scheduler. */
const settle = Effect.repeat(Effect.yieldNow, { times: 300 })

const minutes = (count: number, step = 1) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < count; minute += step) {
      yield* TestClock.adjust(`${step} minutes`)
      yield* settle
    }
  })

const told = (kernel: KernelShape, thread: string) =>
  Effect.map(kernel.invoke(messagesList, { thread }), page =>
    page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))),
  )

const states = (kernel: KernelShape, threadId: string) => Effect.map(kernel.invoke(runsList, { threadId }), runs => runs.map(run => run.state))

const coordinator = (kernel: KernelShape) => Effect.map(kernel.invoke(threadsCreate, { title: 'coordinator' }), thread => thread.id)

/** Hands out one task per title and answers the threads, in that order. */
const delegate = (input: {
  readonly kernel: KernelShape
  readonly from: string
  readonly tasks: Array.NonEmptyReadonlyArray<{ readonly title: string; readonly limit?: number }>
}) =>
  Effect.map(
    input.kernel.invoke(agentDelegate, {
      threadId: input.from,
      tasks: Array.map(input.tasks, ({ title, limit }) => ({
        task: `Do ${title}.`,
        title,
        agent: 'worker',
        ...(limit === undefined ? {} : { timeLimitMinutes: limit }),
      })),
    }),
    batch => batch.children.map(child => child.threadId),
  )

const only = (threads: ReadonlyArray<string>) => threads[0] ?? assert.fail('no subagent was started')

const says = (kernel: KernelShape, thread: string, text: string) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(agent('agent:worker', { scope: { thread } })))

const run = <A, E>(test: Effect.Effect<A, E, Effect.Services<typeof boot> | Scope.Scope>) =>
  Effect.andThen(TestClock.setTime(start), test).pipe(
    withInvocation(person),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: ':memory:' }),
        NodeServices.layer,
        layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
      ),
    ),
  )

describe('a time limit on one subagent', () => {
  it.effect('stops it at its limit, keeps its work and tells its coordinator once', () =>
    run(
      Effect.gen(function* () {
        const { kernel, turns } = yield* boot
        const parent = yield* coordinator(kernel)
        const child = only(yield* delegate({ kernel, from: parent, tasks: [{ title: 'works on the report', limit: 60 }] }))
        assert.include(
          (yield* told(kernel, child))[0],
          'Time limit: this work is stopped at 2026-12-27 15:40 UTC, 1h after it was handed out, waiting included.',
        )
        yield* says(kernel, child, 'Half of the report is written.')
        yield* minutes(58)
        assert.deepStrictEqual(yield* states(kernel, child), ['running'])
        assert.deepStrictEqual(yield* told(kernel, parent), [])

        yield* minutes(5)
        assert.deepStrictEqual(yield* states(kernel, child), ['cancelled'])
        yield* minutes(30)
        const reports = yield* told(kernel, parent)
        assert.lengthOf(reports, 1)
        assert.include(reports[0], 'works on the report — stopped at its time limit of 1h\n')
        assert.include(reports[0], 'A message to it lets it go on, without a limit unless you set one with agent.timeLimit.')
        assert.include(reports[0], 'Half of the report is written.')
        assert.deepStrictEqual(turns, [child, parent], 'its coordinator is woken once, and the subagent is not started again')
      }),
    ),
  )

  it.effect('leaves a subagent without a limit alone', () =>
    run(
      Effect.gen(function* () {
        const { kernel } = yield* boot
        const parent = yield* coordinator(kernel)
        const [limited = '', free = ''] = yield* delegate({
          kernel,
          from: parent,
          tasks: [{ title: 'works one hour', limit: 60 }, { title: 'works for days' }],
        })
        yield* minutes(180, 5)
        assert.deepStrictEqual(yield* states(kernel, limited), ['cancelled'])
        assert.deepStrictEqual(yield* states(kernel, free), ['running'])
        assert.notInclude((yield* told(kernel, free)).join('\n'), 'Time limit')
      }),
    ),
  )

  it.effect('counts a new limit from the moment it is set, and starts no turn to say so', () =>
    run(
      Effect.gen(function* () {
        const { kernel, turns } = yield* boot
        const child = only(yield* delegate({ kernel, from: yield* coordinator(kernel), tasks: [{ title: 'works on the report', limit: 60 }] }))
        yield* minutes(50)
        const set = yield* kernel.invoke(agentTimeLimit, { childThreadId: child, minutes: 90 })
        assert.strictEqual(set.endsAt, start + 140 * 60_000)
        assert.strictEqual(
          (yield* told(kernel, child)).at(-1),
          'Time limit: this work is now stopped at 2026-12-27 17:00 UTC, 1h 30m from now, waiting included.',
        )
        yield* minutes(88, 4)
        assert.deepStrictEqual(yield* states(kernel, child), ['running'], 'the first limit is gone')
        assert.deepStrictEqual(turns, [child])
        yield* minutes(5)
        assert.deepStrictEqual(yield* states(kernel, child), ['cancelled'])
      }),
    ),
  )

  it.effect('takes the limit away', () =>
    run(
      Effect.gen(function* () {
        const { kernel } = yield* boot
        const child = only(yield* delegate({ kernel, from: yield* coordinator(kernel), tasks: [{ title: 'works on the report', limit: 60 }] }))
        yield* minutes(10)
        assert.isNull((yield* kernel.invoke(agentTimeLimit, { childThreadId: child, minutes: null })).endsAt)
        yield* minutes(120, 5)
        assert.deepStrictEqual(yield* states(kernel, child), ['running'])
      }),
    ),
  )

  it.effect('is set by a person or a coordinator above it, never by the subagent or a stranger', () =>
    run(
      Effect.gen(function* () {
        const { kernel } = yield* boot
        const parent = yield* coordinator(kernel)
        const stranger = yield* coordinator(kernel)
        const child = only(yield* delegate({ kernel, from: parent, tasks: [{ title: 'works on the report', limit: 60 }] }))
        const helper = only(yield* delegate({ kernel, from: child, tasks: [{ title: 'works on a chapter' }] }))
        const from = (thread: string, target: string) =>
          kernel.invoke(agentTimeLimit, { childThreadId: target, minutes: 600 }).pipe(withInvocation(agent('agent:worker', { scope: { thread } })))
        for (const thread of [child, helper, stranger]) {
          const refused = yield* Effect.flip(from(thread, child))
          assert.include(refused.message, 'only a person, or a coordinator above a subagent')
        }
        assert.isNumber((yield* from(parent, child)).endsAt)
        assert.isNumber((yield* from(parent, helper)).endsAt, 'a coordinator further up too')
        assert.include((yield* Effect.flip(kernel.invoke(agentTimeLimit, { childThreadId: parent, minutes: 5 }))).message, 'is no subagent')
      }),
    ),
  )

  it.effect('says nothing about a subagent that ended before its limit', () =>
    run(
      Effect.gen(function* () {
        const { kernel } = yield* boot
        const parent = yield* coordinator(kernel)
        const child = only(yield* delegate({ kernel, from: parent, tasks: [{ title: 'quick look', limit: 60 }] }))
        yield* minutes(5)
        assert.lengthOf(yield* told(kernel, parent), 1)
        assert.include((yield* Effect.flip(kernel.invoke(agentTimeLimit, { childThreadId: child, minutes: 5 }))).message, 'has ended')
        yield* minutes(70)
        assert.deepStrictEqual(yield* states(kernel, child), ['completed'])
        const reports = yield* told(kernel, parent)
        assert.lengthOf(reports, 1)
        assert.notInclude(reports[0], 'time limit')
        assert.isNull((yield* kernel.invoke(agentTimeLimit, { childThreadId: child, minutes: null })).endsAt)
      }),
    ),
  )

  it.effect('does not cut off a message sent after the limited work ended', () =>
    run(
      Effect.gen(function* () {
        const { kernel } = yield* boot
        const parent = yield* coordinator(kernel)
        const child = only(yield* delegate({ kernel, from: parent, tasks: [{ title: 'works on the report', limit: 60 }] }))
        const [first] = yield* kernel.invoke(runsList, { threadId: child })
        yield* kernel.invoke(runsCancel, { runId: first?.runId ?? '' })
        yield* minutes(50)
        yield* kernel.invoke(turn, { threadId: child })
        yield* minutes(60)
        assert.sameMembers([...(yield* states(kernel, child))], ['running', 'cancelled'])
      }),
    ),
  )

  it.effect('takes its own subagents with it, and a message lets it go on', () =>
    run(
      Effect.gen(function* () {
        const { kernel, turns } = yield* boot
        const parent = yield* coordinator(kernel)
        const child = only(yield* delegate({ kernel, from: parent, tasks: [{ title: 'works on the report', limit: 60 }] }))
        const helper = only(yield* delegate({ kernel, from: child, tasks: [{ title: 'works on a chapter' }] }))
        yield* minutes(90, 5)
        assert.deepStrictEqual(yield* states(kernel, helper), ['cancelled'])
        assert.deepStrictEqual(yield* states(kernel, child), ['cancelled'], 'the end of its subagent starts it no new turn')
        assert.lengthOf(yield* told(kernel, parent), 1)

        yield* kernel.invoke(messagesSend, { thread: child, parts: [{ _tag: 'Text', text: 'Go on.' }] })
        yield* kernel.invoke(turn, { threadId: child })
        yield* minutes(120)
        assert.sameMembers([...(yield* states(kernel, child))], ['running', 'cancelled'])
        assert.deepStrictEqual(turns, [child, helper, parent, child])
      }),
    ),
  )

  it.effect('ends a subagent that only waits, and turns its wake off', () =>
    run(
      Effect.gen(function* () {
        const { kernel, turns } = yield* boot
        const parent = yield* coordinator(kernel)
        const child = only(yield* delegate({ kernel, from: parent, tasks: [{ title: 'waits for the build', limit: 60 }] }))
        const wake = yield* kernel.invoke(triggersCreate, {
          name: 'the build',
          source: { type: 'timer', config: { after: '10h' } },
          once: true,
          action: { _tag: 'Wake', threadId: child },
        })
        yield* minutes(50)
        const children = yield* kernel.invoke(agentChildren, { threadId: parent })
        const [waiting] = children
        const output = Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(agentChildren.output)(children))
        assert.include(subagentsScreen.rows(output, undefined, { now: start + 50 * 60_000 })[0]?.detail ?? '', '10m left')
        assert.strictEqual(waiting?.timeLimitAt, start + 60 * 60_000)
        const before = (yield* told(kernel, parent)).length

        yield* minutes(20)
        const listed = yield* kernel.invoke(triggersList, { threadId: child, spentLimit: 10 })
        assert.deepStrictEqual(
          listed.map(trigger => [trigger.id, trigger.enabled]),
          [[wake.id, false]],
        )
        const reports = yield* told(kernel, parent)
        assert.lengthOf(reports, before + 1)
        assert.include(reports.at(-1), 'waits for the build — stopped at its time limit of 1h')
        yield* minutes(600, 30)
        assert.lengthOf(yield* told(kernel, parent), before + 1)
        assert.lengthOf(
          turns.filter(thread => thread === child),
          1,
        )
      }),
    ),
  )

  it.effect('stops one whose limit passed while no server ran', () =>
    run(
      Effect.gen(function* () {
        const { parent, child } = yield* Effect.scoped(
          Effect.gen(function* () {
            const { kernel } = yield* boot
            const from = yield* coordinator(kernel)

            return { parent: from, child: only(yield* delegate({ kernel, from, tasks: [{ title: 'works on the report', limit: 60 }] })) }
          }),
        )
        yield* TestClock.adjust('3 hours')
        const { kernel } = yield* boot
        yield* minutes(5)
        assert.deepStrictEqual(yield* states(kernel, child), ['cancelled'])
        const reports = yield* told(kernel, parent)
        assert.lengthOf(reports, 1)
        assert.include(reports[0], 'stopped at its time limit of 1h')
      }),
    ),
  )
})
