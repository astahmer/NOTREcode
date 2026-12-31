import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentContext, agentLoopPlugin, type AgentLoopSettings, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin } from '@notrecode/triggers'
import { human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Ref, Schema, Schedule, type Scope } from 'effect'
import { agentDelegate } from '../src/contracts.ts'
import { delegationPlugin, type DelegationOptions } from '../src/plugin.ts'
import { comparePrefixes, describePrefixDiff } from './shared-prefix.ts'

/** Handed to the runtime below, with settings of their own. */
const ownPlugins = new Set(['delegation', 'triggers'])

const NoConfig = Schema.Struct({})

const textOf = (request: ModelRequest) => request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')

/**
 * `worker` calls a fixture tool then answers; the coordinator delegates its tasks and ends its turn. Children run
 * concurrently, so every reply names only what its own request carried.
 */
const router = (request: ModelRequest): ScriptedTurn => {
  if (request.system?.includes('WORKER') === true) {
    if (request.messages.at(-1)?.role === 'tool') return { text: ['counted'] }
    return { toolCalls: [{ name: 'fixture.echo', params: {} }] }
  }
  if (textOf(request).includes('Subagent results')) return { text: ['Summary: done'] }
  // Only a coordinator whose user turn asks for delegation delegates; any other request gets a plain answer.
  if (!textOf(request).includes('Count the apples.')) return { text: ['nothing to delegate'] }
  return {
    toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: apples', title: 'apples' }] } }],
  }
}

const turns: ReadonlyArray<(request: ModelRequest) => ScriptedTurn> = Array.from({ length: 40 }, () => router)

const echo = defineOperation({
  id: 'fixture.echo',
  kind: 'query',
  description: 'Echoes the task of the thread it runs in.',
  input: Schema.Struct({}),
  output: Schema.Struct({ text: Schema.String }),
})

const echoFixture = definePlugin({
  id: 'fixture-echo',
  version: '1.0.0',
  operations: [echo],
  setup: Effect.succeed([
    contribute(echo).impl({
      name: 'fixture',
      strength: 'default',
      run: () =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation

          return { text: `thread ${invocation.scope.thread ?? 'none'}` }
        }),
    }),
  ]),
})

interface SessionOptions {
  readonly home: string
  readonly agentLoop?: AgentLoopSettings
  readonly delegation?: DelegationOptions
  readonly plugins?: ReadonlyArray<Plugin<never>>
}

const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          ...options.agentLoop,
          agents: options.agentLoop?.agents ?? [
            {
              id: 'coordinator',
              model: 'scripted/default',
              systemPrompt: 'COORDINATOR: delegate, then summarize.',
              tools: ['agent.delegate', 'agent.children'],
            },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: ['fixture.echo'] },
          ],
        }),
      ],
    }),
  ]
  // Only what these cases call: the first boot imported every built-in, which was most of the first case's time.
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(options.delegation), ...(options.plugins ?? [])],
  })
  const base = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(base))))
}

const alice = human('alice', { correlationId: 'test' })

const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-spawn-cache-' })
})

const startedThread = (title: string, text = 'Count the apples.') =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  }).pipe(Effect.provideService(CurrentInvocation, alice))

interface DelegateTask {
  readonly task: string
  readonly agent?: string
  readonly title?: string
}

/** One `agent.delegate` call made as the human, the way a coordinator turn would after its model asked for it. */
const delegate = (threadId: string, tasks: readonly [DelegateTask, ...ReadonlyArray<DelegateTask>]) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(agentDelegate, { threadId, tasks })).pipe(Effect.provideService(CurrentInvocation, alice))

/** Records each `models.invoke` request, in the order the provider receives it. */
const requestsPlugin = (requests: Ref.Ref<ReadonlyArray<ModelRequest>>) =>
  definePlugin({
    id: 'fixture-requests',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(modelsInvoke).observe({
        name: 'record',
        tap: event => (event._tag === 'Started' ? Ref.update(requests, kept => [...kept, event.input]) : Effect.void),
      }),
    ]),
  })

/**
 * Resolves once a request the predicate accepts has been observed by `requestsPlugin`: the signal a test waits on
 * instead of sleeping.
 */
const awaitRequest = (requests: Ref.Ref<ReadonlyArray<ModelRequest>>, accept: (request: ModelRequest) => boolean) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<ModelRequest>()
    const found = (yield* Ref.get(requests)).find(accept)
    if (found !== undefined) return found
    yield* Effect.forkScoped(
      Ref.get(requests).pipe(
        Effect.flatMap(all => {
          const match = all.find(accept)
          // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- polling a Ref the provider fills; the test has no other signal
          return match === undefined ? Effect.sleep('10 millis') : Effect.as(Deferred.succeed(gate, match), null)
        }),
        Effect.repeat(Schedule.recurs(10_000)),
      ),
    )
    return yield* Deferred.await(gate)
  })

