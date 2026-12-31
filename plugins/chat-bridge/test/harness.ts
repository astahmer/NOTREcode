import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { ConfigProvider, Deferred, type Duration, Effect, FileSystem, Layer, Path, Queue, Schema, type Scope, Stream } from 'effect'
import {
  type ChatAdapter,
  type ChatButton,
  ChatAdapterFailed,
  type ChatChannelOption,
  type ChatPress,
  type ChatPressAnswer,
  type ChatCommand,
  type ChatCommandAnswer,
  type ChatHandlers,
  type ChatInbound,
  chatBridgePlugin,
  chatBridgeServe,
} from '../src/index.ts'

const NoConfig = Schema.Struct({})

interface Post {
  readonly place: string
  readonly text: string
  readonly buttons?: ReadonlyArray<ChatButton> | undefined
}

/**
 * A chat platform in memory: every thread opened and every line posted is recorded (and signalled, so a test waits on
 * the post rather than a clock); `say` hands the bridge a person's message and `command` a slash command, as the
 * platform's listener would, and `command` resolves with the bridge's answer.
 */
const recordingAdapter = (owners: ReadonlyArray<string>, failPosts = 0, platform = 'discord') =>
  Effect.gen(function* () {
    const opened: Array<{ readonly name: string; readonly channel: string | undefined; readonly guild: string | undefined; readonly fromMessage?: string }> = []
    let failedPosts = 0
    let remainingFailures = failPosts
    let listenedGuilds: ReadonlyArray<string> = []
    let watched: ChatHandlers['places'] = Effect.succeed([])
    const posts: Array<Post> = []
    const history: Array<ChatInbound> = []
    const historyReads: Array<string> = []
    /** Each `before` the bridge read earlier messages up to (M60). */
    const earlierReads: Array<string> = []
    /** What a routed relay tells the next listener failover moved away while it was off (M50). */
    let movedAway: ReadonlyArray<string> = []
    const posted = yield* Queue.unbounded<Post>()
    const inbound = yield* Queue.unbounded<ChatInbound>()
    const commands = yield* Queue.unbounded<{ readonly command: ChatCommand; readonly answer: Deferred.Deferred<ChatCommandAnswer> }>()
    const presses = yield* Queue.unbounded<{ readonly press: ChatPress; readonly answer: Deferred.Deferred<ChatPressAnswer> }>()

    /** The pictures the platform serves by key (M57), and every key the bridge fetched. */
    const pictures = new Map<string, Uint8Array>()
    const pictureFetches: Array<string> = []
    /** While set, every picture fetch waits for it: a slow image host. */
    let pictureHold: Deferred.Deferred<void> | undefined
    let listeners = 0
    let takeovers = 0
    /** The channels the bot can see; a test adds its own. */
    const visible: Array<ChatChannelOption> = [
      { channel: 'channel-1', name: 'notrebot', guild: 'guild-1', guildName: 'Notrecode' },
      { channel: 'channel-2', name: 'links', guild: 'guild-1', guildName: 'Notrecode' },
      { channel: 'channel-9', name: 'general', guild: 'guild-9', guildName: 'Friends' },
    ]
    // Discord's places keep their historical names; another platform's are prefixed, so a test tells them apart (M57).
    const placeOf = (count: number) => (platform === 'discord' ? `place-${count}` : `${platform}-place-${count}`)
    const adapter: ChatAdapter = {
      platform,
      openThread: input =>
        Effect.sync(() => {
          opened.push(
            input.fromMessage === undefined
              ? { name: input.name, channel: input.channel, guild: input.guild }
              : { name: input.name, channel: input.channel, guild: input.guild, fromMessage: input.fromMessage },
          )
          return {
            place: placeOf(opened.length),
            channel: input.channel ?? 'channel-1',
            guild: input.guild ?? 'guild-1',
            url: `https://chat.test/${placeOf(opened.length)}`,
          }
        }),
      post: input =>
        Effect.gen(function* () {
          if (remainingFailures > 0) {
            remainingFailures--
            failedPosts++
            return yield* new ChatAdapterFailed({ message: 'the chat platform rate limited this post', hint: 'The bridge retries it.' })
          }
          const post = input.buttons === undefined ? { place: input.place, text: input.text } : { place: input.place, text: input.text, buttons: input.buttons }
          posts.push(post)
          yield* Queue.offer(posted, post)

          return { id: `post-${posts.length}` }
        }),
      history: (input: { readonly place: string; readonly after: string }) =>
        Stream.suspend(() => {
          historyReads.push(input.after)
          const messages = history.filter(message => message.place === input.place)
          const start = messages.findIndex(message => message.id === input.after) + 1
          return Stream.fromIterable(messages.slice(start))
        }),
      // Earlier messages of a thread (M60): the ones recorded before `before`, oldest first, the bot's own included.
      earlier: input =>
        Effect.sync(() => {
          earlierReads.push(input.before)
          const messages = history.filter(message => message.place === input.place)
          const end = messages.findIndex(message => message.id === input.before)
          const before = end === -1 ? messages : messages.slice(0, end)
          return before
            .slice(-input.limit)
            .map(message => ({ id: message.id, authorName: message.authorName, text: message.text, bot: message.authorId === 'bot' }))
        }),
      listen: handlers =>
        Effect.gen(function* () {
          listeners++
          listenedGuilds = handlers.guilds
          watched = handlers.places
          if (movedAway.length > 0 && handlers.movedAway !== undefined) yield* handlers.movedAway(movedAway)
          yield* handlers.ready()
          yield* Queue.take(inbound).pipe(Effect.flatMap(handlers.message), Effect.forever, Effect.forkScoped)
          yield* Queue.take(commands).pipe(
            Effect.flatMap(entry => Effect.flatMap(handlers.command(entry.command), answer => Deferred.succeed(entry.answer, answer))),
            Effect.forever,
            Effect.forkScoped,
          )
          yield* Queue.take(presses).pipe(
            Effect.flatMap(entry => Effect.flatMap(handlers.press(entry.press), answer => Deferred.succeed(entry.answer, answer))),
            Effect.forever,
            Effect.forkScoped,
          )
        }),
      avatar: input =>
        Effect.gen(function* () {
          pictureFetches.push(input.key)
          if (pictureHold !== undefined) yield* Deferred.await(pictureHold)

          return pictures.get(input.key)
        }),
      channels: Effect.sync(() => visible),
      admitGuild: guild =>
        Effect.sync(() => {
          listenedGuilds = listenedGuilds.includes(guild) ? listenedGuilds : [...listenedGuilds, guild]
        }),
      mention: user => `@${user}`,
      owners: Effect.succeed(owners),
      relay: Effect.succeed(null),
      takeover: Effect.sync(() => {
        takeovers++
        return { previous: 'other-host (/scratch/other)' }
      }),
      connection: Effect.succeed({ platform, state: 'ready', bot: 'notrebot', guild: 'guild-1', channel: 'channel-1', problem: null, hint: null }),
    }
    return {
      adapter,
      opened,
      posts,
      listeners: () => listeners,
      takeovers: () => takeovers,
      listenedGuilds: () => listenedGuilds,
      /** The watch list the bridge hands a listener that polls history (the relay), read now. */
      places: Effect.suspend(() => watched),
      nextPost: Queue.take(posted).pipe(Effect.timeout('6 seconds')),
      /** The next `count` posts fail, as a rate-limited platform answers. */
      failNextPosts: (count: number) =>
        Effect.sync(() => {
          remainingFailures = count
        }),
      failedPosts: () => failedPosts,
      historyReads,
      earlierReads,
      pictures,
      pictureFetches,
      /** Picture fetches wait until `releasePictures`, as a slow image host makes them. */
      holdPictures: Effect.map(Deferred.make<void>(), hold => {
        pictureHold = hold
      }),
      releasePictures: Effect.suspend(() => (pictureHold === undefined ? Effect.void : Deferred.succeed(pictureHold, undefined))),
      /** The next listener is told these places moved to another server while it was away, as a routed relay says. */
      movedWhileAway: (places: ReadonlyArray<string>) =>
        Effect.sync(() => {
          movedAway = places
        }),
      offline: (message: ChatInbound) => Effect.sync(() => history.push(message)),
      say: (message: ChatInbound) =>
        Effect.andThen(
          Effect.sync(() => history.push(message)),
          Queue.offer(inbound, message),
        ),
      command: (command: ChatCommand) =>
        Effect.gen(function* () {
          const answer = yield* Deferred.make<ChatCommandAnswer>()
          yield* Queue.offer(commands, { command, answer })
          return yield* Deferred.await(answer).pipe(Effect.timeout('6 seconds'))
        }),
      press: (press: ChatPress) =>
        Effect.gen(function* () {
          const answer = yield* Deferred.make<ChatPressAnswer>()
          yield* Queue.offer(presses, { press, answer })
          return yield* Deferred.await(answer).pipe(Effect.timeout('6 seconds'))
        }),
    }
  })

