import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { runKind, runsList, runsStart, runsWatch, RunStates } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Exit, Fiber, FileSystem, Option, Ref, Schema, type Scope, Stream } from 'effect'
import { type Goal, goalsComplete, goalsContinue, goalsCreate, goalsGet } from '../src/index.ts'
import { goalWhere, session, supervise } from './harness.ts'

/**
 * S1 of `plans/work/goals-bind-cli-runtime.md`: a thread a CLI runtime drives journals its turns as
 * `agent.external.<agent>` runs, so a goal that only counted `agent.turn` runs never advanced a round while the
 * thread worked. A CLI turn is a goal turn; the background work a warm session keeps (`…background`) is not.
 */

const tempHome = Effect.flatMap(Effect.service(FileSystem.FileSystem), fs => fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-cli-' }))

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/**
 * An external CLI runtime as `agent-runtimes` registers one: it owns its turn kind `agent.external.<agent>` and the
 * `<kind>.background` work a warm session keeps after its turn settled. `gate`, when given, holds a turn open, so a goal
 * asked to continue while it runs has to wait for it.
 */
const externalRuntime = (gate?: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'goals-test-cli-runtime',
    version: '0.0.0',
    setup: Effect.succeed(
      ['agent.external.test', 'agent.external.test.background'].flatMap(kind =>
        runKind({
          kind,
          description: `A fixture CLI run of kind ${kind}.`,
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          startOperation: kind.endsWith('.background') ? null : 'agent.run',
          run: () => (gate === undefined ? Effect.succeed({}) : Deferred.await(gate).pipe(Effect.as({}))),
        }),
      ),
    ),
  })

/** One CLI turn of `threadId`, driven to its end the way the runtime does: `runs.start`, then the body completes. */
const cliTurn = (kernel: KernelShape, threadId: string, kind: string = 'agent.external.test') => kernel.invoke(runsStart, { kind, input: {}, threadId })

/** Waits for a run to reach this lifecycle state: the run's own feed replays what it journaled, then follows it live. */
const runWhere = (kernel: KernelShape, runId: string, state: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === state),
    Stream.runHead,
  )

/** The goal of `threadId` once it counted a round, as the goal's own change feed reports it. */
const countedRound = (kernel: KernelShape, threadId: string) => goalWhere(kernel, threadId, (goal: Goal) => goal.rounds >= 1)

/**
 * A CLI runtime's `agent.run` as `agent-runtimes` registers it: a thread that already runs a turn answers with that run
 * instead of starting one (`started: false`), and every turn it really starts is counted in `started`.
 */
const joiningRuntime = (input: { readonly started: Ref.Ref<number>; readonly gate?: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'goals-test-cli-joins',
    version: '0.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'agent.external.test',
        description: 'A fixture CLI turn, held open while `gate` is unanswered.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: 'agent.run',
        run: () => (input.gate === undefined ? Effect.succeed({}) : Deferred.await(input.gate).pipe(Effect.as({}))),
      }),
      contribute(agentRun).impl({
        name: 'cli',
        strength: 'normal',
        match: { keys: ['default'] },
        run: request =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const runs = yield* kernel.invoke(runsList, { threadId: request.threadId, limit: 20 }).pipe(Effect.orDie)
            const running = runs.find(run => run.kind === 'agent.external.test' && !RunStates.isTerminal(run.state))
            if (running !== undefined) return { runId: running.runId, started: false, state: running.state }
            const count = yield* Ref.getAndUpdate(input.started, started => started + 1)
            const runId = `goal-round-${count + 1}`
            yield* kernel.invoke(runsStart, { kind: 'agent.external.test', input: {}, threadId: request.threadId, runId }).pipe(Effect.orDie)

            return { runId, started: true, state: 'completed' as const }
          }),
      }),
    ]),
  })

