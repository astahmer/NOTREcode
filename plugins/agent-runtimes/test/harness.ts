import * as NodeServices from '@effect/platform-node/NodeServices'
import { beforeAll, it } from '@effect/vitest'
import { agentLoopPlugin, AgentLoopSettings, ThreadSettings } from '@notrecode/agent-loop'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runsGet, runsPlugin, type RunsOptions } from '@notrecode/runs'
import { builtin, local, type Runtime, type RuntimeServices } from '@notrecode/runtime'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { withoutToolingBuiltins } from '@notrecode/runtime/testing'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { messagesList, messagesSend, threadsCreate, type Message, type MessagePart } from '@notrecode/threads/contracts'
import { approvalsPlugin, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { Host } from '@notrecode/host'
import { KeeperClient } from '../src/keeper/client.ts'
import { decodeKeeperRecord } from '../src/keeper/wire.ts'
import { fakeProtocolCli } from '@notrecode/agent-runtime-contracts/testing'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { agentExternalModels } from '@notrecode/agent-runtime-contracts/cli'
import { sessionMarkerKind } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalProtocol, McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import type { CompactWindowTrial, ExternalAgentDefinition } from '@notrecode/agent-runtime-contracts/runtime-options'
import {
  CliLedger,
  antigravityRuntime,
  claudeCodeRuntime,
  codexRuntime,
  copilotRuntime,
  externalAgentPlugin,
  McpGateway,
  opencodeRuntime,
  piRuntime,
  PlainChatRoot,
  vibeRuntime,
  withProtocols,
} from '../src/index.ts'

const NoConfig = Schema.Struct({})

/** Provides a plugin's spawner from the test entry point, as the real CLI does at boot. */
export const withSpawner = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Like a per-thread workspace plugin: the thread's directory only when the call carries the thread in its scope. */
const fixtureWorkspace = (options: { readonly root: string; readonly withoutThread: string }) =>
  definePlugin({
    id: 'fixture-workspace',
    version: '1.0.0',
    operations: [workspaceRoot],
    setup: Effect.succeed([
      contribute(workspaceRoot).impl({
        name: 'fixture-root',
        strength: 'default',
        run: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation => ({ root: invocation.scope.thread === undefined ? options.withoutThread : options.root })),
      }),
    ]),
  })

const agentLoop = (settings: AgentLoopSettings) =>
  builtin({
    id: 'agent-loop',
    description: 'Native agent loop operations; no model is called in these tests.',
    enabledByDefault: true,
    config: AgentLoopSettings,
    threadSettings: ThreadSettings.fields,
    threadOnlySettings: ThreadSettings.threadOnlyFields,
    plugins: () => [agentLoopPlugin(settings)],
  })

/** The run engine with a test's own options (a redrive cap, a short lease), in place of the built-in entry. */
const runsWith = (options: RunsOptions) =>
  builtin({
    id: 'runs',
    description: 'The run engine with the options a test sets.',
    enabledByDefault: true,
    config: NoConfig,
    plugins: () => [runsPlugin(options)],
  })

