import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPayers } from '@notrecode/models'
import { threadsCreate } from '@notrecode/threads/contracts'
import { configSet } from '@notrecode/config/contracts'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { Effect, Ref, type Scope } from 'effect'
import { agentCliFallback, type AgentInfo, type AgentLoopSettings, agentRun, agentsGet, agentsList } from '../src/index.ts'
import { scratch, session } from './harness.ts'

/**
 * A model id names the runtime that runs it (`claude-code/claude-opus-5-5`): a turn that names such a model and no agent
 * runs on that runtime, whatever the installation's or the thread's default agent is. Seen live: subagents asked for
 * `claude-code/claude-opus-5-5` ran on codex (the default agent) and failed at once with "codex cannot run".
 */

const runtimeInfo = (id: string): AgentInfo => ({
  id,
  description: `A fixture runtime agent served by its own plugin (${id}).`,
  model: null,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 50,
  isDefault: false,
})

/** A runtime agent as a plugin contributes it: its `agents.list` entry and its own `agent.run` impl keyed by id. */
const runtimeAgent = (id: string, calls: Ref.Ref<ReadonlyArray<string>>, models: ReadonlyArray<string> = []) =>
  definePlugin({
    id: `fixture-runtime-${id}`,
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentsList).finalize({
        name: id,
        map: (agents, input) => {
          const listed = agents.some(agent => agent.id === id) ? agents : [...agents, { ...runtimeInfo(id), external: true }]
          // Like a CLI nobody read in this process: its catalog is known only once read.
          if (input.includeModels !== true || input.readModels !== true) return Effect.succeed(listed)
          const modelChoices = models.map(model => ({ id: model, source: 'configured' as const, accounts: [], available: true, efforts: [] }))
          return Effect.succeed(listed.map(agent => (agent.id === id ? { ...agent, modelChoices } : agent)))
        },
      }),
      contribute(agentsGet).around({
        name: id,
        band: 'policy',
        wrap: next => input => (input.id === id ? Effect.succeed(runtimeInfo(id)) : next(input)),
      }),
      contribute(agentRun).impl({
        name: id,
        strength: 'normal',
        match: { keys: [id] },
        run: input =>
          Ref.update(calls, ids => [
            ...ids,
            [
              input.agent ?? 'default',
              input.model ?? 'none',
              ...(input.profile === undefined ? [] : [`as ${input.profile}`]),
              ...(input.movedFrom === undefined ? [] : [`from ${input.movedFrom.model}: ${input.movedFrom.why}`]),
            ].join(' '),
          ]).pipe(Effect.as({ runId: `fixture-${id}-run`, started: true, state: 'queued' as const })),
      }),
    ]),
  })

/** Every test boots the real local runtime (SQLite, the built-ins): over 2 s at load 30. */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), 30_000)

const withRuntimes = (
  use: (calls: Ref.Ref<ReadonlyArray<string>>) => Effect.Effect<void, unknown, Kernel>,
  options: {
    readonly defaultAgent?: string
    readonly models?: Readonly<Record<string, ReadonlyArray<string>>>
    /** The loop's whole settings, in place of the default and agent above. */
    readonly agentLoop?: AgentLoopSettings
    readonly plugins?: ReadonlyArray<Plugin<never>>
  } = {},
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const calls = yield* Ref.make<ReadonlyArray<string>>([])
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        config: true,
        turns: [],
        agentLoop: options.agentLoop ?? { defaultModel: 'scripted/default', defaultAgent: options.defaultAgent ?? 'codex' },
        plugins: [
          runtimeAgent('codex', calls, options.models?.['codex']),
          runtimeAgent('claude-code', calls, options.models?.['claude-code']),
          runtimeAgent('vibe', calls, options.models?.['vibe']),
          ...(options.plugins ?? []),
        ],
      },
      use(calls),
    )
  })