describe('a CLI runtime’s turn is a goal turn', () => {
  it.live(
    'a goal created with start:false reaches round 1, with a round event, when an agent.external.test turn of its thread ends',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['worked'] }),
            plugins: [externalRuntime()],
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'cli turn' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the CLI runtime.', start: false })
              assert.strictEqual(goal.rounds, 0, 'a goal created with start:false waits for its thread’s first turn')

              const counted = yield* Effect.forkScoped(countedRound(kernel, thread.id))
              yield* cliTurn(kernel, thread.id)
              const advanced = yield* Fiber.join(counted)
              assert.strictEqual(advanced.rounds, 1, 'the turn the CLI ran is the goal’s first round')
              assert.strictEqual(advanced.id, goal.id)

              const { events } = yield* kernel.invoke(goalsGet, { id: goal.id })
              assert.include(
                events.map(event => event.kind),
                'round',
              )
              yield* kernel.invoke(goalsComplete, { id: goal.id, evidence: 'the CLI turn ended and the goal counted it' })
            }),
          })
        }),
      ),
    30_000,
  )

  it.live(
    'a turn end while an agent.external.test turn of the thread still runs starts no round: the goal waits for it',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const gate = yield* Deferred.make<void>()
          yield* session({
            home,
            script: () => ({ text: ['worked'] }),
            plugins: [externalRuntime(gate)],
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'cli running' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the CLI runtime.', start: false })

              const started = yield* Effect.forkScoped(
                kernel.invoke(runsStart, { kind: 'agent.external.test', input: {}, threadId: thread.id, runId: 'cli-turn' }),
              )
              yield* runWhere(kernel, 'cli-turn', 'running')

              const outcome = yield* kernel.invoke(goalsContinue, { goalId: goal.id, runId: null, state: 'completed' })
              assert.strictEqual(outcome.action, 'none', 'a CLI turn still running is a turn the goal waits for')
              assert.include(outcome.note, 'cli-turn')
              assert.include(outcome.note, 'is running')
              assert.strictEqual(outcome.round, 0)

              yield* Deferred.succeed(gate, undefined)
              assert.isTrue(Exit.isSuccess(yield* Fiber.await(started)), 'the held turn completes once it is released')
            }),
          })
        }),
      ),
    30_000,
  )

  it.live(
    'a CLI session’s background work is not a goal turn',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['worked'] }),
            plugins: [externalRuntime()],
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)

              const thread = yield* kernel.invoke(threadsCreate, { title: 'cli background' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the CLI runtime.', start: false })
              const counted = yield* Effect.forkScoped(countedRound(kernel, thread.id))

              yield* cliTurn(kernel, thread.id, 'agent.external.test.background')
              // The window rules out a round from the background run; the turn kind below proves the source is live on
              // this thread, so what stayed at round 0 was the kind, not a source that never ran.
              const none = yield* Fiber.join(counted).pipe(Effect.timeoutOption('1 second'))
              assert.isTrue(Option.isNone(none), 'a background run of the thread ending starts no round')

              const { events } = yield* kernel.invoke(goalsGet, { id: goal.id })
              assert.notInclude(
                events.map(event => event.kind),
                'round',
              )

              yield* cliTurn(kernel, thread.id)
              const advanced = yield* Fiber.join(counted).pipe(Effect.timeoutOption('10 seconds'))
              assert.isTrue(Option.isSome(advanced), 'the same thread’s turn kind does continue the goal')
              if (Option.isSome(advanced)) assert.isAtLeast(advanced.value.rounds, 1)
            }),
          })
        }),
      ),
    30_000,
  )
})

/**
 * S1b of the same plan: a CLI runtime's `agent.run` answers with the turn already running instead of starting one, so a
 * busy lead would spend a round on every turn end of its thread and reach its round limit while working. Only a turn the
 * goal started uses a round; every turn end still refreshes the goal (idle reset, done-when probe).
 */
describe('a round joined to a turn already running', () => {
  it.live(
    'uses no round, and non-goal turn ends never move the goal past the turns agent.run started',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const gate = yield* Deferred.make<void>()
          const started = yield* Ref.make(0)
          yield* session({
            home,
            script: () => ({ text: ['worked'] }),
            plugins: [joiningRuntime({ started, gate })],
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'busy lead' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the CLI runtime.', start: false })

              // The lead is busy: the turn that ends (and so fires the goal) is the turn `agent.run` answers with.
              const held = yield* Effect.forkScoped(
                kernel.invoke(runsStart, { kind: 'agent.external.test', input: {}, threadId: thread.id, runId: 'cli-turn' }),
              )
              yield* runWhere(kernel, 'cli-turn', 'running')

              const joined = yield* kernel.invoke(goalsContinue, { goalId: goal.id, runId: 'cli-turn', state: 'completed' })
              assert.strictEqual(joined.action, 'round', 'the goal still answers with a round')
              assert.include(joined.note, 'joined', 'and says the round joined a turn already running')
              const { goal: afterJoin, events } = yield* kernel.invoke(goalsGet, { id: goal.id })
              assert.strictEqual(afterJoin?.rounds, 0, 'a turn already running is no round the goal spent')
              assert.strictEqual(yield* Ref.get(started), 0, 'agent.run started no turn for it')
              assert.include(events.find(event => event.kind === 'round')?.detail ?? '', 'no round used')
              assert.include(events.find(event => event.kind === 'round')?.detail ?? '', 'cli-turn')

              yield* Deferred.succeed(gate, undefined)
              assert.isTrue(Exit.isSuccess(yield* Fiber.await(held)), 'the held turn completes once it is released')

              // Three turns of the thread that are not the goal's own end one after another: each continues the goal, and
              // the goal spends one round per turn `agent.run` really started, never more.
              for (const turn of ['mail-turn', 'wake-turn', 'sweep-turn']) {
                yield* kernel.invoke(runsStart, { kind: 'agent.external.test', input: {}, threadId: thread.id, runId: turn })
                yield* kernel.invoke(goalsContinue, { goalId: goal.id, runId: turn, state: 'completed' })
                const rounds = (yield* kernel.invoke(goalsGet, { id: goal.id })).goal?.rounds ?? 0
                assert.isAtMost(rounds, yield* Ref.get(started), `rounds stay within the turns agent.run started (after ${turn})`)
              }
              assert.strictEqual((yield* kernel.invoke(goalsGet, { id: goal.id })).goal?.rounds ?? 0, yield* Ref.get(started))

              yield* kernel.invoke(goalsComplete, { id: goal.id, evidence: 'the CLI turns ended and the goal counted only its own rounds' })
            }),
          })
        }),
      ),
    60_000,
  )
})