export type Recording = Effect.Success<ReturnType<typeof recordingAdapter>>

export interface SessionOptions {
  /** Who may prompt; the recording platform's owner is `discord-owner`. */
  readonly prompters?: 'owner' | 'all' | ReadonlyArray<string>
  readonly promptChannels?: 'all' | ReadonlyArray<string>
  /** Who the platform says owns the bot; `[]` is a platform that could not tell. */
  readonly owners?: ReadonlyArray<string>
  /** Every model call; defaults to answering "parser fixed". */
  readonly script?: (request: ModelRequest) => ScriptedTurn
  /** Agent profiles besides `default`. */
  readonly agents?: ReadonlyArray<{ readonly id: string; readonly systemPrompt: string; readonly model?: string; readonly tools?: ReadonlyArray<string> }>
  /** Null exercises the shipped bridge profile instead of the default scripted profile. */
  readonly profile?: string | null
  /** More plugins loaded beside the bridge: the operations an agent's tools call. */
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /** How many posts fail with ChatAdapterFailed before the platform accepts one. */
  readonly failPosts?: number
  /** How long the bridge waits before retrying a failed post (default its own 1 second). */
  readonly retryDelay?: Duration.Input
  /** How long a guest's refused picture waits before it is fetched again (default the bridge's own). */
  readonly pictureRetry?: Duration.Input
  /** A home that shares (`sharing: true`), so the people plugins (members, comments) load as a release boots them. */
  readonly sharing?: boolean
  /** A real platform adapter (Slack's against its fake, M57) in place of the recording one; `chat` is then unused. */
  readonly adapter?: ChatAdapter
  /** The platform the recording adapter says it is (default `discord`), for an installation that switched (M57). */
  readonly platform?: string
  /** Platforms bridged beside the first one on the same installation (M59): Slack's adapter beside the recording Discord. */
  readonly alongside?: ReadonlyArray<ChatAdapter>
  /** A home another session already used, so a second process sees the first one's database; scratch by default. */
  readonly home?: string
}

