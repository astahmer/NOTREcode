import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { instructionsPlugin } from '@notrecode/instructions'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import type { ConfigStore, LiveConfig } from '@notrecode/runtime-contracts/services'
import { runsWatch, RunStates } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, type Scope, Stream } from 'effect'

const NoConfig = Schema.Struct({})

const alice = human('alice', { correlationId: 'test' })

export interface SessionInput {
  readonly home: string
  /** Every model call goes through this script. */
  readonly script: (request: ModelRequest) => ScriptedTurn
  /** No model for new threads: a turn nothing picked a model for is refused. */
  readonly unrouted?: boolean
  /** An installation shared with other people: their invitations and rights are loaded, and `alice` owns it. */
  readonly shared?: boolean
  /** `side-chat.onlyReads`: every new side chat only reads. */
  readonly onlyReads?: boolean
}

/**
 * One process lifetime on `home`: the local runtime with a scripted model and one native agent; the
 * side-chat plugin under test is its own built-in. The installation's settings are in scope too, so a
 * case can read and write what a thread is set to.
 */
export const session = <A, E>(input: SessionInput, use: Effect.Effect<A, E, Kernel | Scope.Scope | ConfigStore | LiveConfig>) => {
  const configured = Effect.gen(function* () {
    if (input.shared !== true && input.onlyReads !== true) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(input.home, { recursive: true })
    const config = {
      ...(input.shared === true ? { sharing: true } : {}),
      plugins: {
        builtin: {
          ...(input.shared === true ? { members: { config: { owners: [alice.participant.id] } } } : {}),
          ...(input.onlyReads === true ? { 'side-chat': { config: { onlyReads: true } } } : {}),
        },
      },
    }
    yield* fs.writeFileString(path.join(input.home, 'config.json'), `${JSON.stringify(config)}\n`)
  }).pipe(Effect.provide(NodeServices.layer))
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
          ...(input.unrouted === true ? {} : { defaultModel: 'scripted/default' }),
          agents: [{ id: 'default', systemPrompt: 'You are agent default.', tools: [] }],
        }),
      ],
    }),
    // A boot without a project leaves this one off. It reads the test's folder only, never this machine's own rules.
    builtin({
      id: 'instructions',
      description: 'Rules of the project.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [instructionsPlugin({ nativeRules: false, globalRules: false })],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution, ...extra],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: input.home } })))
  return Effect.andThen(
    configured,
    use.pipe(Effect.provideService(CurrentInvocation, alice), Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment)))),
  )
}

/** The invocation a person's own call carries, so writing goes through as `alice`. */
const asAlice = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(withInvocation(alice))

/** A fresh installation home, and a project folder, under a scoped temp directory. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-side-chat-' }))
  const folder = path.join(root, 'project')
  yield* fs.makeDirectory(folder)

  return { home: path.join(root, 'home'), folder }
}).pipe(Effect.provide(NodeServices.layer))

/** A message posted to a thread as the person, then one turn to completion. */
export const say = (kernel: KernelShape, thread: string, text: string) => asAlice(kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

export const prompt = (kernel: KernelShape, thread: string, text: string) =>
  Effect.gen(function* () {
    yield* say(kernel, thread, text)
    return yield* kernel.invoke(agentRun, { threadId: thread, wait: true })
  })

export const messagesOf = (kernel: KernelShape, thread: string): Effect.Effect<ReadonlyArray<Message>, unknown> =>
  Effect.map(kernel.invoke(messagesList, { thread, limit: 500 }), page => page.messages)

/** The visible text of a message: every `Text` part, joined. */
export const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

export const transcript = (messages: ReadonlyArray<Message>) => messages.map(textOf).join('\n---\n')

/** Waits on the run's own journal until it settles (no polling, no sleep). */
export const settled = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.runHead,
  )

/** A thread of the person's, working in `folder`: that is where its files and instruction files are looked for. */
export const createThread = (kernel: KernelShape, title: string, folder: string) => asAlice(kernel.invoke(threadsCreate, { title, project: folder }))
