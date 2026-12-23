import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type AgentInfo, agentRun, agentsList } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent as agentCall, human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { runKind, runsList, runsStart } from '@notrecode/runs'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Ref, Schema } from 'effect'
import { agentDelegate } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

const turnKind = 'agent.external.fixture'
const model = 'fixture/large'

const saved = (id: string, harness: string | null, its: string | null): AgentInfo => ({
  id,
  description: 'A fixture agent.',
  harness,
  model: its,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: null,
  isDefault: false,
})

/** The CLI itself, an agent saved to run on it, and one that names no model. */
const agents = [saved('fixture', null, null), saved('work', 'fixture', model), saved('blank', 'fixture', null)]

type Asked = Pick<typeof agentRun.input.Type, 'agent' | 'model' | 'route' | 'profile'>

/** Answers `agent.run` for every fixture agent by recording what started it, and journals a CLI turn as agent-runtimes does. */
const fixtureCli = (asked: Ref.Ref<ReadonlyArray<Asked>>) =>
  definePlugin({
    id: 'fixture-cli',
    version: '1.0.0',
    operations: [agentRun, agentsList],
    setup: Effect.succeed([
      ...runKind({
        kind: turnKind,
        description: 'A fixture external CLI turn.',
        input: Schema.Struct({ agent: Schema.String, profile: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () => Effect.succeed({}),
      }),
      contribute(agentsList).impl({ name: 'fixture', run: () => Effect.succeed(agents) }),
      contribute(agentRun).impl({
        name: 'fixture',
        run: ({ threadId, runId, agent, model, route, profile }) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const started = {
              ...(agent === undefined ? {} : { agent }),
              ...(model === undefined ? {} : { model }),
              ...(route === undefined ? {} : { route }),
              ...(profile === undefined ? {} : { profile }),
            }
            yield* Ref.update(asked, all => [...all, started])
            const run = yield* kernel
              .invoke(runsStart, {
                kind: turnKind,
                threadId,
                ...(runId === undefined ? {} : { runId }),
                input: { agent: 'fixture', ...(profile === undefined ? {} : { profile }), ...(model === undefined ? {} : { model }) },
              })
              .pipe(Effect.orDie)

            return { runId: run.runId, started: true, state: run.state }
          }),
      }),
    ]),
  })

const withCli = <A, E>(use: (asked: Ref.Ref<ReadonlyArray<Asked>>) => Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-delegation-account-' })
    const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
    // Only what these cases call: a boot of every built-in imports the whole distribution first.
    const booted = onlyBuiltins(['threads', 'runs', 'triggers'])
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: booted.entries,
      plugins: [delegationPlugin(), fixtureCli(asked)],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* use(asked).pipe(
      Effect.provideService(CurrentInvocation, human('alice', { correlationId: 'test' })),
      Effect.provide(runtime.pipe(Layer.provide(environment))),
      booted.named,
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('the account a delegated subagent runs as', () => {
  it.live(
    'is the one the task names, else the one of the agent it runs: the caller’s own when the task names none',
    () =>
      withCli(asked =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parent = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
          // The coordinator is the saved agent `work`: its turn is journaled under the CLI, with the agent beside it.
          const turn = yield* kernel.invoke(agentRun, { threadId: parent.id, agent: 'fixture', profile: 'work', model, wait: true })
          const asCoordinator = Effect.provideService(
            CurrentInvocation,
            agentCall('agent:fixture', { scope: { thread: parent.id }, correlationId: turn.runId }),
          )
          const startOf = (task: Omit<(typeof agentDelegate.input.Type)['tasks'][number], 'task'>) =>
            Effect.gen(function* () {
              yield* Ref.set(asked, [])
              const { children } = yield* kernel
                .invoke(agentDelegate, { threadId: parent.id, tasks: [{ task: `count ${JSON.stringify(task)}`, ...task }] })
                .pipe(asCoordinator)
              const child = children[0]
              assert(child !== undefined)
              // A CLI never reads what its own agent wrote, so the task must come from someone else.
              const [task0] = (yield* kernel.invoke(messagesList, { thread: child.threadId, limit: 10 })).messages
              assert.strictEqual(task0?.author.id, `delegation:${parent.id}`)

              return (yield* Ref.get(asked))[0]
            })
          const routed = (account: string) => ({ route: { model, account, effort: null } })

          assert.deepStrictEqual(yield* startOf({}), { agent: 'work', model }, 'the caller’s agent, never the bare CLI with any account')
          assert.deepStrictEqual(yield* startOf({ agent: 'work' }), { agent: 'work', model })
          assert.deepStrictEqual(yield* startOf({ agent: 'work', model: 'fixture/small' }), { agent: 'work', model: 'fixture/small' })
          assert.deepStrictEqual(yield* startOf({ agent: 'work', account: 'spare' }), { agent: 'work', ...routed('spare') })
          assert.deepStrictEqual(yield* startOf({ model, account: 'spare' }), routed('spare'), 'the route’s model names the bare CLI')

          const before = yield* kernel.invoke(runsList, { kind: turnKind, limit: 50 })
          const refused = yield* Effect.flip(
            kernel
              .invoke(agentDelegate, { threadId: parent.id, tasks: [{ task: 'one' }, { task: 'two', agent: 'blank', account: 'spare' }] })
              .pipe(asCoordinator),
          )
          assert(refused._tag === 'DelegationRefused')
          assert.match(refused.message, /task 2 names account spare/)
          assert.lengthOf(yield* kernel.invoke(runsList, { kind: turnKind, limit: 50 }), before.length, 'refused before any child exists')
        }),
      ),
    30_000,
  )
})