/** A fresh installation home and workspace directory, with the fake CLIs beside them. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-agent-runtimes-' })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })

  return {
    home,
    workspace,
    fakeCli: yield* path.fromFileUrl(new URL('./fixtures/fake-cli.mjs', import.meta.url)),
    fakeCopilot: yield* path.fromFileUrl(new URL('./fixtures/fake-copilot.mjs', import.meta.url)),
    fakeOpencode: yield* path.fromFileUrl(new URL('./fixtures/fake-opencode.mjs', import.meta.url)),
    fakePi: yield* path.fromFileUrl(new URL('./fixtures/fake-pi.mjs', import.meta.url)),
    fakeAntigravity: yield* path.fromFileUrl(new URL('./fixtures/fake-antigravity.mjs', import.meta.url)),
    fakeVibe: yield* path.fromFileUrl(new URL('./fixtures/fake-vibe.mjs', import.meta.url)),
    // The executable `fakeProtocol` stands for: the CLI of a provider whose protocol this repository does not ship.
    protocolCli: yield* path.fromFileUrl(fakeProtocolCli),
  }
})

export type Scratch = Effect.Success<typeof scratch>

/** Every mode `session` understands: one per fake CLI, plus the two-provider and hanging variants the tests add. */
const runtimeModes = [
  'claude',
  'claude-fresh',
  'codex',
  'both',
  'hang',
  'hang-with-codex',
  'opencode',
  'opencode-hang',
  'opencode-no-serve',
  'copilot',
  'copilot-hang',
  'vibe',
  'vibe-hang',
  'vibe-finished-hang',
  'vibe-stop',
  'vibe-stop-silent',
  'vibe-api-key',
  'pi',
  'pi-hang',
  'antigravity',
  'antigravity-hang',
  'antigravity-leftover',
  'antigravity-leftover-stuck',
] as const

export type RuntimeMode = (typeof runtimeModes)[number]

export interface SessionOptions {
  readonly home: string
  readonly workspace: string
  readonly fakeCli: string
  readonly fakeCopilot: string
  readonly fakeOpencode: string
  readonly fakePi: string
  readonly fakeAntigravity: string
  readonly fakeVibe: string
  readonly protocolCli: string
  readonly mode: RuntimeMode | 'protocols'
  readonly vibeAuth?: 'cli' | 'oidc'
  /** Runtime options every CLI this boot loads takes: the limits a turn runs under. */
  readonly runtimeOptions?:
    | {
        readonly remoteTurnTimeoutMs?: number
        readonly remoteStallMs?: number
        readonly globalInstructions?: boolean
        readonly waitForSignIn?: boolean
        readonly quotaResume?: boolean
        readonly handoverRetry?: 'manual' | 'auto'
        readonly keeperAttachTimeoutMs?: number
        readonly keeperLostMs?: number
        readonly claudeSessions?: boolean
        readonly claudeIdleMs?: number
        readonly claudeUnansweredMs?: number
        readonly claudeWakeIdleMs?: number
        readonly claudeWakeCheckMs?: number
        readonly backgroundOutputNotice?: boolean
        readonly backgroundOutputLimitMb?: number
        readonly backgroundOutputLowDiskMb?: number
        readonly backgroundOutputLowDiskFileMb?: number
        readonly backgroundOutputCheckMs?: number
        readonly unreadRetryMs?: number
        readonly unreadMailMaxAgeMs?: number
        readonly unreadMailSkips?: ReadonlyArray<string>
        readonly maxWarmIdleSessions?: number
        readonly claudePruneTools?: boolean
        readonly claudeCompactWindowTrial?: CompactWindowTrial
        /** The niceness a CLI of this boot starts at: `null` is off, unset is the default (10). */
        readonly launchPriority?: number | null
        /** The model the runtime's profile names: an alias (`sonnet`) the CLI resolves into the id it reports. */
        readonly model?: string
        /** How long a Pi command that names no timeout may run: 0 is off, unset is the default (30 minutes). */
        readonly piCommandLimitMs?: number
        /** How long an Antigravity turn waits for a command its agent left running: 0 is off, unset is the default (30 minutes). */
        readonly antigravityWaitMs?: number
      }
    | undefined
  /** The `claude` the Claude Code runtime runs instead of the fake CLI: a shim for a recorded session (claude-live). */
  readonly claudeBinary?: string
  /** More arguments for the fake CLI the Claude Code runtime runs: what a case makes it play. */
  readonly claudeArgs?: ReadonlyArray<string>
  /** Runs local turns under a keeper recorded below `home`, as the built-in entry does; off leaves the CLI in this process. */
  readonly keepers?: boolean
  /** The MCP gateway each Claude Code turn is handed, as the built-in registry provides it from the home; none by default. */
  readonly mcpGateway?: McpGatewayServer
  /**
   * In `protocols` mode: the providers this boot loads, each with the definition a distribution ships (its agent id, the
   * protocol id it names, its binary and args) and the protocols its boot resolves, which the harness provides as the
   * `Protocols` layer instead of passing them to one runtime.
   */
  readonly providers?: ReadonlyArray<{
    readonly definition: ExternalAgentDefinition
    readonly protocols: ReadonlyArray<ExternalProtocol>
  }>
  /** The agent loop's own settings (its saved agents); none by default. */
  readonly agentLoop?: AgentLoopSettings
  /** Loads the config built-in (`config.set`), so a thread keeps the agent and the route its turns were started on. */
  readonly config?: boolean
  /** Extra plugins next to the runtimes (an account router, …). */
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /** The real file and shell tools on the workspace, in full access, and the settings of a thread: what holds a CLI to reading. */
  readonly tools?: boolean
  /** The root of the plain chats' own directories, as the built-in registry sets it from the home; unset by default. */
  readonly plainChatRoot?: string
  /**
   * Wraps the spawner every runtime plugin this boot loads sees, so a case can read the command a launch asks for
   * without spawning anything else. Unset keeps the real one.
   */
  readonly spawner?: (real: ChildProcessSpawner.ChildProcessSpawner['Service']) => ChildProcessSpawner.ChildProcessSpawner['Service']
  /** Wraps the file system the Claude Code runtime sees, so a case can hold a read halfway. Unset keeps the real one. */
  readonly files?: (real: FileSystem.FileSystem) => FileSystem.FileSystem
  /** The run engine's options (its redrive cap, its lease); the plugin's defaults when unset. */
  readonly runs?: RunsOptions
  /** What this boot says of itself: a server that takes runs, or a short command that leaves them to one. */
  readonly lifetime?: typeof HostLifetime.Service
}

