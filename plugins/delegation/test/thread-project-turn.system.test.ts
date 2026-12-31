import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { fakeProgram } from '@notrecode/agent-runtimes-test/fake-programs'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { claudeCodeRuntime } from '@notrecode/agent-runtimes'
import { scratch } from '@notrecode/cli-testing/scratch'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { ModelsConfig, modelsPlugin, scriptedModels } from '@notrecode/models'
import { runsPlugin, runsGet, runsWatch } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { triggersRunNow, triggersPlugin, wakeMe } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { agentDelegate } from '../src/contracts.ts'
import { delegationPlugin } from '../src/index.ts'

describe('thread projects before a turn', () => {
  for (const agent of ['default', 'claude-code']) {
    for (const creator of ['trigger', 'create', 'delegate']) {
      for (const hasProject of [false, true]) {
        it.live(
          `${creator} starts ${agent} ${hasProject ? 'in the parent project' : 'without a folder'}`,
          () =>
            Effect.gen(function* () {
              const dirs = yield* scratch
              const path = yield* Path.Path
              const fs = yield* FileSystem.FileSystem
              const cli = fakeProgram('fake-cli.mjs')
              yield* fs.writeFileString(path.join(dirs.project, 'marker'), 'only-parent')
              const services = Layer.mergeAll(
                NodeServices.layer,
                SqlitePlatform.node({ filename: path.join(dirs.home, 'kernel.db') }),
                Workspace.layer(dirs.home),
                ShellJobs.layer,
                Layer.succeed(ModelsConfig, {}),
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } })),
              )
              yield* Effect.gen(function* () {
                const kernel = yield* makeKernelWithBus([
                  runsPlugin(),
                  threadsPlugin,
                  toolsCorePlugin(),
                  modelsPlugin({ usage: false }),
                  scriptedModels({ turns: [{ toolCalls: [{ name: 'fs_read', params: { path: 'marker' } }] }, { text: ['done'] }] }),
                  agentLoopPlugin({ defaultModel: 'scripted/default' }),
                  claudeCodeRuntime({ binary: process.execPath, args: [cli] }),
                  triggersPlugin(),
                  delegationPlugin(),
                ])
                const parent = yield* kernel.invoke(threadsCreate, { title: 'source', ...(hasProject ? { project: dirs.project } : {}) })
                const start = Effect.gen(function* () {
                  if (creator === 'trigger') {
                    const armed = yield* kernel.invoke(wakeMe, {
                      threadId: parent.id,
                      agent,
                      ...(agent === 'default' ? { model: 'scripted/default' } : {}),
                      on: 'timer',
                      target: '30m',
                      context: 'fresh',
                      message: 'read marker',
                    })
                    const fire = yield* kernel.invoke(triggersRunNow, { id: armed.trigger.id })
                    assert.strictEqual(fire.outcome, 'fired', fire.reason ?? '')
                    return Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result).runId
                  }
                  if (creator === 'delegate') {
                    const delegated = yield* kernel.invoke(agentDelegate, { threadId: parent.id, tasks: [{ agent, task: 'read marker' }] })
                    return delegated.children[0]!.runId
                  }
                  const child = yield* kernel.invoke(threadsCreate, { title: 'direct', parent: parent.id })

                  return (yield* kernel.invoke(agentRun, { threadId: child.id, agent, message: { parts: [{ _tag: 'Text', text: 'read marker' }] } })).runId
                })
                const runId = yield* start
                yield* kernel.stream(runsWatch, { runId }).pipe(
                  Stream.filter(({ event }) => event._tag === 'Lifecycle' && ['completed', 'failed', 'cancelled'].includes(event.state)),
                  Stream.runHead,
                  Effect.timeout('10 seconds'),
                )
                const run = yield* kernel.invoke(runsGet, { runId })
                const thread = run.threadId ?? ''
                const record = yield* kernel.invoke(threadsGet, { thread })
                const messages = yield* kernel.invoke(messagesList, { thread })
                const evidence = JSON.stringify([run.reason, messages])
                assert.strictEqual(record.project, parent.project)
                assert.strictEqual(run.state, hasProject ? 'completed' : 'failed', evidence.slice(0, 900))
                if (hasProject) assert.include(evidence, agent === 'default' ? 'only-parent' : `cwd:${dirs.project}`)
                else assert.include(run.reason ?? '', 'notre threads set-project')
              }).pipe(Effect.scoped, Effect.provide(services))
            }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
          20_000,
        )
      }
    }
  }
})
