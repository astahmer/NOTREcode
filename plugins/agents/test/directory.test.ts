import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun, agentsList } from '@notrecode/agent-loop/contracts'
import { agentsEnable, agentsEvents, agentsRemove, agentsSave, agentsThreads, type AgentDraft } from '@notrecode/agents/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { firstBootInSetup, scratch, session } from './harness.ts'

const reviewer: AgentDraft = {
  handle: 'reviewer',
  name: 'Code reviewer',
  glyph: 'search',
  tone: 2,
  description: 'Reads a diff and names what breaks.',
  instructions: 'Role: review the change.\nOutput: a ranked list.',
  model: null,
  reasoningEffort: 'high',
  preset: null,
  enabled: true,
}

/** A CLI harness as its runtime plugin lists it: an external agent whose own catalog is `fixcli/sol-1`. */
const cliHarness = definePlugin({
  id: 'fixture-harness-fixcli',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(agentsList).finalize({
      name: 'fixcli',
      map: (agents, input) => {
        const row = {
          id: 'fixcli',
          description: 'A fixture CLI harness.',
          model: null,
          systemPrompt: '',
          tools: [],
          approvalMode: 'inherit' as const,
          maxSteps: 50,
          isDefault: false,
          external: true,
        }
        const modelChoices = [{ id: 'fixcli/sol-1', source: 'configured' as const, accounts: [], available: true, efforts: [] }]
        return Effect.succeed([...agents, input.includeModels === true ? { ...row, modelChoices } : row])
      },
    }),
  ]),
})

firstBootInSetup()