/**
 * One process lifetime on `home`: the local runtime profile with the built-ins, the native agent-loop operations (for
 * `agents.list`/`agent.interrupt`), a workspace root and the external runtimes pointed at the fake CLI.
 */
export const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Runtime | NodeServices.NodeServices>) => {
  const fake = (extra: ReadonlyArray<string>) => ({
    binary: process.execPath,
    args: [options.fakeCli, ...extra],
  })
  const runtimes: Array<Plugin<RuntimeServices>> = []
  const hangs = options.mode === 'hang' || options.mode === 'hang-with-codex'
  // The test's own spawner over the real one, when it names one: the right side of a merge is the one a plugin sees. It
  // has to sit in the services each runtime is built with, because `withSpawner` provides those over everything else.
  const nodeServices =
    options.spawner === undefined
      ? NodeServices.layer
      : Layer.merge(
          NodeServices.layer,
          Layer.effect(ChildProcessSpawner.ChildProcessSpawner, Effect.map(ChildProcessSpawner.ChildProcessSpawner, options.spawner)).pipe(
            Layer.provide(NodeServices.layer),
          ),
        )
  const kept = options.keepers === true ? Layer.merge(nodeServices, Layer.succeed(CliLedger, { home: options.home })) : nodeServices
  const watched =
    options.files === undefined
      ? kept
      : Layer.merge(kept, Layer.effect(FileSystem.FileSystem, Effect.map(FileSystem.FileSystem, options.files)).pipe(Layer.provide(NodeServices.layer)))
  if (options.mode === 'claude' || options.mode === 'claude-fresh' || options.mode === 'both' || hangs) {
    const binary =
      options.claudeBinary === undefined ? fake([...(hangs ? ['--fake-hang'] : []), ...(options.claudeArgs ?? [])]) : { binary: options.claudeBinary, args: [] }
    const base = { ...binary, ...options.runtimeOptions }
    const claudeOptions = options.mode === 'claude-fresh' ? { ...base, resume: false } : base
    const services = options.mcpGateway === undefined ? watched : Layer.merge(watched, Layer.succeed(McpGateway, options.mcpGateway))
    runtimes.push(withSpawner(claudeCodeRuntime(claudeOptions), services))
  }
  if (options.mode === 'codex' || options.mode === 'both' || options.mode === 'hang-with-codex')
    runtimes.push(withSpawner(codexRuntime(fake(['--fake-codex'])), nodeServices))
  if (options.mode === 'opencode' || options.mode === 'opencode-hang' || options.mode === 'opencode-no-serve') {
    const opencode = {
      binary: process.execPath,
      args: [
        options.fakeOpencode,
        ...(options.mode === 'opencode-hang' ? ['--fake-hang'] : []),
        ...(options.mode === 'opencode-no-serve' ? ['--fake-no-serve'] : []),
      ],
      ...options.runtimeOptions,
    }
    runtimes.push(withSpawner(opencodeRuntime(opencode), kept))
  }
  if (options.mode === 'copilot' || options.mode === 'copilot-hang') {
    const copilot = { binary: process.execPath, args: [options.fakeCopilot, ...(options.mode === 'copilot-hang' ? ['--fake-hang'] : [])] }
    runtimes.push(withSpawner(copilotRuntime(copilot), nodeServices))
  }
  if (
    options.mode === 'vibe' ||
    options.mode === 'vibe-hang' ||
    options.mode === 'vibe-finished-hang' ||
    options.mode === 'vibe-stop' ||
    options.mode === 'vibe-stop-silent' ||
    options.mode === 'vibe-api-key'
  ) {
    const vibe = {
      binary: process.execPath,
      args: [
        options.fakeVibe,
        ...(options.mode === 'vibe-hang' ? ['--fake-hang'] : []),
        ...(options.mode === 'vibe-finished-hang' ? ['--fake-finished-hang'] : []),
        ...(options.mode === 'vibe-stop' ? ['--fake-stop'] : []),
        ...(options.mode === 'vibe-stop-silent' ? ['--fake-stop-silent'] : []),
        ...(options.mode === 'vibe-api-key' ? ['--fake-api-key-login'] : []),
      ],
    }
    runtimes.push(withSpawner(vibeRuntime({ ...vibe, ...options.runtimeOptions, auth: options.vibeAuth ?? 'cli' }), kept))
  }
  if (options.mode === 'pi' || options.mode === 'pi-hang') {
    const pi = { binary: process.execPath, args: [options.fakePi, ...(options.mode === 'pi-hang' ? ['--fake-hang'] : [])] }
    runtimes.push(withSpawner(piRuntime({ ...pi, ...options.runtimeOptions }), kept))
  }
  if (
    options.mode === 'antigravity' ||
    options.mode === 'antigravity-hang' ||
    options.mode === 'antigravity-leftover' ||
    options.mode === 'antigravity-leftover-stuck'
  ) {
    const flags = options.mode === 'antigravity' ? [] : [options.mode.replace('antigravity-', '--fake-')]
    const antigravity = { binary: process.execPath, args: [options.fakeAntigravity, ...flags] }
    runtimes.push(withSpawner(antigravityRuntime({ ...antigravity, ...options.runtimeOptions }), kept))
  }
  // A protocol this repository does not ship: the provider's definition, and the protocols its boot resolves from the
  // `Protocols` layer rather than from an argument to one runtime.
  if (options.mode === 'protocols')
    for (const provider of options.providers ?? [])
      runtimes.push(withSpawner(externalAgentPlugin(provider.definition), Layer.merge(nodeServices, withProtocols(provider.protocols))))
  const plainChatRoot = options.plainChatRoot
  const runs = options.runs
  const chatting = (plugin: Plugin<RuntimeServices>): Plugin<RuntimeServices> =>
    plainChatRoot === undefined
      ? plugin
      : definePlugin({
          id: plugin.id,
          version: plugin.version,
          operations: plugin.operations ?? [],
          setup: Effect.provideService(plugin.setup, PlainChatRoot, plainChatRoot),
        })
  const runtime = local({
    // The real tools work in the folder a thread recorded, as on a server with a project.
    project: options.tools === true ? options.workspace : null,
    pluginLoad: 'off',
    ...(options.lifetime?.recoverRuns === undefined ? {} : { recoverRuns: options.lifetime.recoverRuns }),
    // A turn here runs on a fixture workspace root and an approval policy the case may mount, so the tooling the default
    // ships (the queue, and the `workspace` and `tools` it requires) stays out of this boot.
    builtins: distribution => {
      const base = [
        ...withoutToolingBuiltins(distribution).map(entry => (entry.id === 'runs' && runs !== undefined ? runsWith(runs) : entry)),
        agentLoop(options.agentLoop ?? {}),
      ]
      return options.config === true || options.tools === true ? withConfigBuiltin(base) : base
    },
    plugins: [
      ...(options.tools === true
        ? [
            withSpawner(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(options.workspace), ShellJobs.layer)),
            approvalsPlugin({ defaultMode: 'full-access' }),
          ]
        : [fixtureWorkspace({ root: options.workspace, withoutThread: options.home })]),
      ...runtimes.map(chatting),
      ...(options.plugins ?? []),
    ],
  })
  const environment = Layer.mergeAll(
    nodeServices,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })),
    Layer.succeed(HostLifetime, options.lifetime ?? {}),
  )
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/**
 * The limit of the shared first boot alone, never of a case. With an empty transform cache that boot loads every built-in
 * plugin module through Vite: the first case of `external.system.test.ts`, which paid for it, took 10 to 28 s on a loaded
 * fleet host (12 runs, 2026-12-23), so cases failed their 20 and 25 s limits before their own turn was measured.
 */
