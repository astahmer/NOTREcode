import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin, AgentLoopSettings, ThreadSettings } from '@notrecode/agent-loop'
import { budgetsPlugin } from '@notrecode/budgets'
import { type DecideOutcome, decideAsk } from '@notrecode/decide/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { projectChecksPlugin } from '@notrecode/project-checks'
import { type CheckDefinition, ProjectChecksOptions } from '@notrecode/project-checks/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsWatch } from '@notrecode/runs'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { builtin, local } from '@notrecode/runtime'
import { withoutToolingBuiltins } from '@notrecode/runtime/testing'
import { type Fire, triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, Layer, Option, Queue, Schema, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { type Goal, goalsPlugin, type GoalsOptions, goalsWatch } from '../src/index.ts'
import { RunStates } from '@notrecode/runs/contracts'

const NoConfig = Schema.Struct({})

const alice = human('alice', { correlationId: 'test' })

/** Where a scenario's checks run: a scratch directory, so `checks.run` has a real root to spawn in. */
export interface ChecksFixture {
  readonly root: string
  readonly definitions: ReadonlyArray<CheckDefinition>
}

/** The `workspaceRoot` a scenario's checks run in: the only implementation, so nothing outranks it. */
const scratchWorkspace = (root: string) =>
  definePlugin({
    id: 'goals-test-workspace',
    version: '0.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'goals-test', strength: 'normal', run: () => Effect.succeed({ root }) })]),
  })

/**
 * A rules judge in place of the seam's model turn: it answers through the real `decide.ask` operation with `rule`'s
 * verdict on the evidence the goal built, so a scenario counts judge calls apart from the working agent's model calls.
 */
const rulesJudge = (rule: (input: typeof decideAsk.input.Type) => Effect.Effect<'pass' | 'fail'>) =>
  definePlugin({
    id: 'goals-test-judge',
    version: '0.0.0',
    setup: Effect.succeed([
      contribute(decideAsk).impl({
        name: 'rules',
        overrides: ['decide/judge-turn'],
        run: input =>
          Effect.map(rule(input), (verdict): DecideOutcome => ({
            verdict,
            reason: verdict === 'pass' ? 'the evidence meets the criteria' : 'the evidence does not meet the criteria yet',
            decidedBy: 'goals-test/rules',
            model: null,
            costMicros: 0,
          })),
      }),
    ]),
  })

/** An agent calling from inside a turn of `thread`, as the agent loop calls its tools. */
export const agentIn = (thread: string): Invocation => agent('agent:default', { onBehalfOf: alice.participant, scope: { thread }, correlationId: 'agent-test' })

/** A CLI agent (Claude Code, Codex) calling from inside a turn of `thread`, as notrecode's MCP server scopes its calls. */
export const mcpIn = (thread: string | undefined): Invocation => ({
  participant: { id: 'mcp:claude-code', kind: 'mcp', onBehalfOf: alice.participant },
  scope: thread === undefined ? {} : { thread },
  correlationId: 'mcp-test',
})

/** The round a request answers, read from the newest `<goal_round>` prompt; 0 outside a round. */
export const roundOf = (request: ModelRequest): number => {
  const prompt = request.messages.findLast(message => message.role === 'user' && message.content.includes('<goal_round>'))
  const match = prompt?.role === 'user' ? /Round: (\d+)\//.exec(prompt.content) : null
  return match === null ? 0 : Number(match[1])
}

/** Whether the request is the step after a tool call (the model answers the tool result). */
export const afterTool = (request: ModelRequest) => request.messages.at(-1)?.role === 'tool'

/**
 * One process lifetime on `home`: the local runtime (threads, runs, inbox, mcp…) with a scripted model whose every turn
 * is `script`, the default agent allowed the goal tools, the triggers plugin and the goals plugin under test.
 */
export const session = <A, E>(input: {
  readonly home: string
  readonly script: (request: ModelRequest) => ScriptedTurn
  readonly goals?: GoalsOptions
  /** Load the budgets plugin and price every scripted token at 1 µ$, so a goal budget can run out. */
  readonly budgets?: boolean
  /** Leave the default agent without a model, so a round on a thread nothing picked a model for is refused. */
  readonly unrouted?: boolean
  /** The default agent's definition, on the scripted model (a goal round runs only on a model its thread or agent names); by default it has the goal tools always loaded. */
  readonly agent?: { readonly tools: ReadonlyArray<string>; readonly deferredTools?: ReadonlyArray<string>; readonly deferred?: 'always' }
  /** More agents beside the default one, by id, each on the scripted model. */
  readonly agents?: ReadonlyArray<string>
  /** Load project-checks with these checks, run in `root`. */
  readonly checks?: ChecksFixture
  /** Answer `decide.ask` with this rule instead of a model turn. */
  readonly judge?: (input: typeof decideAsk.input.Type) => Effect.Effect<'pass' | 'fail'>
  /** Built-ins a person switched off, by id. */
  readonly off?: ReadonlyArray<string>
  /** More plugins beside the ones under test: the operations a scenario's guard reads. */
  readonly plugins?: ReadonlyArray<Plugin | Plugin<SqlClient.SqlClient>>
  readonly use: Effect.Effect<A, E, Kernel | Scope.Scope | SqlClient.SqlClient>
}) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        modelsPlugin(),
        input.budgets === true
          ? scriptedModels({ turns: [input.script], repeat: true, price: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 } })
          : scriptedModels({ turns: [input.script], repeat: true }),
      ],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      // Its settings declare the thread-scoped keys (`agent-loop.modelRoute`) config.set may write for a thread.
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      threadOnlySettings: ThreadSettings.threadOnlyFields,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            {
              id: 'default',
              ...(input.unrouted === true ? {} : { model: 'scripted/default' }),
              ...(input.agent ?? { tools: ['goals.get', 'goals.complete', 'goals.block', 'goals.extend'] }),
            },
            ...(input.agents ?? []).map(id => ({ id, model: 'scripted/default' })),
          ],
        }),
      ],
    }),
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
          builtin({
            id: 'goals-test-workspace',
            description: 'A scratch workspace for the checks a scenario declares.',
            enabledByDefault: true,
            config: NoConfig,
            plugins: () => [scratchWorkspace(input.checks?.root ?? '')],
          }),
        ]),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    // The config built-in writes a thread's route (`agent-loop.modelRoute`), the one a goal round runs on.
    // A scenario with checks brings its own `workspace.root`, so the plugins built on the real one stay out of it.
    builtins: distribution =>
      withConfigBuiltin([
        ...(input.checks === undefined ? distribution : withoutToolingBuiltins(distribution)).filter(
          entry => !['triggers', 'goals', ...(input.off ?? [])].includes(entry.id),
        ),
        ...extra,
      ]),
    plugins: [
      triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
      goalsPlugin(input.goals),
      ...(input.budgets === true ? [budgetsPlugin({})] : []),
      ...(input.judge === undefined ? [] : [rulesJudge(input.judge)]),
      ...(input.plugins ?? []),
    ],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: input.home } })))
  return input.use.pipe(Effect.provideService(CurrentInvocation, alice), Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/** The trigger supervisor in the background, as `notre serve` runs it; its fires are handed out one by one. */
export const supervise = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const fires = yield* Queue.unbounded<Fire>()
    yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))

    return fires
  })

/** Waits for the thread's goal to reach a state, on the goal's own change feed (no polling, no sleep). */
export const goalWhere = (kernel: KernelShape, threadId: string, predicate: (goal: Goal) => boolean) =>
  kernel.stream(goalsWatch, { threadId }).pipe(
    Stream.map(event => event.goal),
    Stream.filter((goal): goal is Goal => goal !== null && predicate(goal)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  )

/** Waits until a run reaches a terminal state. */
export const runEnded = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
    Stream.runHead,
  )