/** A child's request: its lineage names its parent, and that turn is in the conversation, never in the system prompt. */
const isChildRequest = (request: ModelRequest) =>
  (request.system ?? '').includes('started from another thread') ||
  request.messages.some(message => message.role === 'user' && message.content.includes('started from another thread'))

describe('a child agent request shares the coordinator prefix', () => {
  it.live(
    'a child running the same agent and tools sends the coordinator system prompt and tools byte-identical',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        yield* session(
          { home, agentLoop: { defaultAgent: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* startedThread('parent')
            const delegated = yield* delegate(thread, [{ task: 'Task: apples', agent: 'worker', title: 'apples' }])
            const child = delegated.children[0]?.threadId ?? ''
            const parentContext = yield* kernel.invoke(agentContext, { threadId: thread, agent: 'worker' })
            const childContext = yield* kernel.invoke(agentContext, { threadId: child, agent: 'worker' })
            assert.strictEqual(parentContext.system, 'WORKER: do the task and answer briefly.', 'a root thread carries no lineage block')
            assert.strictEqual(childContext.system, parentContext.system, 'the system prompt is every byte the same: a child adds nothing to it')
            assert.strictEqual(JSON.stringify(childContext.tools), JSON.stringify(parentContext.tools), 'the tools are the same bytes')
            assert.strictEqual(childContext.prefix.hash, parentContext.prefix.hash, 'a child shares the cacheable prefix, so a cache read serves it')
            assert.strictEqual(parentContext.prefix.ancestors, 0, 'the coordinator is a root')
            assert.strictEqual(childContext.prefix.ancestors, 1, 'the child names one ancestor')
            const lineage = childContext.messages.filter(message => message.role === 'user' && message.content.includes('<thread-lineage>'))
            assert.lengthOf(lineage, 1, 'the lineage rides as one conversation turn after the prefix')
            assert.include(lineage[0]?.role === 'user' ? lineage[0].content : '', 'You are working in a thread started from another thread.')
            assert.include(lineage[0]?.role === 'user' ? lineage[0].content : '', thread, 'it names the coordinator thread')
            assert.notInclude(childContext.system, 'Task: apples', 'the task is not part of the prefix')
            assert.notInclude(lineage[0]?.role === 'user' ? lineage[0].content : '', 'Task: apples', 'nor is it in the lineage block')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.live(
    'a child of a child names both ancestors, and its system prompt and tools still match a sibling of the same agent',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        yield* session(
          { home, agentLoop: { defaultAgent: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const root = yield* startedThread('root')
            const first = yield* delegate(root, [{ task: 'Task: apples', agent: 'worker', title: 'apples' }])
            const child = first.children[0]?.threadId ?? ''
            const second = yield* delegate(child, [{ task: 'Task: pears', agent: 'worker', title: 'pears' }])
            const grandchild = second.children[0]?.threadId ?? ''
            const sibling = yield* delegate(child, [{ task: 'Task: plums', agent: 'worker', title: 'plums' }])
            const other = sibling.children[0]?.threadId ?? ''
            const contexts = yield* Effect.forEach([child, grandchild, other], threadId => kernel.invoke(agentContext, { threadId, agent: 'worker' }))
            const [childContext, grandchildContext, otherContext] = contexts
            assert.strictEqual(grandchildContext?.prefix.ancestors, 2)
            assert.strictEqual(grandchildContext?.system, otherContext?.system, 'siblings with the same agent share the prefix bytes')
            assert.strictEqual(JSON.stringify(grandchildContext?.tools), JSON.stringify(otherContext?.tools))
            assert.strictEqual(grandchildContext?.prefix.hash, otherContext?.prefix.hash)
            assert.strictEqual(childContext?.prefix.ancestors, 1)
            assert.strictEqual(childContext?.prefix.hash, grandchildContext?.prefix.hash, 'a deeper child shares the same cacheable prefix')
            const lineageOf = (context: (typeof contexts)[number] | undefined) =>
              (context?.messages ?? []).flatMap(message => (message.role === 'user' && message.content.includes('<thread-lineage>') ? [message.content] : []))
            assert.include(lineageOf(grandchildContext)[0] ?? '', root, 'the lineage turn names the root')
            assert.notStrictEqual(lineageOf(childContext)[0], lineageOf(grandchildContext)[0], 'each child names its own ancestors, in its own turn')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a different agent keeps its own prefix: matching never widens a child or its parent',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        yield* session(
          { home, agentLoop: { defaultAgent: 'worker' } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* startedThread('parent')
            const delegated = yield* delegate(thread, [{ task: 'Task: apples', agent: 'worker', title: 'apples' }])
            const child = delegated.children[0]?.threadId ?? ''
            const coordinator = yield* kernel.invoke(agentContext, { threadId: thread, agent: 'coordinator' })
            const worker = yield* kernel.invoke(agentContext, { threadId: child, agent: 'worker' })
            assert.notStrictEqual(worker.prefix.hash, coordinator.prefix.hash, 'different instructions mean a different prefix')
            assert.notStrictEqual(JSON.stringify(worker.tools), JSON.stringify(coordinator.tools), 'the worker keeps its own tool set')
            assert.notInclude(JSON.stringify(worker.tools), 'agent_delegate', 'the child has no delegation tool of its own')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.live(
    'the real serialized requests of a child repeat the coordinator prefix: tools, then its whole system prompt',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        yield* session(
          { home, agentLoop: { defaultAgent: 'worker' }, plugins: [requestsPlugin(requests), echoFixture] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* startedThread('parent')
            // The coordinator takes its own turn first: the bytes it really sent are the ones a child should reuse.
            yield* kernel.invoke(agentRun, { threadId: parent, agent: 'worker', wait: true })
            yield* delegate(parent, [{ task: 'Task: apples', agent: 'worker', title: 'apples' }])
            const childRequest = yield* awaitRequest(requests, isChildRequest)
            const parentRequest = (yield* Ref.get(requests)).find(request => request.system === 'WORKER: do the task and answer briefly.')
            assert.isDefined(parentRequest, 'the coordinator request came first')
            const diff = comparePrefixes(parentRequest, childRequest)
            assert.isTrue(diff.toolsEqual, `the tool definitions are the same bytes: ${describePrefixDiff(diff)}`)
            assert.isTrue(diff.systemEqual, `the system prompt is the same bytes: ${describePrefixDiff(diff)}`)
            assert.strictEqual(diff.childTail, '', 'a child appends nothing to the coordinator system prompt')
            const parentTools = new Set((parentRequest?.tools ?? []).map(tool => tool.name))
            assert.isTrue(
              (childRequest.tools ?? []).every(tool => parentTools.has(tool.name)),
              'matching never widened the child: every tool it offers is one the coordinator offers too',
            )
            assert.include(JSON.stringify(childRequest.messages), '<thread-lineage>', 'the child identity rides past the cached prefix')
            assert.notInclude(JSON.stringify(parentRequest?.messages), '<thread-lineage>', 'the coordinator does not carry a child lineage')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    25_000,
  )

  it.live(
    'a child on a different agent is reported as a real difference, never hidden by prefix matching',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        yield* session(
          { home, agentLoop: { defaultAgent: 'worker' }, plugins: [requestsPlugin(requests), echoFixture] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* startedThread('parent')
            // The coordinator takes its own turn first, then delegates to its own agent: different instructions, broader tools.
            yield* kernel.invoke(agentRun, { threadId: parent, agent: 'worker', wait: true })
            yield* delegate(parent, [{ task: 'Task: apples', agent: 'coordinator', title: 'apples' }])
            const childRequest = yield* awaitRequest(requests, isChildRequest)
            const parentRequest = (yield* Ref.get(requests)).find(request => request.system === 'WORKER: do the task and answer briefly.')
            assert.isDefined(parentRequest, 'the coordinator request came first')
            const diff = comparePrefixes(parentRequest, childRequest)
            assert.isFalse(diff.toolsEqual, 'a different agent has a different tool set, and the comparison says so')
            assert.isFalse(diff.systemEqual, 'a different agent prompt is a different prefix, never a shorter match')
            assert.isAtMost(diff.systemShared, 60, 'only a prefix of the two headers is shared by accident, never the agent prompt')
            assert.include(JSON.stringify(childRequest.tools), 'agent_delegate')
            assert.notInclude(JSON.stringify(parentRequest?.tools), 'agent_delegate')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    25_000,
  )

  it.live(
    'the exact requests of a child share every byte of its agent prompt and tools before the lineage block',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        yield* session(
          { home, agentLoop: { defaultAgent: 'worker' }, plugins: [requestsPlugin(requests), echoFixture] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* startedThread('parent')
            yield* delegate(parent, [{ task: 'Task: apples', agent: 'worker', title: 'apples' }])
            // The child started in the background: its first model call is the signal to compare.
            const childRequest = yield* awaitRequest(requests, isChildRequest)
            // What a root thread of the same agent and tools sends: `agent.context` is the same assembly a turn uses.
            const rootContext = yield* kernel.invoke(agentContext, { threadId: parent, agent: 'worker' })
            assert.strictEqual(JSON.stringify(childRequest.tools), JSON.stringify(rootContext.tools), 'the tool schemas are the same bytes')
            assert.strictEqual(childRequest.system, rootContext.system, 'the child prompt is the root prompt, byte for byte')
            assert.notInclude(childRequest.system ?? '', 'Task: apples', 'the task is never part of the prompt prefix')
            assert.include(JSON.stringify(childRequest.messages), 'Task: apples', 'the child-specific task travels in the messages')
            assert.include(JSON.stringify(childRequest.messages), '<thread-lineage>', 'and its lineage travels past the prefix, in the messages')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    25_000,
  )
})