/** One process on a scratch home: the local runtime, scripted models `scripted/default` and `scripted/fast`, the bridge. */
export const session = <A, E>(
  options: SessionOptions,
  use: (input: { readonly kernel: KernelShape; readonly chat: Recording }) => Effect.Effect<A, E, Kernel | Scope.Scope | FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = options.home ?? path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-chat-bridge-' }), 'home')
    if (options.sharing === true) {
      yield* fs.makeDirectory(home, { recursive: true })
      // `owner`, the default caller, owns the installation as the person who set the bridge up does: with no
      // organization only an installation owner may let Discord guests in (D126).
      // `full-access`, because in the default mode the bridge's own share waits for an approval nobody gives here (g4estap7).
      const config = { sharing: true, approvals: { mode: 'full-access' }, plugins: { builtin: { members: { config: { owners: ['owner'] } } } } }
      yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(config)}\n`)
    }
    const chat = yield* recordingAdapter(options.owners ?? ['discord-owner'], options.failPosts ?? 0, options.platform ?? 'discord')
    const script = options.script ?? (() => ({ text: ['parser fixed'] }))
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => [
        ...distribution.filter(entry => entry.id !== 'chat-bridge'),
        builtin({
          id: 'models',
          description: 'Scripted models.',
          enabledByDefault: true,
          config: NoConfig,
          plugins: () => [modelsPlugin(), scriptedModels({ turns: [script], repeat: true, models: ['default', 'fast'] })],
        }),
        builtin({
          id: 'agent-loop',
          description: 'Native agent loop.',
          enabledByDefault: true,
          config: NoConfig,
          plugins: () => [
            agentLoopPlugin({
              defaultModel: 'scripted/default',
              agents: [
                { id: 'default', model: 'scripted/default', systemPrompt: 'You are agent default.', tools: [] },
                ...(options.agents ?? []).map(agent => ({ model: 'scripted/default', ...agent, tools: agent.tools ?? [] })),
              ],
            }),
          ],
        }),
      ],
      plugins: [
        ...(options.plugins ?? []),
        chatBridgePlugin({
          adapter: options.adapter ?? chat.adapter,
          ...(options.alongside === undefined ? {} : { alongside: options.alongside }),
          prompters: options.prompters ?? 'owner',
          promptChannels: options.promptChannels ?? 'all',
          profile: options.profile === null ? undefined : (options.profile ?? 'default'),
          ...(options.retryDelay === undefined ? {} : { retryDelay: options.retryDelay }),
          ...(options.pictureRetry === undefined ? {} : { pictureRetry: options.pictureRetry }),
        }),
      ],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* Effect.gen(function* () {
      return yield* use({ kernel: yield* Kernel, chat })
    }).pipe(Effect.provideService(CurrentInvocation, human('owner', { correlationId: 'test' })), Effect.provide(runtime.pipe(Layer.provide(environment))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** What `notre serve` does: open the listener, and resolve once it reported its first connection state. */
export const serving = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    yield* kernel.stream(chatBridgeServe, {}).pipe(
      Stream.runForEach(() => Deferred.succeed(started, undefined)),
      Effect.forkScoped,
    )
    yield* Deferred.await(started).pipe(Effect.timeout('4 seconds'))
  })

export const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
export const messagesOf = (kernel: KernelShape, thread: string) => Effect.map(kernel.invoke(messagesList, { thread, limit: 100 }), page => page.messages)