const firstBootLimit = 60_000

/** Boots once before a file's cases, so their limits cover their own turns. */
export const firstBootInSetup = () =>
  beforeAll(
    () =>
      Effect.runPromise(
        Effect.flatMap(scratch, dirs => session({ ...dirs, mode: 'protocols' }, Effect.void)).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      ),
    firstBootLimit,
  )

/**
 * Runs one case in a scratch installation, with `mode`'s runtimes loaded: the shape every external-runtime test needs,
 * plus the account plugins it adds (a router, a refusal recorder) and any other plugin.
 */
export const withSession = (
  mode: RuntimeMode,
  use: (dirs: Scratch) => Effect.Effect<void, unknown, Kernel | NodeServices.NodeServices>,
  options: {
    /** How Vibe's fake CLI authenticates: `oidc` forces the subscription login its report names. */
    readonly auth?: 'cli' | 'oidc'
    readonly account?: (dirs: Scratch) => ReadonlyArray<Plugin<RuntimeServices>>
    readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
    readonly runtimeOptions?: SessionOptions['runtimeOptions']
    /** Runs local turns with the files and keepers of an installation home, as the built-in entry does. */
    readonly keepers?: boolean
  } = {},
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* session(
      {
        ...dirs,
        mode,
        vibeAuth: options.auth ?? 'cli',
        runtimeOptions: options.runtimeOptions,
        keepers: options.keepers === true,
        plugins: [...(options.plugins ?? []), ...(options.account?.(dirs) ?? [])],
      },
      use(dirs),
    )
  })

