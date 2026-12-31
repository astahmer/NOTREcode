import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentRun, turnRunKind } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { type CheckDefinition, ProjectChecksOptions } from '@notrecode/project-checks/contracts'
import { projectChecksPlugin } from '@notrecode/project-checks'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { builtin, local } from '@notrecode/runtime'
import { withoutToolingBuiltins } from '@notrecode/runtime/testing'
import { runKind, runsStart, runsWatch } from '@notrecode/runs'
import { RunScope } from '@notrecode/runs/authoring'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Queue, Ref, Result, Schema, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { plansPlugin } from '../src/index.ts'

const alice: Invocation = { participant: { id: 'alice', kind: 'human' }, scope: {}, correlationId: 'test' }

export { alice }

/** An agent calling from inside a turn of `thread`, as the agent loop calls its tools. */
export const agentIn = (thread: string): Invocation => ({
  participant: { id: 'agent:default', kind: 'agent', onBehalfOf: alice.participant },
  scope: { thread },
  correlationId: 'agent-test',
})

const NoConfig = Schema.Struct({})

/** The `workspaceRoot` a scenario's checks run in: the only implementation, so nothing outranks it. */
const scratchWorkspace = (root: string) =>
  definePlugin({
    id: 'plans-test-workspace',
    version: '0.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({
        name: 'plans-test',
        strength: 'normal',
        run: () => Effect.succeed({ root }),
      }),
    ]),
  })

/**
 * One process lifetime on `home`: the local runtime (threads, runs, agent plan, mcp…) with this plugin under test. The
 * goals, decide, triggers and delegation builtins stay out: a plan in this suite runs its own steps, with no round
 * driver and no judge. `checks` loads project-checks with the checks a scenario declares, since `checks.*` is off by
 * default and a `Checks` condition is exactly what those scenarios exercise. The plans builtin is replaced by the plugin
 * instance under test, so setup is the real one.
 */
/** Where a scenario's checks run: a scratch directory, so `checks.run` has a real root to spawn in. */
export interface ChecksFixture {
  readonly root: string
  readonly definitions: ReadonlyArray<CheckDefinition>
}

/**
 * A stand-in for the agent loop that counts the turns a plan asks for. The probe's whole claim is "a guard that already
 * holds costs no model call", so the test counts `agent.run` calls instead of tokens: with the real loop out of the
 * runtime, one call here is one agent round a plan would have spent.
 */
export interface TurnCounter {
  readonly calls: Ref.Ref<number>
  /** Set by `holdingTurns`: each turn is a real `agent.turn` run that holds until it is cancelled, announced here once it runs. */
  readonly holding?: Queue.Queue<string>
  /** Micro-dollars each counted turn meters, so a step's own budget has something to count. */
  readonly spendMicros?: number
}

/** What one counted turn meters: a step that ran one round reads exactly this many tokens. */
export const turnTokens = { inputTokens: 10, outputTokens: 4 }

export const turnCounter = Effect.map(Ref.make(0), calls => ({ calls }))

/** The same counter, metering `spendMicros` a turn: what a scripted round costs the usage rows it writes. */
export const spendingTurns = (spendMicros: number) => Effect.map(Ref.make(0), calls => ({ calls, spendMicros }))

/** A turn counter whose turns hold like a long model call: each one runs until something cancels it. */
export const holdingTurns = Effect.map(Effect.all([Ref.make(0), Queue.unbounded<string>()]), ([calls, holding]) => ({ calls, holding }))

const holdingAgent = (counter: TurnCounter, holding: Queue.Queue<string>) =>
  definePlugin({
    id: 'plans-test-agent',
    version: '0.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      ...runKind({
        kind: turnRunKind,
        description: 'A turn that holds until it is cancelled.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: null,
        run: () =>
          Effect.gen(function* () {
            const scope = yield* RunScope
            yield* Queue.offer(holding, scope.runId)
            yield* scope.stopRequested

            return {}
          }),
      }),
      contribute(agentRun).impl({
        name: 'holding',
        run: Effect.fn('holding turn')(function* (input) {
          yield* Ref.update(counter.calls, calls => calls + 1)
          const kernel = yield* Kernel
          const turn = yield* kernel
            .invoke(runsStart, { kind: turnRunKind, threadId: input.threadId, runId: input.runId ?? 'holding-turn', input: {} })
            .pipe(Effect.orDie)

          return { runId: turn.runId, started: true, state: turn.state }
        }),
      }),
    ]),
  })

const turnsCounted = (counter: TurnCounter) =>
  definePlugin({
    id: 'plans-test-agent',
    version: '0.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      contribute(agentRun).impl({
        name: 'counting',
        run: Effect.fn('counting turn')(function* (input) {
          yield* Ref.update(counter.calls, calls => calls + 1)
          const runId = input.runId ?? 'counting-turn'
          // A turn meters its model calls under its own run id, as the agent loop does: what plans reads per round.
          const kernel = yield* Kernel
          yield* kernel
            .invoke(usageRecord, {
              provider: 'scripted',
              model: 'counting',
              thread: input.threadId,
              ...turnTokens,
              cachedTokens: 0,
              costMicros: counter.spendMicros ?? 0,
              measured: true,
            })
            .pipe(
              withInvocation({ participant: { id: 'agent:default', kind: 'agent' }, scope: { thread: input.threadId }, correlationId: runId }),
              Effect.orDie,
            )

          return { runId, started: true, state: 'completed' }
        }),
      }),
    ]),
  })

