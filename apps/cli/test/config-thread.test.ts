import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { configSet } from '@notrecode/config'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { provideSetup } from '@notrecode/kernel/plugin'
import { ModelsConfig, scriptedModels } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { approvalsGetMode, fsWrite } from '@notrecode/tools-core/contracts'
import { agent } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Effect, Layer, Schema } from 'effect'
import { cliRuntimeLayer } from '../src/profile.ts'
import { scratch } from '@notrecode/cli-testing/scratch'

const agentIn = (thread: string, project: string) => agent('agent:default', { scope: { project, thread }, correlationId: `test:${thread}` })

const ModelOf = Schema.Struct({ model: Schema.String })

/**
 * Thread-scoped settings reach their consumers through `config.resolve` in a real CLI runtime: a value set with
 * `config.set --thread` changes that thread only, without a restart.
 */
describe('thread-scoped settings', () => {
  it.live(
    'approvals.mode and the agent model per thread: the thread value wins there, every other thread keeps the installation value',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const offered: Array<ReadonlyArray<string>> = []
        const record = (request: ModelRequest) => {
          offered.push((request.tools ?? []).map(tool => tool.name))
          return { text: ['ok'] }
        }
        // Every turn records what it was offered; the provider restarts its list when a generation rebuilds it. A script
        // file holds JSON turns only, so the recording provider comes in as a plugin of its own.
        const recorded = provideSetup(
          scriptedModels({ provider: 'recorded', models: ['default', 'thread-model'], turns: [record, record, record, record] }),
          Layer.succeed(ModelsConfig, {}),
        )
        const runtime = Layer.unwrap(
          cliRuntimeLayer({
            project: dirs.project,
            capabilities: ['models', 'tools', 'agent-loop', 'config'],
            plugins: [recorded],
            scripted: undefined,
          }),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } })))))
        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(configSet, { key: 'agent-loop.defaultModel', value: 'recorded/default' })
          const own = yield* kernel.invoke(threadsCreate, { title: 'yolo' })
          const other = yield* kernel.invoke(threadsCreate, { title: 'careful' })
          const project = own.project ?? dirs.project

          // Before: both threads ask.
          assert.strictEqual(
            (yield* Effect.flip(kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn(own.id, project)))))._tag,
            'ApprovalRequired',
          )

          const set = yield* kernel.invoke(configSet, { key: 'approvals.mode', value: 'full-access', scope: 'thread', thread: own.id })
          assert.deepInclude(set, { scope: 'thread', restartRequired: false, live: null })
          assert.deepInclude(set.effective, { value: 'full-access', source: 'thread' })

          assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn(own.id, project)))).created)
          // Even a full-access thread cannot grant device consent through the general settings registry.
          for (const scope of ['installation', 'project'] as const) {
            for (const field of ['useDevices', 'agentAccess', 'projectAgentAccess']) {
              const value = field === 'projectAgentAccess' ? { [project]: true } : true
              const write = kernel.invoke(configSet, { key: 'device-cockpit.' + field, value, scope })
              const refused = yield* Effect.flip(write.pipe(withInvocation(agentIn(own.id, project))))
              assert.strictEqual(refused._tag, 'ConfigKeyUnknown')
            }
          }
          const asked = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'b.txt', content: 'b' }).pipe(withInvocation(agentIn(other.id, project))))
          assert.strictEqual(asked._tag, 'ApprovalRequired', 'the other thread keeps the installation mode')
          assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agentIn(own.id, project))), {
            mode: 'full-access',
            source: 'thread',
          })

          // The agent loop reads the thread's model per turn.
          yield* kernel.invoke(configSet, { key: 'agent-loop.defaultModel', value: 'recorded/thread-model', scope: 'thread', thread: own.id })
          const runModel = (thread: string) =>
            Effect.gen(function* () {
              yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'hi' }] })
              const started = yield* kernel.invoke(agentRun, { threadId: thread, wait: true })
              const run = yield* kernel.invoke(runsGet, { runId: started.runId })

              return (yield* Schema.decodeUnknownEffect(ModelOf)(run.input)).model
            })
          assert.strictEqual(yield* runModel(own.id), 'recorded/thread-model')
          assert.strictEqual(yield* runModel(other.id), 'recorded/default', 'other threads keep the configured default')

          // Code mode turns on live (a new generation, no restart), and one thread asks for both tool modes.
          const enabled = yield* kernel.invoke(configSet, { key: 'codemode.enabled', value: true })
          assert.isNotNull(enabled.live?.generation)
          yield* kernel.invoke(configSet, { key: 'codemode.toolMode', value: 'both', scope: 'thread', thread: own.id })
          assert.notInclude(offered[0] ?? [], 'codemode_run', 'before: code mode is not loaded')
          yield* runModel(own.id)
          yield* runModel(other.id)
          assert.include(offered.at(-2) ?? [], 'codemode_run', 'the thread in `both` mode is offered codemode_run')
          assert.notInclude(offered.at(-1) ?? [], 'codemode_run', 'the other thread stays in the default `tools` mode')
        }).pipe(Effect.provide(runtime))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