/**
 * One fake runtime process per turn, plus the boot: the timeout a case that spawns `count` of them asks for. The budget
 * covers a shared worker under load, not the turn itself, because each case boots a kernel and a SQLite database before
 * its CLI answers.
 */
export const spawns = (count: number) => 15_000 + count * 5_000

/** A case that needs the real platform for temp directories and SQLite, plus the fake CLI processes. */
export const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** A thread with one text message in it, sent through the kernel the way an operation does. */
export const threadWith = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'opencode task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

export const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages))

export const partsOf = (messages: ReadonlyArray<Message>): ReadonlyArray<MessagePart> => messages.flatMap(message => message.parts)

export const textOf = (messages: ReadonlyArray<Message>) =>
  partsOf(messages)
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')

export const findPart = <A extends MessagePart['_tag']>(messages: ReadonlyArray<Message>, tag: A) =>
  partsOf(messages).find((part): part is Extract<MessagePart, { readonly _tag: A }> => part._tag === tag)

/** The CLI sessions a run recorded, in order: the marker each runtime posts so a follow-up turn resumes its session. */
export const sessionMarkers = (messages: ReadonlyArray<Message>) =>
  partsOf(messages).flatMap(part =>
    part._tag === 'Extension' && part.kind === sessionMarkerKind && typeof part.data === 'object' && part.data !== null && 'sessionId' in part.data
      ? [String(part.data.sessionId)]
      : [],
  )

