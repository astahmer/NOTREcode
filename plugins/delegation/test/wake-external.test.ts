import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { runKind, runsList, runsStart } from '@notrecode/runs'
import { type Message, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { type Fire, triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Queue, Ref, Schema, type Scope, Stream } from 'effect'
import { agentDelegate } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * A delegated child of a coordinator an external CLI runtime serves (Claude Code, Codex…): delegation wakes the
 * coordinator with `agent.run`, and on 2026-12-21 that wake failed three times with `OperationFailed` while the
 * coordinator was idle. Its turns run as `agent.external.<runtime>`, never `agent.turn`; reading only `agent.turn` found
 * no coordinator turn, so the wake named no agent and the native loop refused the model-less default agent.
 */

const NoConfig = Schema.Struct({})
const turnKind = 'agent.external.fixture'

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/** A CLI runtime as agent-runtimes registers one: its own turn kind, and the agent.run impl matched on its id. */
const externalRuntime = (asked: Ref.Ref<ReadonlyArray<string>>, count: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture-external-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: turnKind,
        description: 'A fixture external CLI turn.',
        input: Schema.Struct({ agent: Schema.String, model: Schema.optionalKey(Schema.String) }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () => Effect.succeed({}),
      }),
      contribute(agentRun).impl({
        name: 'fixture',
        strength: 'normal',
        match: { keys: ['fixture'] },
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Ref.update(asked, all => [...all, `${input.agent ?? 'none'} ${input.model ?? 'none'}`])
            const next = yield* Ref.getAndUpdate(count, value => value + 1)
            const run = yield* kernel
              .invoke(runsStart, {
                kind: turnKind,
                threadId: input.threadId,
                runId: input.runId ?? `fixture-run-${String(next + 1)}`,
                input: { agent: input.agent ?? 'fixture', ...(input.model === undefined ? {} : { model: input.model }) },
              })
              .pipe(Effect.orDie)

            return { runId: run.runId, started: true, state: run.state }
          }),
      }),
    ]),
  })

interface SessionOptions {
  readonly home: string
  readonly fixtures: ReadonlyArray<Plugin<RuntimeServices>>
}

const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: Array.from({ length: 10 }, () => () => ({ text: ['apples: 3'] })) })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [{ id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: answer briefly.', tools: [] }],
        }),
      ],
    }),
  ]
  // Only what these cases call: a boot of every built-in imports the whole distribution first.
  const booted = onlyBuiltins(['threads', 'runs', 'usage'])
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...booted.entries(distribution), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(), ...options.fixtures],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  const alice = human('alice', { correlationId: 'test' })
  return use.pipe(Effect.scoped, Effect.provideService(CurrentInvocation, alice), Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
}

describe('waking a coordinator an external runtime serves', () => {
  it.live(
    'runs the wake on the runtime that served its last turn, never the native loop with no agent',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-wake-' })
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const count = yield* Ref.make(0)
        yield* session(
          { home, fixtures: [externalRuntime(asked, count)] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'external coordinator' })
            // The coordinator's first turn ran on the CLI runtime: the thread has an agent.external.fixture run and no
            // agent.turn run at all, as a Claude Code coordinator does.
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'fixture', model: 'scripted/default', wait: true })
            assert.strictEqual(first.state, 'completed')

            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: thread.id,
              tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'apples' }],
            })
            assert.lengthOf(delegated.children, 1)

            const results = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => textOf(message).startsWith('Subagent result')),
              Stream.runHead,
            )
            assert.isTrue(Option.isSome(results), 'the report posts the child result in the coordinator thread')

            const fire = yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.outcome === 'fired' || each.outcome === 'failed' }))
            assert.strictEqual(fire.outcome, 'fired', fire.reason)
            assert.deepStrictEqual(yield* Ref.get(asked), ['fixture scripted/default', 'fixture scripted/default'])
            const turns = yield* kernel.invoke(runsList, { kind: turnKind, threadId: thread.id, limit: 10 })
            assert.lengthOf(turns, 2, 'the wake started a second turn of the CLI runtime')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