describe('a model id picks its runtime', () => {
  live('agent.run with a claude-code model and no agent runs on claude-code, not on the default codex', () =>
    withRuntimes(calls =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const started = yield* kernel.invoke(agentRun, { threadId: 'thread-fixture', model: 'claude-code/claude-opus-5-5', wait: false })
        assert.strictEqual(started.runId, 'fixture-claude-code-run')
        assert.deepStrictEqual(yield* Ref.get(calls), ['claude-code claude-code/claude-opus-5-5'])
      }),
    ),
  )

  live("the caller's model outranks the thread's own agent", () =>
    withRuntimes(calls =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'a codex thread' })
        yield* kernel.invoke(configSet, { key: 'agent-loop.defaultAgent', value: 'codex', scope: 'thread', thread: thread.id })
        yield* kernel.invoke(agentRun, { threadId: thread.id, model: 'claude-code/claude-opus-5-5', wait: false })
        assert.deepStrictEqual(yield* Ref.get(calls), ['claude-code claude-code/claude-opus-5-5'])
      }),
    ),
  )

  // QA remote 2026-12-11 row 12: `notre ops run agent.run '{threadId,message}'` on a thread that runs claude-code/haiku failed
  // on the native loop with "No configured provider can serve model claude-code/haiku".
  live('agent.run with only a thread runs on the runtime its saved route or model names, not the native default', () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const routed = yield* kernel.invoke(threadsCreate, { title: 'a routed claude thread' })
          const route = { model: 'claude-code/haiku', account: null, effort: null }
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: routed.id })
          yield* kernel.invoke(agentRun, { threadId: routed.id, wait: false })
          const modelled = yield* kernel.invoke(threadsCreate, { title: 'a claude thread by model' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.defaultModel', value: 'claude-code/haiku', scope: 'thread', thread: modelled.id })
          yield* kernel.invoke(agentRun, { threadId: modelled.id, wait: false })
          assert.deepStrictEqual(
            (yield* Ref.get(calls)).map(call => call.split(' ')[0]),
            ['claude-code', 'claude-code'],
          )
        }),
      { defaultAgent: 'default' },
    ),
  )

  // Owner 2026-12-15: no turn starts on a default, so a saved `defaultAgent: codex` no longer takes a bare model to codex.
  live('a model with no runtime namespace no CLI lists stays on the native loop, whatever defaultAgent says', () =>
    withRuntimes(calls =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'a bare model' })
        yield* Effect.exit(kernel.invoke(agentRun, { threadId: thread.id, model: 'gpt-5.5', wait: false }))
        assert.deepStrictEqual(yield* Ref.get(calls), [])
      }),
    ),
  )

  // QA 2026-12-11 row 9: `--model gpt-6.1-sol` (the web picker's label) failed on the native loop with "No configured
  // provider can serve model gpt-6.1-sol", while `codex/gpt-6.1-sol` answered.
  live('a bare model id one CLI lists runs on that CLI under its namespaced id', () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(agentRun, { threadId: 'thread-fixture', model: 'gpt-6.1-sol', wait: false })
          assert.deepStrictEqual(yield* Ref.get(calls), ['codex codex/gpt-6.1-sol'])
        }),
      { defaultAgent: 'default', models: { codex: ['gpt-6.1-sol'], 'claude-code': ['sonnet'] } },
    ),
  )

  // Owner d22#1099: the role is picked in the composer's agent select, the model in the model picker. A role of the loop's
  // own with a CLI's model runs on that CLI instead of failing on the native loop, which cannot serve the model.
  live("a native role with a CLI's model route runs on that CLI", () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const route = { model: 'claude-code/claude-opus-5-5', account: null, effort: null }
          const started = yield* kernel.invoke(agentRun, { threadId: 'thread-fixture', agent: 'reviewer', route, wait: false })
          assert.strictEqual(started.runId, 'fixture-claude-code-run')
          assert.deepStrictEqual(yield* Ref.get(calls), ['claude-code none as reviewer'], 'the CLI runs the turn carrying the role')
        }),
      {
        agentLoop: {
          defaultModel: 'scripted/default',
          defaultAgent: 'default',
          agents: [
            { id: 'default', model: 'scripted/default' },
            { id: 'reviewer', instructions: 'Review the diff.' },
          ],
        },
      },
    ),
  )

  // 2026-12-18: an @marketing thread (harness claude-code) whose composer sends the thread's route on each turn ran on
  // claude-code without the agent's brief: the CLI was started with no --append-system-prompt.
  live("a thread's own agent on a CLI harness keeps its brief when the turn names only the route", () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'an agent on claude-code' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'marketing', scope: 'thread', thread: thread.id })
          const route = { model: 'claude-code/opus', account: null, effort: null }
          yield* kernel.invoke(agentRun, { threadId: thread.id, route, wait: false })
          assert.deepStrictEqual(yield* Ref.get(calls), ['claude-code none as marketing'], 'the CLI runs the turn carrying the agent')
        }),
      {
        agentLoop: {
          defaultModel: 'scripted/default',
          defaultAgent: 'default',
          agents: [
            { id: 'default', model: 'scripted/default' },
            { id: 'marketing', harness: 'claude-code', model: 'claude-code/claude-opus-5-5', instructions: 'Sell.' },
          ],
        },
      },
    ),
  )

  live('a bare model id several CLIs list is refused with the namespaced ids to copy', () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const refused = yield* kernel.invoke(agentRun, { threadId: 'thread-fixture', model: 'shared-model', wait: false }).pipe(Effect.flip)
          assert.strictEqual(refused._tag, 'AgentLoopFailure')
          assert.include('hint' in refused ? refused.hint : '', 'codex/shared-model')
          assert.include('hint' in refused ? refused.hint : '', 'claude-code/shared-model')
          assert.deepStrictEqual(yield* Ref.get(calls), [])
        }),
      { defaultAgent: 'default', models: { codex: ['shared-model'], 'claude-code': ['shared-model'] } },
    ),
  )

  // Owner 2026-12-16 (option b): an agent a CLI harness runs never runs that CLI's own default model.
  live("an agent on a CLI harness runs its own model, not the thread's native route; with none the turn is refused", () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a native thread' })
          const route = { model: 'scripted/default', account: null, effort: null }
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
          const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread.id, agent: 'bare', wait: false }))
          assert.deepInclude(refused, { _tag: 'AgentModelMissing', agent: 'bare' })
          assert.include(refused._tag === 'AgentModelMissing' ? refused.hint : '', "@bare's model picker")
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'tuned', wait: false })
          assert.deepStrictEqual(yield* Ref.get(calls), ['codex codex/gpt-6.1-sol as tuned'], 'the CLI runs the agent’s model, and nothing ran for @bare')
          // A route the turn names is the thread's from then on, on a CLI harness as on a native agent.
          const named = { model: 'codex/gpt-6.1-sol', account: 'work', effort: null }
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'tuned', route: named, wait: false })
          const kept = yield* kernel.invoke(configResolve, { key: 'agent-loop.modelRoute', threadId: thread.id })
          assert.deepStrictEqual(kept.value, { ...named, account: null }, 'nobody picked the account, so later turns follow account routing')
        }),
      {
        agentLoop: {
          agents: [
            { id: 'bare', harness: 'codex' },
            { id: 'tuned', harness: 'codex', model: 'codex/gpt-6.1-sol' },
          ],
        },
      },
    ),
  )

  /** What each account can pay now, as ai-accounts answers it: `spent` ids are out until 1 January. */
  const payers = (spent: ReadonlyArray<string>) =>
    definePlugin({
      id: 'fixture-payers',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(modelsPayers).impl({
          name: 'fixture',
          strength: 'normal',
          run: ({ provider }) =>
            Effect.succeed(
              (provider === 'vibe' ? ['vibe-1'] : ['api-1', 'api-2']).map(id =>
                spent.includes(id)
                  ? { id, usable: false, left: 0, reason: 'spent', until: Date.UTC(2027, 0, 1) }
                  : { id, usable: true, left: 50, reason: null, until: null },
              ),
            ),
        }),
      ]),
    })
  const vibeModel = 'vibe/deepseek-v4-1-flash-1017'
  const executor: AgentLoopSettings = {
    defaultModel: 'scripted/default',
    agents: [
      {
        id: 'executor',
        model: 'scripted/default',
        account: 'api-1',
        fallbacks: [
          { model: 'scripted/default', account: 'api-2' },
          { model: vibeModel, account: 'vibe-1', harness: 'vibe' },
        ],
      },
    ],
  }
  /** What reached a CLI when @executor runs once with these accounts spent. A native turn reaches none. */
  const reached = (spent: ReadonlyArray<string>, expected: ReadonlyArray<string>, route?: typeof agentRun.input.Type.route) =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'an executor thread' })
          yield* Effect.ignore(kernel.invoke(agentRun, { threadId: thread.id, agent: 'executor', wait: false, ...(route === undefined ? {} : { route }) }))
          assert.deepStrictEqual(yield* Ref.get(calls), expected)
        }),
      { agentLoop: executor, plugins: [payers(spent)] },
    )

  // Asks h9f7052q and sfp94rvk: @executor's API routes were all spent and it stopped, though its Vibe CLI account had room.
  live('a native agent whose API accounts are spent runs on its CLI fallback, and the turn carries why', () =>
    reached(
      ['api-1', 'api-2'],
      [`vibe ${vibeModel} as executor from scripted/default: api-1 spent until 2027-01-01T00:00Z, api-2 spent until 2027-01-01T00:00Z`],
    ),
  )

  // Work item v7k3h8mq: a delegated @executor waited for its API reset (`plugins/delegation`) while its Vibe account had room.
  live('agent.cliFallback answers what the next turn would do, before anything starts it', () =>
    withRuntimes(
      calls =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a waiting executor' })
          const next = kernel.invoke(agentCliFallback, { threadId: thread.id, agent: 'executor' })
          assert.deepStrictEqual(yield* next, { harness: 'vibe', model: vibeModel })
          // A person's pick of an account is exact: that turn waits for it.
          const picked = { model: 'scripted/default', account: 'api-1', effort: null }
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: picked, scope: 'thread', thread: thread.id })
          assert.isNull(yield* next)
          assert.deepStrictEqual(yield* Ref.get(calls), [], 'asking starts nothing')
        }),
      { agentLoop: executor, plugins: [payers(['api-1', 'api-2'])] },
    ),
  )

  live('agent.cliFallback is null while an API account has room', () =>
    withRuntimes(
      () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'an executor with room' })
          assert.isNull(yield* kernel.invoke(agentCliFallback, { threadId: thread.id, agent: 'executor' }))
        }),
      { agentLoop: executor, plugins: [payers(['api-1'])] },
    ),
  )

  live('an API route that has room keeps the turn off the CLI', () => reached(['api-1'], []))

  live('a CLI account that is spent too is never started', () => reached(['api-1', 'api-2', 'vibe-1'], []))

  live('a route whose account was named stays there, however spent', () =>
    reached(['api-1', 'api-2'], [], { model: 'scripted/default', account: 'api-1', effort: null }),
  )
})