const countingAgent = (counter: TurnCounter) => (counter.holding === undefined ? turnsCounted(counter) : holdingAgent(counter, counter.holding))

export const session = <A, E>(input: {
  readonly home: string
  readonly checks?: ChecksFixture
  /** Replaces the agent loop with a turn counter: a plan round then costs one countable call and never a model. */
  readonly agent?: TurnCounter
  /** Built-ins a person switched off, by id. */
  readonly off?: ReadonlyArray<string>
  /** What a scenario's plans call besides the runtime's own operations. */
  readonly plugins?: ReadonlyArray<Plugin>
  readonly use: Effect.Effect<A, E, Kernel | Scope.Scope | SqlClient.SqlClient>
}) => {
  const agent = input.agent
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution =>
      withConfigBuiltin([
        // A scenario's checks run on the scratch `workspace.root` below, so the plugins built on the real one stay out of
        // it, as the agent loop does when a counting agent stands in for it.
        ...(input.checks === undefined ? distribution : withoutToolingBuiltins(distribution)).filter(
          entry => !(agent !== undefined && entry.id === 'agent-loop') && !(input.off ?? []).includes(entry.id),
        ),
        builtin({ id: 'plans', description: 'Plans under test.', enabledByDefault: true, config: NoConfig, plugins: () => [plansPlugin()] }),
        ...(input.plugins === undefined
          ? []
          : [
              builtin({
                id: 'plans-test-fixtures',
                description: 'What a plan under test calls.',
                enabledByDefault: true,
                config: NoConfig,
                plugins: () => [...(input.plugins ?? [])],
              }),
            ]),
        ...(agent === undefined
          ? []
          : [
              builtin({
                id: 'plans-test-agent',
                description: 'A counting agent loop, not a model.',
                enabledByDefault: true,
                config: NoConfig,
                plugins: () => [countingAgent(agent)],
              }),
            ]),
        ...(input.checks === undefined
          ? []
          : [
              builtin({
                id: 'project-checks',
                description: 'Project checks under test.',
                enabledByDefault: true,
                config: ProjectChecksOptions,
                plugins: () => [projectChecksPlugin({ checks: [...(input.checks?.definitions ?? [])] })],
              }),
              // `checks.run` spawns in the thread's workspace, which a thread of a project-less home has none of: this
              // fixture says where it works, the way tools-core or workspace does in an installation.
              builtin({
                id: 'plans-test-workspace',
                description: 'A scratch workspace for the checks a scenario declares.',
                enabledByDefault: true,
                config: NoConfig,
                plugins: () => [scratchWorkspace(input.checks?.root ?? '')],
              }),
            ]),
      ]),
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: input.home } })))
  // A plan's steps run on its thread's route, which plans.start fills from the person's Use for new threads: the
  // installation picks one, as setup does, unless a counting agent stands in for the loop.
  const picked = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${input.home}/config.json`
    if (agent !== undefined || (yield* fs.exists(file))) return
    yield* fs.makeDirectory(input.home, { recursive: true })
    yield* fs.writeFileString(file, JSON.stringify({ plugins: { builtin: { 'agent-loop': { config: { modelRoute: startRoute } } } } }))
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie)
  return Effect.andThen(
    picked,
    input.use.pipe(Effect.provideService(CurrentInvocation, alice), Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment)))),
  )
}

const startRoute = { model: 'scripted/default', account: null, effort: null }

/**
 * A plan parks in `waiting` before and after every wait, so a test cannot tell "the signal landed" from "it did not" by
 * state alone: it waits on the lifecycle event that names what the run waits for. Every wait here is on a run event, not
 * on a timer.
 */
const lifecycle = (runId: string) =>
  Stream.unwrap(
    Effect.map(Effect.service(Kernel), kernel =>
      kernel
        .stream(runsWatch, { runId })
        .pipe(Stream.filterMap(entry => (entry.event._tag === 'Lifecycle' ? Result.succeed(entry.event) : Result.fail(entry.event)))),
    ),
  )

/** Waits until the plan parks on a person's gate. */
export const untilApproval = (runId: string) =>
  lifecycle(runId).pipe(
    Stream.filter(entry => entry.pendingApproval !== null),
    Stream.runHead,
  )

/** Waits until the plan parks on `plan.extend` (its round cap, a stall, a condition it cannot run, a rejection). */
export const untilParked = (runId: string) =>
  lifecycle(runId).pipe(
    Stream.filter(entry => entry.pendingWait?.event === 'plan.extend'),
    Stream.runHead,
  )

/** Waits until the run reaches `state`. */
export const untilState = (runId: string, state: string) =>
  lifecycle(runId).pipe(
    Stream.filter(entry => entry.state === state),
    Stream.runHead,
  )
