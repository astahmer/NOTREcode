import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { runsWatch, RunStates } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Path, Queue, Schema, type Scope, Stream } from 'effect'
import { threadNotifyPlugin, type ThreadNotifyOptions } from '../src/index.ts'

const NoConfig = Schema.Struct({})

const alice = human('alice', { correlationId: 'test' })

/** An agent caller acting inside `threadId`: what an agent tool call carries (its run's thread scope). */
export const agentOn = (threadId: string, agent = 'lead'): Invocation => ({
  participant: { id: `agent:${agent}`, kind: 'agent', onBehalfOf: alice.participant },
  scope: { thread: threadId },
  correlationId: 'test',
})

export interface SessionInput {
  readonly home: string
  /** Every model call goes through this script. */
  readonly script: (request: ModelRequest) => ScriptedTurn
  readonly notify?: ThreadNotifyOptions
  /** The default agent's prompt and tools; a delegation test needs `agent.delegate` in its tool list. */
  readonly agent?: { readonly systemPrompt?: string; readonly tools?: ReadonlyArray<string> }
  /** More plugins beside the one under test (a fixture runtime). */
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /** Leave the default agent without a model, so a thread nothing picked a model for has nothing to wake on. */
  readonly unrouted?: boolean
  /** Built-in ids left out of this runtime, as switching that plugin off does. */
  readonly off?: ReadonlyArray<string>
  /** Model retry bounds for this session, as `agent-loop.modelRetry` takes them. */
  readonly modelRetry?: { readonly firstPartTimeoutSeconds?: number; readonly stepTimeoutSeconds?: number }
}

/**
 * One process lifetime on `home`: the local runtime (its built-ins, minus this plugin's own entry) with a scripted
 * model, one native agent, and the thread-notify plugin under test.
 */
export const session = <A, E>(input: SessionInput, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: [input.script], repeat: true })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          ...(input.modelRetry === undefined ? {} : { modelRetry: input.modelRetry }),
          agents: [
            {
              id: 'default',
              ...(input.unrouted === true ? {} : { model: 'scripted/default' }),
              systemPrompt: input.agent?.systemPrompt ?? 'You are agent default.',
              tools: [...(input.agent?.tools ?? [])],
            },
          ],
        }),
      ],
    }),
  ]
  const off = new Set<string>(input.off ?? [])
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => {
      let changed = true
      while (changed) {
        changed = false
        for (const entry of distribution) {
          if (entry.id === 'thread-notify' || off.has(entry.id)) continue
          if ((entry.manifest?.requires?.plugins ?? []).some(need => off.has(typeof need === 'string' ? need : need.id))) {
            off.add(entry.id)
            changed = true
          }
        }
      }
      return [...distribution.filter(entry => entry.id !== 'thread-notify' && !off.has(entry.id)), ...extra]
    },
    plugins: [threadNotifyPlugin(input.notify), ...(input.plugins ?? [])],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: input.home } })))
  return use.pipe(Effect.provideService(CurrentInvocation, alice), Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/** A fresh installation home under a scoped temp directory. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-thread-notify-' })

  return { home: path.join(root, 'home') }
}).pipe(Effect.provide(NodeServices.layer))

/** One thread an agent creates, optionally opting out of the creator notice. */
export const agentThread = (kernel: KernelShape, input: { readonly creator: string; readonly title: string; readonly notifyCreator?: boolean }) =>
  kernel
    .invoke(threadsCreate, input.notifyCreator === undefined ? { title: input.title } : { title: input.title, notifyCreator: input.notifyCreator })
    .pipe(withInvocation(agentOn(input.creator)))

/** Prompt a thread as a person, then run one turn to completion; the caller waits for the run to settle. */
export const prompt = (kernel: KernelShape, thread: string, text: string) =>
  Effect.gen(function* () {
    yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })
    return yield* kernel.invoke(agentRun, { threadId: thread, wait: true })
  })

const messagesOf = (kernel: KernelShape, thread: string): Effect.Effect<ReadonlyArray<Message>, unknown> =>
  Effect.map(kernel.invoke(messagesList, { thread, limit: 500 }), page => page.messages)

/** The notice messages a thread received, in seq order. */
export const noticesOf = (kernel: KernelShape, thread: string) =>
  Effect.map(messagesOf(kernel, thread), messages => messages.filter(message => message.author.id === 'thread-notify'))

/**
 * The live feed of notices a thread receives: subscribe before the turn runs, then take one per expected turn end. The
 * effect resolves once `messages.watch` delivered its snapshot, so a turn that ends immediately cannot slip past the
 * subscription (a notice posted before it opens would only be read by a later read).
 */
export const noticeFeed = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Message>()
    const opened = yield* Deferred.make<void>()
    yield* kernel.stream(messagesWatch, { thread }).pipe(
      Stream.tap(event => (event._tag === 'Snapshot' ? Effect.asVoid(Deferred.succeed(opened, undefined)) : Effect.void)),
      Stream.map(event => (event._tag === 'Delta' && event.message.author.id === 'thread-notify' ? event.message : undefined)),
      Stream.filter((message): message is Message => message !== undefined),
      Stream.runForEach(message => Queue.offer(queue, message)),
      Effect.forkScoped,
    )
    yield* Deferred.await(opened).pipe(Effect.timeout('4 seconds'))

    return queue
  })

/** The visible text of a message: every `Text` part, joined. */
export const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/** Waits on the run's own journal until it settles (no polling, no sleep). */
export const settled = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.runHead,
  )

/** The next notice, bounded: a notice that never arrives fails the test instead of hanging it. */
export const nextNotice = (queue: Queue.Queue<Message>) => Queue.take(queue).pipe(Effect.timeout('6 seconds'))