describe('the agent directory', () => {
  it.live(
    'saves, edits, turns off and removes an agent through agent-loop.agents, and records each step in its history',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, turns: [], plugins: [cliHarness] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // Owner 2026-12-15: there is no agent without a model, so a native agent saved with none is refused.
            const modelless = yield* Effect.flip(kernel.invoke(agentsSave, { agent: reviewer, create: true }))
            assert.strictEqual(modelless._tag, 'AgentModelRequired')
            const created = yield* kernel.invoke(agentsSave, { agent: { ...reviewer, model: 'scripted/fast' }, create: true })
            assert.deepStrictEqual(created, {
              handle: 'reviewer',
              created: true,
              changed: ['name', 'glyph', 'tone', 'description', 'instructions', 'model', 'reasoningEffort'],
            })
            const agents = yield* kernel.invoke(agentsList, {})
            const listed = agents.find(agent => agent.id === 'reviewer')
            const toolIds = (id: string) => agents.find(agent => agent.id === id)?.tools.map(tool => tool.operationId) ?? []
            assert.isAbove(toolIds('default').length, 9, 'the default agent has the plugins’ optional tools besides tools-core')
            assert.deepStrictEqual(toolIds('reviewer'), toolIds('default'), 'a new agent starts with @default’s tools')
            assert.deepInclude(listed, { name: 'Code reviewer', glyph: 'search', tone: 2, enabled: true, reasoningEffort: 'high', model: 'scripted/fast' })
            assert.include(listed?.systemPrompt ?? '', 'Role: review the change.', 'the brief follows the system prompt')

            const taken = yield* Effect.flip(kernel.invoke(agentsSave, { agent: reviewer, create: true }))
            assert.strictEqual(taken._tag, 'AgentHandleTaken')
            const unknown = yield* Effect.flip(kernel.invoke(agentsSave, { agent: { ...reviewer, handle: 'reviwer' } }))
            assert.strictEqual(unknown._tag, 'AgentUnknown')

            const edited = yield* kernel.invoke(agentsSave, { agent: { ...reviewer, instructions: 'Role: review.', model: 'scripted/default' } })
            assert.deepStrictEqual(edited.changed, ['instructions', 'model'])
            const unset = yield* Effect.flip(kernel.invoke(agentsSave, { agent: { handle: 'reviewer', model: null } }))
            assert.strictEqual(unset._tag, 'AgentModelRequired', 'clearing a native agent’s model is refused too')
            // Its routes: the account that pays for its model, then fallbacks in order, one kept but switched off.
            const routes = [
              { model: 'scripted/fast', account: 'api-2' },
              { model: 'scripted/default', enabled: false },
            ]
            const routed = yield* kernel.invoke(agentsSave, { agent: { handle: 'reviewer', account: 'api-1', fallbacks: routes } })
            assert.deepStrictEqual(routed.changed, ['account', 'fallbacks'])
            assert.deepInclude(
              (yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'reviewer'),
              { account: 'api-1', fallbacks: routes },
            )
            // Ask h9f7052q: a fallback may name the CLI harness that runs it, on a model of that harness's own catalog.
            const cliRoute = { model: 'fixcli/sol-1', account: 'fixcli-1', harness: 'fixcli' }
            const onHarness = yield* kernel.invoke(agentsSave, { agent: { handle: 'reviewer', fallbacks: [...routes, cliRoute] } })
            assert.deepStrictEqual(onHarness.changed, ['fallbacks'])
            assert.deepInclude(
              (yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'reviewer'),
              { fallbacks: [...routes, cliRoute] },
            )
            const foreignRoute = yield* Effect.flip(
              kernel.invoke(agentsSave, { agent: { handle: 'reviewer', fallbacks: [{ model: 'scripted/fast', harness: 'fixcli' }] } }),
            )
            assert.deepInclude(foreignRoute, { _tag: 'HarnessModelRequired', harness: 'fixcli', model: 'scripted/fast' })
            assert.include(foreignRoute._tag === 'HarnessModelRequired' ? foreignRoute.message : '', 'fallback 1')
            assert.include(foreignRoute._tag === 'HarnessModelRequired' ? foreignRoute.hint : '', 'fixcli/sol-1')
            const noRuntime = yield* Effect.flip(
              kernel.invoke(agentsSave, { agent: { handle: 'reviewer', fallbacks: [{ model: 'ghost/sol-1', harness: 'ghost' }] } }),
            )
            assert.deepInclude(noRuntime, { _tag: 'HarnessModelRequired', harness: 'ghost', model: 'ghost/sol-1' })
            const cleared = yield* kernel.invoke(agentsSave, { agent: { handle: 'reviewer', account: null, fallbacks: [] } })
            assert.deepStrictEqual(cleared.changed, ['account', 'fallbacks'])
            // Its harness: an external CLI runtime runs it, on a model of that CLI's own catalog (owner 2026-12-16, option
            // b: never the CLI's own default), and null brings it back to the native loop.
            const foreign = yield* Effect.flip(kernel.invoke(agentsSave, { agent: { handle: 'reviewer', harness: 'fixcli' } }))
            assert.deepInclude(foreign, { _tag: 'HarnessModelRequired', harness: 'fixcli', model: 'scripted/default' })
            const missing = yield* Effect.flip(kernel.invoke(agentsSave, { agent: { handle: 'reviewer', harness: 'fixcli', model: null } }))
            assert.deepInclude(missing, { _tag: 'HarnessModelRequired', harness: 'fixcli', model: null })
            assert.include(missing._tag === 'HarnessModelRequired' ? missing.hint : '', 'fixcli/sol-1')
            const onCli = yield* kernel.invoke(agentsSave, { agent: { handle: 'reviewer', harness: 'fixcli', model: 'fixcli/sol-1' } })
            assert.deepStrictEqual(onCli.changed, ['model', 'harness'])
            assert.deepInclude(
              (yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'reviewer'),
              { harness: 'fixcli', model: 'fixcli/sol-1' },
            )
            const native = yield* kernel.invoke(agentsSave, { agent: { handle: 'reviewer', harness: null, model: 'scripted/default' } })
            assert.deepStrictEqual(native.changed, ['model', 'harness'])
            assert.deepInclude(
              (yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'reviewer'),
              { harness: null },
            )
            yield* kernel.invoke(agentsEnable, { handle: 'reviewer', enabled: false })
            assert.deepInclude(
              (yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'reviewer'),
              { enabled: false, model: 'scripted/default' },
            )
            // Owner round 51: the default agent's model has one home, the installation's model setup picked, so the
            // panel shows it and a save there changes what new threads start on.
            const defaultSaved = yield* kernel.invoke(agentsSave, { agent: { handle: 'default', model: 'scripted/fast' } })
            assert.deepStrictEqual(defaultSaved.changed, ['model'])
            // Its home is Use for new threads (agent-loop.modelRoute), the one start setting.
            const startRoute = yield* kernel.invokeEncoded('config.get', { key: 'agent-loop.modelRoute' })
            assert.include(JSON.stringify(startRoute), '"model":"scripted/fast"')
            const agentsSetting = yield* kernel.invokeEncoded('config.get', { key: 'agent-loop.agents' })
            assert.notInclude(JSON.stringify(agentsSetting), 'scripted/fast', 'the default agent keeps no second copy in agent-loop.agents')
            assert.deepInclude(
              (yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'default'),
              { model: 'scripted/fast' },
            )

            const builtIn = yield* Effect.flip(kernel.invoke(agentsRemove, { handle: 'default', confirm: true }))
            assert.strictEqual(builtIn._tag, 'AgentBuiltIn')
            yield* kernel.invoke(agentsRemove, { handle: 'reviewer', confirm: true })
            assert.isUndefined((yield* kernel.invoke(agentsList, {})).find(agent => agent.id === 'reviewer'))

            const history = yield* kernel.invoke(agentsEvents, { handle: 'reviewer' })
            assert.deepStrictEqual(
              history.events.map(event => [event.kind, event.detail]),
              [
                ['removed', ''],
                ['disabled', ''],
                ['edited', 'model, harness'],
                ['edited', 'model, harness'],
                ['edited', 'account, fallbacks'],
                ['edited', 'fallbacks'],
                ['edited', 'account, fallbacks'],
                ['edited', 'instructions, model'],
                ['created', 'name, glyph, tone, description, instructions, model, reasoningEffort'],
              ],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime profile (SQLite files, every built-in) and writes the configuration five times.
    20_000,
  )

  it.live(
    'a turn that names a saved agent runs its brief and effort, and joins the threads that agent lists',
    () => {
      const requests: Array<ModelRequest> = []
      return Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            turns: [
              request => {
                requests.push(request)
                return { text: ['Looks fine.'] }
              },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // A named agent runs only on the model it names (plans/09-decisions.md: no turn starts on a default).
            yield* kernel.invoke(agentsSave, { agent: { ...reviewer, model: 'scripted/default' }, create: true })
            const thread = yield* kernel.invoke(threadsCreate, { title: 'Review the parser' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'review this' }] })
            const run = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'reviewer', wait: true })
            assert.deepInclude(run, { started: true, state: 'completed' })
            const used = yield* kernel.invoke(agentsThreads, { handle: 'reviewer' })
            assert.strictEqual(used.total, 1)
            assert.deepStrictEqual(
              used.threads.map(row => [row.threadId, row.title]),
              [[thread.id, 'Review the parser']],
            )
            assert.isNotNull(used.lastUsedAt)
            assert.strictEqual((yield* kernel.invoke(agentsThreads, { handle: 'default' })).total, 0)
          }),
        )
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            assert.lengthOf(requests, 1)
            assert.include(requests[0]?.system ?? '', 'Output: a ranked list.', "the agent's brief is in the system prompt")
            assert.strictEqual(requests[0]?.reasoningEffort, 'high', "the agent's own effort")
          }),
        ),
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      )
    },
    // Boots the local runtime profile and runs one scripted turn.
    20_000,
  )
})