export const detailOf = (runId: string) => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsGet, { runId }))

/**
 * The profile one account's CLI runs in, as the plugin that answers `agent.external.account` with it: its own
 * directory, so two accounts never share a session or a login.
 */
export const accountIn = (options: {
  readonly runtime: string
  readonly account: string
  readonly profileDir: string
  readonly environment: (profileDir: string) => Readonly<Record<string, string>>
}) =>
  definePlugin({
    id: `test-${options.runtime}-account`,
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: `${options.runtime}-account`,
        strength: 'normal',
        run: () => Effect.succeed({ account: options.account, environment: options.environment(options.profileDir) }),
      }),
    ]),
  })

/** Every turn leases `account`, with nothing of its own in the CLI's environment. */
export const leasedAs = (account: string) => accountIn({ runtime: 'any', account, profileDir: '', environment: () => ({}) })

/** `@notrecode/ai-accounts` behind the seam: the efforts the CLI's own list says each model takes. */
export const listing = (models: Readonly<Record<string, ReadonlyArray<ReasoningEffort>>>) =>
  definePlugin({
    id: 'test-model-catalog',
    version: '1',
    operations: [agentExternalModels],
    setup: Effect.succeed([
      contribute(agentExternalModels).impl({
        name: 'catalog',
        run: () =>
          Effect.succeed({
            state: 'discovered',
            detail: 'fixture',
            choices: Object.entries(models).map(([id, efforts]) => ({ id, source: 'discovered' as const, accounts: ['login-1'], available: true, efforts })),
          }),
      }),
    ]),
  })

/** A 1×1 PNG: 70 bytes the artifact store recognizes by their signature. */
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const decodeStored = Schema.decodeUnknownOption(Schema.Struct({ uri: Schema.String, size: Schema.Number }))

/** A thread whose person pasted a screenshot: stored as an artifact, attached by reference, as the composer does. */
export const threadWithScreenshot = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'screenshot' })
  const stored = decodeStored(yield* kernel.invokeEncoded('artifacts.put', { base64: pixel, name: 'shot.png', thread: thread.id }))
  if (Option.isNone(stored)) return yield* Effect.die('artifacts.put answered an unexpected shape')
  yield* kernel.invoke(messagesSend, {
    thread: thread.id,
    parts: [
      { _tag: 'Text', text: 'what is wrong here?' },
      { _tag: 'AttachmentRef', uri: stored.value.uri, mediaType: 'image/png', name: 'shot.png', size: stored.value.size },
    ],
  })

  return thread.id
})

/** The keeper record a run's keeper wrote, once it names the CLI it launched. */
export const keeperOf = (home: string, runId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const read = yield* fs
      .readFileString(KeeperClient.recordOf({ path, home, runId }))
      .pipe(
        Effect.option,
        Effect.map(Option.flatMap(decodeKeeperRecord)),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: record => Option.exists(record, each => each.childPid !== null) }),
        Effect.timeout('15 seconds'),
      )

    return Option.getOrThrow(read)
  })

export const gone = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* host.isAlive(pid).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), while: alive => alive }), Effect.timeout('10 seconds'))
  })
