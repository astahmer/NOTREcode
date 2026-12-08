import { AgentLoopSettings, discordReplyProfile, roleProfiles } from '@maocode/agent-loop/settings'
import { ThreadSettings } from '@maocode/agent-loop/thread-settings'
import { AiAccountsOptions } from '@maocode/ai-accounts/options'
import { CodeIntelSettings } from '@maocode/code-intel/contracts'
import { CodemodeSettings, ToolMode } from '@maocode/codemode/contracts'
import type { EventBus } from '@maocode/events-bus'
import { definePlugin, type Plugin } from '@maocode/kernel'
import type { ScriptedStep } from '@maocode/models'
import { ModelsSettings } from '@maocode/models/settings'
import { builtin, resolveSetting, RuntimeConfig, type BuiltinPlugin } from '@maocode/runtime'
import { SessionsSettings } from '@maocode/sessions/contracts'
import { ApprovalMode, approvalOperations, shellMutations, toolOperations } from '@maocode/tools-core/contracts'
import { SandboxOptions } from '@maocode/tools-core/sandbox-settings'
import type { ShellJobs, Workspace } from '@maocode/tools-core'
import { WatchtowerOptions, WeeklyOptions } from '@maocode/watchtower/options'
import { watchtowerOperations } from '@maocode/watchtower/contracts'
import { Config, Effect, type FileSystem, Layer, Option, type Path, Schema } from 'effect'
import type { HttpClient } from 'effect/http/HttpClient'
import type { ChildProcessSpawner } from 'effect/process'
import type { SqlClient } from 'effect/sql'
import { type Capability } from './capabilities.ts'

/**
 * The capability built-ins every harness profile declares: one list for the CLI and the dev web app, each turning on the
 * capabilities its surface needs. An entry here reaches its plugin through `load`, so a profile that leaves it off never
 * evaluates that module (AGENTS.md golden rule 10).
 */

const NoConfig = Schema.Struct({})

/** The platform services the entry point provides once (`NodeServices.layer`); plugins that spawn or read files need them. */
export type PlatformServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/**
 * Provides a plugin's setup with services the runtime does not own (tools-core needs a `Workspace` and the shell job
 * table). The layer builds in the plugin's generation scope, so what it acquires closes with the generation.
 */
const withSetupServices = <Rest, A>(plugin: Plugin<Rest | A>, services: Layer.Layer<A>): Plugin<Rest> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** Starting or stopping a long-running process is a command like `shell.run`: only `full-auto` lets an agent do it unasked. */
const commandOperations = [...shellMutations.map(operation => operation.id), 'processes.start', 'processes.stop', 'processes.restart', 'processes.input']

/** The fetch client, imported only when a provider plugin sets up: a command that never builds one never loads it. */
const fetchClient = Layer.unwrap(Effect.promise(() => import('effect/http/FetchHttpClient')).pipe(Effect.map(module => module.layer)))

export interface CapabilityBuiltinsOptions {
  /** The project the file and shell tools resolve in; `null` when the profile has none (the dev app without `--project`). */
  readonly project: string | null
  /** The platform services the entry point provides once; a `load` builds what its plugin needs from it. */
  readonly platform: Layer.Layer<PlatformServices>
  /** The capabilities this profile turns on; every other entry stays declared and off, so config can still enable it. */
  readonly enabled: ReadonlySet<Capability>
  /** Scripted model turns (`MAOCODE_SCRIPTED_MODEL`): turns on the scripted provider. */
  readonly scriptedTurns: ReadonlyArray<ScriptedStep> | undefined
  /**
   * Load the offline demo (`offline/default`, `MAOCODE_OFFLINE_MODEL=1`): test harnesses only. A live install never
   * offers it; with no account a turn says how to add one instead.
   */
  readonly offlineModel?: boolean
  /** Model names the scripted provider lists; omitted means the models plugin's default (`['default']`). */
  readonly scriptedModelIds?: ReadonlyArray<string>
  /** The id those models answer as when a file names one (`scripted/alt`): the model a scripted turn that names none starts on. */
  readonly scriptedModel?: string | undefined
  /**
   * Export the calling turn's context (`MAO_THREAD_ID`, `MAO_RUN_ID`, `MAO_CLI`, …) into every `shell.run`, so a nested
   * `mao` call targets the same run and project. The CLI turns it on; every other profile exports nothing.
   */
  readonly turnContext?: boolean
  /** `mao chat new --workspace`: provision each new thread's JJ workspace in `threads.create`. */
  readonly autoWorkspace?: boolean
  /** Defaults the agent loop starts from, under its config: the dev app's one default agent and its tool list. */
  readonly agentLoop?: AgentLoopSettings
  /** The profile renders the web shell: the agent loop then serves its timeline views from its `ui/` folder. */
  readonly webUi?: boolean
}

/**
 * `MAOCODE_OFFLINE_MODEL=1`: the test-only switch that loads the offline demo model, for harnesses and scripted
 * sessions that need a turn to answer without an account. Unset, unreadable or anything but true: off.
 */
export const offlineModelFlag = Config.Boolean('MAOCODE_OFFLINE_MODEL').pipe(
  Config.withDefault(false),
  Effect.orElseSucceed(() => false),
)

/** An entry that reads or writes the project's tree needs one: the dev app runs without `--project`, the CLI always has one. */
const withProject = (options: CapabilityBuiltinsOptions, capability: Capability): boolean => options.enabled.has(capability) && options.project !== null

const modelsEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'models',
    description: 'Language-model access and provider plugins; accounts come from plugins.builtin.models.config.accounts.',
    enabledByDefault: options.enabled.has('models'),
    config: ModelsSettings,
    load: async config => {
      const { ModelsConfig, modelsPlugins, offlineModels, scriptedModels } = await import('@maocode/models')
      return [
        // The runtime decoded this config with ModelsSettings before calling us, so it is already validated.
        ...modelsPlugins(config, fetchClient),
        ...(options.scriptedTurns === undefined
          ? []
          : [
              // The same settings the real providers read, so `models.prices` prices a scripted model too.
              withSetupServices(
                scriptedModels(
                  options.scriptedModelIds === undefined
                    ? { turns: options.scriptedTurns }
                    : { turns: options.scriptedTurns, models: options.scriptedModelIds },
                ),
                Layer.succeed(ModelsConfig, config),
              ),
            ]),
        ...(options.offlineModel === true ? [offlineModels()] : []),
      ]
    },
  })

const ToolsConfig = Schema.Struct({
  sandbox: Schema.optionalKey(SandboxOptions).annotate({
    description: 'The OS sandbox around `shell.run`: `off` by default, `enforce` to run every command confined and refuse when the mechanism is missing.',
  }),
  riskAdvice: Schema.optionalKey(Schema.Literals(['off', 'decide', 'gate'])).annotate({
    description:
      'A second opinion on each parked approval, from `decide.ask`: `off` (default) parks the call as the approval mode decided; `decide` asks a judge whether the described call is low risk and appends its answer to the reason a person reads — `advisor: looks routine`, or `advisor: risky, <why>`. It never approves, never changes the mode, and an abstain or timeout adds nothing. Costs one judge call per park, so it stays off until asked for. `gate` also asks it about each call the approval mode would let run and parks the ones it finds risky; it never lets through a call the mode parks.',
  }),
})

const toolsEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'tools',
    description: 'File and shell tools, scoped to the project (or the thread workspace when workspace-jj records one).',
    manifest: { capabilities: { operations: ['fs.*', 'shell.*', 'workspace.root'] } },
    enabledByDefault: withProject(options, 'tools'),
    config: ToolsConfig,
    load: async config => {
      if (options.project === null) return []
      const project = options.project
      // The entry's own config, read before the setup below shadows `config` with the runtime's.
      const { riskAdvice } = config
      const { approvalsPlugin, ShellJobs, toolsCorePlugin, Workspace } = await import('@maocode/tools-core')
      /**
       * The default approval policy, with its default mode read from the installation's `approvals.mode` (a project may
       * tighten it; the runtime rebuilds this plugin when it changes) and each thread's own `approvals.mode` read per
       * guarded call through `config.resolve`. The tools plugin itself stays policy-free, so a different policy can replace
       * this entry.
       */
      const configApprovals = definePlugin({
        id: 'approvals',
        version: '1.0.0',
        operations: approvalOperations,
        setup: Effect.gen(function* () {
          const config = yield* RuntimeConfig
          return yield* approvalsPlugin({
            defaultMode: config.approvals.mode,
            commands: commandOperations,
            riskAdvice,
            threadMode: thread => resolveSetting({ key: 'approvals.mode', threadId: thread, schema: ApprovalMode, threadOnly: true }),
          }).setup
        }),
      })
      // `fs.reveal` opens a file manager only for the installation's own identity, which the runtime's config names.
      const tools = definePlugin({
        id: 'tools-core',
        version: '1.0.0',
        operations: toolOperations,
        setup: Effect.gen(function* () {
          const runtime = yield* RuntimeConfig
          return yield* toolsCorePlugin({
            ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox }),
            ...(options.turnContext === true ? { turnContext: { project } } : {}),
            localParticipant: runtime.participant,
          }).setup
        }),
      })
      return [
        withSetupServices<RuntimeConfig, Workspace | ShellJobs | PlatformServices>(
          tools,
          Layer.mergeAll(Workspace.layer(project), ShellJobs.layer, options.platform),
        ),
        configApprovals,
      ]
    },
  })

const instructionsEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'instructions',
    description: 'AGENTS.md, CLAUDE.md and rule discovery for the project.',
    enabledByDefault: withProject(options, 'instructions'),
    config: NoConfig,
    load: async () => {
      const { instructionsPlugin } = await import('@maocode/instructions')
      return [instructionsPlugin()]
    },
  })

const memoryEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'memory',
    description: 'Durable notes, ranked search and prompt-ready digests.',
    enabledByDefault: options.enabled.has('memory'),
    config: NoConfig,
    load: async () => {
      const { memoryPlugin } = await import('@maocode/memory')
      return [memoryPlugin()]
    },
  })

const WorkspaceConfig = Schema.Struct({
  /** Give every new thread its own JJ workspace when it is created; per thread, before its first message. Default off. */
  autoWorkspace: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Give every new thread its own JJ workspace when it is created; per thread, before its first message. Default off.',
  }),
  /**
   * thread.pullRequest.open and thread.pullRequest.list. Unset keeps them off: publishing a pull request spends the user's
   * token and is visible to everyone with repository access. secret is a secret:ALIAS reference the server resolves; the
   * token itself never appears in configuration.
   */
  pullRequests: Schema.optionalKey(
    Schema.Struct({
      secret: Schema.Trimmed.check(Schema.isNonEmpty()).annotate({
        description: 'A secret:ALIAS reference the server resolves (for example secret:GITHUB). Required to publish.',
      }),
      apiBase: Schema.optionalKey(Schema.String).annotate({ description: 'GitHub API origin. Defaults to https://api.github.com.' }),
    }),
  ).annotate({ description: 'Publish a thread workspace branch as a pull request. Off unless a token reference is set.' }),
})

const workspaceEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'workspace',
    description: 'One JJ workspace per thread; file and shell tools resolve inside it. The VCS graph of each thread’s folder.',
    manifest: { requires: { plugins: ['threads', 'tools'] }, capabilities: { operations: ['workspaces.*', 'vcs.*', 'thread.*'] } },
    // Without a project each thread's workspace comes from its own folder: only the automatic workspace needs the project.
    enabledByDefault: options.enabled.has('workspace'),
    config: WorkspaceConfig,
    threadSettings: ['autoWorkspace'],
    load: async config => {
      const project = options.project
      const { workspaceJjPlugin } = await import('@maocode/workspace-jj')
      const { workspaceOperations } = await import('@maocode/workspace-jj/contracts')
      const workspacePlugin = (trailerDirectory: string) =>
        workspaceJjPlugin({
          pullRequests: config.pullRequests,
          trailerDirectory,
          autoWorkspace:
            project === null
              ? undefined
              : {
                  projectRoot: project,
                  // `--workspace` forces it for this command; otherwise the config decides, per thread when it has its own value.
                  when: scope =>
                    options.autoWorkspace === true
                      ? Effect.succeed(true)
                      : scope.thread === undefined
                        ? Effect.succeed(config.autoWorkspace ?? false)
                        : Effect.map(
                            resolveSetting({ key: 'workspace.autoWorkspace', threadId: scope.thread, schema: Schema.Boolean, threadOnly: true }),
                            Option.getOrElse(() => false),
                          ),
                },
        })
      // The shell trailer configs live under the installation home the runtime resolved: a server killed before its
      // finalizers run leaves them where removing the home removes them, not in the host's temporary directory.
      const plugin = definePlugin({
        id: 'workspace-jj',
        version: '0.1.0',
        operations: workspaceOperations,
        setup: Effect.gen(function* () {
          const runtimeConfig = yield* RuntimeConfig
          return yield* workspacePlugin(`${runtimeConfig.home}/shell-trailers`).setup
        }),
      })
      return [withSetupServices<RuntimeConfig | SqlClient.SqlClient, PlatformServices>(plugin, options.platform)]
    },
  })

const CheckpointsConfig = Schema.Struct({
  /** `false` keeps manual `checkpoints.create` and skips the automatic checkpoint at every turn start. */
  eachTurn: Schema.optionalKey(Schema.Boolean).annotate({
    description: '`false` keeps manual `checkpoints.create` and skips the automatic checkpoint at every turn start.',
  }),
  /** Checkpoints kept per thread (default 100); older ones go with the blobs only they used. */
  retention: Schema.optionalKey(
    Schema.Struct({ maxPerThread: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))) }),
  ).annotate({ description: 'Checkpoints kept per thread (default 100); older ones go with the blobs only they used.' }),
})

/** After runs, threads (runtime) and workspace-jj (above): its turn seam wraps `runs.start`, its rewind reads the JJ workspace. */
const checkpointsEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'checkpoints',
    description: 'A checkpoint at every agent turn start; rewind files and conversation together.',
    manifest: { requires: { plugins: ['runs', 'threads'] } },
    enabledByDefault: withProject(options, 'checkpoints'),
    config: CheckpointsConfig,
    load: async config => {
      const { checkpointsPlugin } = await import('@maocode/checkpoints')
      return [withSetupServices<SqlClient.SqlClient, PlatformServices>(checkpointsPlugin(config), options.platform)]
    },
  })

const ProcessesConfig = Schema.Struct({
  requestTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))).annotate({
    description: 'How long a supervisor request may take, in milliseconds. Default 10 000.',
  }),
  spawnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 120_000 }))).annotate({
    description: 'How long starting the supervisor may take, in milliseconds. Default 15 000.',
  }),
  followPollMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 10_000 }))).annotate({
    description: 'How often `processes logs -f` reads new output, in milliseconds. Default 100.',
  }),
  /** Turn the notifications a process prints (OSC 9/99/777) into inbox rows for whoever started it. Default true. */
  terminalNotifications: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Turn the notifications a process prints (OSC 9/99/777) into inbox rows for whoever started it. Default true.',
    default: true,
  }),
  notifyPollMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 60_000 }))).annotate({
    description: 'How often the supervisor reads the OSC notifications a process printed. Default 1 000 ms.',
  }),
})

const processesEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'processes',
    description: 'Long-running processes (dev servers, watchers) under a detached supervisor that survives restarts.',
    enabledByDefault: options.enabled.has('processes'),
    config: ProcessesConfig,
    load: async config => {
      const { processesPlugin } = await import('@maocode/processes')
      const { processOperations } = await import('@maocode/processes/contracts')
      // The supervisor lives under the installation home the runtime resolved, not a second reading of the environment.
      const plugin = definePlugin({
        id: 'processes',
        version: '0.1.0',
        operations: processOperations,
        setup: Effect.gen(function* () {
          const runtimeConfig = yield* RuntimeConfig
          return yield* processesPlugin({ ...config, home: runtimeConfig.home }).setup
        }),
      })
      return [withSetupServices<RuntimeConfig, PlatformServices>(plugin, options.platform)]
    },
  })

const ProcessesSupervisorConfig = Schema.Struct({
  requestTimeoutMs: ProcessesConfig.fields.requestTimeoutMs,
  spawnTimeoutMs: ProcessesConfig.fields.spawnTimeoutMs,
})

/** Stays loaded while `processes` is disabled, so the supervisor and what it runs can still be listed and stopped. */
const processesSupervisorEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'processes-supervisor',
    description: 'Stops the processes supervisor (processes.shutdown) and lists its orphaned processes, also while processes is disabled.',
    enabledByDefault: options.enabled.has('processes'),
    config: ProcessesSupervisorConfig,
    load: async config => {
      const { processesSupervisorPlugin } = await import('@maocode/processes')
      const { supervisorOperations } = await import('@maocode/processes/contracts')
      const plugin = definePlugin({
        id: 'processes-supervisor',
        version: '0.1.0',
        operations: supervisorOperations,
        setup: Effect.gen(function* () {
          const runtimeConfig = yield* RuntimeConfig
          return yield* processesSupervisorPlugin({ ...config, home: runtimeConfig.home }).setup
        }),
      })
      return [withSetupServices<RuntimeConfig, PlatformServices>(plugin, options.platform)]
    },
  })

/**
 * A terminal panel: a login shell on a pseudo-terminal the processes supervisor owns (survives reloads and restarts),
 * owner only. On with `processes`: nothing runs until a person opens a terminal.
 */
const terminalEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'terminal',
    description: 'A terminal panel: a shell in the thread’s workspace, owned by the processes supervisor so it survives reloads and restarts. Owner only.',
    manifest: { requires: { plugins: ['processes'] } },
    enabledByDefault: options.enabled.has('processes'),
    config: Schema.Struct({}),
    load: async () => {
      const { terminalPlugin } = await import('@maocode/terminal')
      return [withSetupServices<never, PlatformServices>(terminalPlugin(), options.platform)]
    },
  })

const codeIntelEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'code-intel',
    description: 'Format-on-write and language-server diagnostics on file edits; code.diagnostics and code.symbols.',
    manifest: { requires: { plugins: ['tools'] }, capabilities: { operations: ['code.*'] } },
    enabledByDefault: withProject(options, 'code-intel'),
    config: CodeIntelSettings,
    load: async config => {
      const { codeIntelPlugin } = await import('@maocode/code-intel')
      return [withSetupServices<never, PlatformServices>(codeIntelPlugin(config), options.platform)]
    },
  })

const agentLoopEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'agent-loop',
    description: 'The native agent loop (agent.run and the agent.turn run kind).',
    manifest: { requires: { plugins: ['runs', 'threads', 'models'] }, capabilities: { operations: ['agent.*', 'questions.*', 'turns.*', 'context.*'] } },
    enabledByDefault: options.enabled.has('agent-loop'),
    config: AgentLoopSettings,
    threadSettings: ThreadSettings.fields,
    load: async config => {
      const { agentLoopPlugin, webUiPlugin } = await import('@maocode/agent-loop')
      // A replayed script answers every call, so a turn that names no model must start on one, or it fails with
      // AgentModelMissing before any provider is reached: the file's `model`, else `scripted/default`.
      const scriptedDefault =
        options.agentLoop?.defaultModel === undefined && config.defaultModel === undefined && options.scriptedTurns !== undefined
          ? { defaultModel: options.scriptedModel ?? 'scripted/default' }
          : {}
      const configured = config.agents ?? options.agentLoop?.agents ?? []
      // The role profiles and the Discord profile, each unless a configured agent of its id replaces it. A role names the
      // default agent's model, shown as its own in the Agents panel, until a save there gives it another.
      const defaultModel = config.defaultModel ?? options.agentLoop?.defaultModel
      const builtIns = [...roleProfiles.map(role => (defaultModel === undefined ? role : { ...role, model: defaultModel })), discordReplyProfile]
      const agents = [...configured, ...builtIns.filter(builtIn => !configured.some(agent => agent.id === builtIn.id))]
      const agentLoop = agentLoopPlugin({ ...options.agentLoop, ...config, ...scriptedDefault, agents })
      // Only a profile that renders the web shell (not the CLI) serves the timeline views from the plugin's `ui/` folder.
      if (options.webUi !== true) return [agentLoop]
      return [withSetupServices<SqlClient.SqlClient | EventBus, PlatformServices>(webUiPlugin(agentLoop, options.platform), options.platform)]
    },
  })

/**
 * Code mode (`code.run`, `code.api`) and its tool modes for the agent loop. Off by default: the sandbox spawns a process.
 * `toolMode` may be set per thread; the tool-mode decorator reads it on every model call through `config.resolve`.
 */
const codemodeEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'codemode',
    description: 'Code mode: agents write one TypeScript program against the typed API of their tools (code.run, code.api).',
    manifest: { requires: { plugins: ['models'] } },
    enabledByDefault: false,
    config: CodemodeSettings,
    threadSettings: ['toolMode'],
    load: async config => {
      const { codemodePlugin, codemodeToolModePlugin } = await import('@maocode/codemode')
      return [
        withSetupServices<SqlClient.SqlClient, PlatformServices>(codemodePlugin(config), options.platform),
        codemodeToolModePlugin(config, {
          threadMode: thread => resolveSetting({ key: 'codemode.toolMode', threadId: thread, schema: ToolMode, threadOnly: true }),
        }),
      ]
    },
  })

/**
 * The searchable archive of Claude Code, Codex, opencode, pi and DSH sessions plus maocode threads. Imported only when
 * enabled; other tools' directories are read only once the user enables their source (the onboarding step).
 */
const sessionsEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'sessions',
    description: 'Search archive of Claude Code, Codex, opencode, pi and DSH sessions and maocode threads (sessions.*), local only.',
    enabledByDefault: options.enabled.has('sessions'),
    config: SessionsSettings,
    manifest: {
      name: 'Session archive',
      capabilities: { operations: ['sessions.*'], permissions: ['fs'] },
      onboarding: [
        {
          id: 'session-sources',
          title: 'Choose which agent sessions to search',
          hint: "Enable a source to index that tool's local session files (read only, never sent anywhere), then index them.",
          check: { operation: 'sessions.sources', path: 'enabledExternal' },
          action: {
            operation: 'sessions.enable',
            input: { source: '{{source}}', enabled: true },
            label: 'Enable source',
            prompts: [{ key: 'source', label: 'Source', default: 'claude', choices: ['claude', 'codex', 'opencode', 'pi'] }],
          },
          command: 'mao sessions enable claude && mao sessions index',
          optional: true,
          // Reading another tool's session files is the user's call, never an unattended default.
          unattended: 'leave',
        },
        {
          id: 'import-recent',
          title: 'Import your most recent sessions',
          hint: 'Index the enabled sources and import the three most recent sessions as maocode threads, to pick up where you left off.',
          check: { operation: 'sessions.sources', path: 'importedExternal' },
          action: { operation: 'sessions.importRecent', input: { limit: 3 }, label: 'Import 3 sessions' },
          command: 'mao sessions index && mao sessions import <id>',
          optional: true,
          unattended: 'leave',
        },
      ],
    },
    load: async config => {
      const { dshLivePlugin, sessionsPlugin, settingsImportPlugin } = await import('@maocode/sessions')
      return [
        withSetupServices<SqlClient.SqlClient, PlatformServices>(sessionsPlugin(config), options.platform),
        withSetupServices<never, PlatformServices>(settingsImportPlugin({}), options.platform),
        withSetupServices<never, PlatformServices>(dshLivePlugin(config), options.platform),
      ]
    },
  })

/**
 * Several accounts per provider through the official CLIs. Imported only when enabled (`mao setup` and the commands
 * that route turns turn it on); its onboarding step adopts the CLI logins already on this machine.
 */
const aiAccountsEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'ai-accounts',
    description: 'AI accounts: Claude Code, Codex, OpenCode and Copilot logins (one CLI profile each) and API keys, routed per turn (accounts.*).',
    enabledByDefault: options.enabled.has('ai-accounts'),
    config: AiAccountsOptions,
    manifest: {
      name: 'AI accounts',
      capabilities: { operations: ['accounts.*', 'harness.*', 'releases.*'], permissions: ['fs', 'process'] },
      onboarding: [
        {
          // First, like Raycast's import from the launcher you used before (plans/work/marketplace-plan.md D10): the
          // accounts a DSH user already signed in come over on the same CLI homes, with no second sign-in.
          id: 'import-dsh',
          title: 'Bring your accounts over from DSH',
          hint: 'Each DSH account becomes a maocode account on the same official CLI home or secret: nothing is copied and nothing signs in again. No DSH on this machine? Skip this step.',
          // Done when the preview has no account left to attach: an imported row reads as held, not as one to import.
          check: { operation: 'accounts.importFrom', input: { source: 'dsh' }, path: 'counts.home', anyOf: [0] },
          action: { operation: 'accounts.importFrom', input: { source: 'dsh', apply: true }, label: 'Import from DSH' },
          command: 'mao accounts import-from dsh --apply',
          optional: true,
          // Creating accounts is the owner's decision: unattended setup leaves it, like adopting a login.
          unattended: 'leave',
        },
        {
          id: 'adopt-logins',
          title: 'Use the CLI logins already on this machine',
          // One hint for both states: it may not claim a profile exists before the check looked, and on a machine with
          // none it says what to do instead.
          hint: 'Adopt a Claude Code, Codex, OpenCode, Copilot or Vibe login as an account: maocode runs the official CLI on its own profile and never reads its tokens. If none is listed, sign in to one of those CLIs, then check again.',
          // Done once any detected login has an account: `adopted` counts them, so the second login adopted counts too.
          check: { operation: 'accounts.detect', path: 'adopted' },
          action: { operation: 'accounts.adopt', input: {}, label: 'Adopt logins' },
          command: 'mao accounts adopt',
          optional: true,
        },
        {
          // Dogfooding F7: an adopted subscription runs turns only as its CLI's agent, and no runtime was loaded.
          id: 'agent-runtimes',
          title: 'Turn on the runtime of your signed-in subscription',
          hint: 'A signed-in Claude Code or Codex login runs turns only through its official CLI, as the `claude-code` or `codex` agent: turn on their runtimes.',
          // Done when no signed-in subscription waits for a runtime (`runtimesMissing` empty) or models are not loaded.
          check: { operation: 'models.recommend', path: 'runtimesMissing', anyOf: [[], null] },
          action: { operation: 'plugins.enable', input: { id: 'agent-runtimes' }, label: 'Turn on the runtimes' },
          command: 'mao plugins enable agent-runtimes',
          optional: true,
        },
      ],
    },
    load: async config => {
      const { aiAccountsModelsPlugin, aiAccountsPlugin } = await import('@maocode/ai-accounts')
      return [
        withSetupServices<SqlClient.SqlClient, PlatformServices | HttpClient>(aiAccountsPlugin(config), Layer.merge(options.platform, fetchClient)),
        aiAccountsModelsPlugin(),
      ]
    },
  })

/**
 * External CLI agents on the accounts ai-accounts selects. Off by default: a turn
 * through them spends the user's subscription, and a project may load its own runtime for the same agent id from a
 * plugin file. Setup turns it on once a signed-in subscription needs it (ai-accounts' `agent-runtimes` step).
 */
const AgentRuntimesConfig = Schema.Struct({
  auth: Schema.Literals(['cli', 'oidc'])
    // Annotated before the decoding default: annotating after it leaves both on the decoded side, where the settings
    // registry's JSON Schema read drops them (`mao config search` then shows `agent-runtimes auth.`).
    .annotate({
      description:
        "Vibe authentication: oidc (default) bills the subscription's browser login and drops MISTRAL_API_KEY from the turn; cli keeps the CLI's environment, so an API-key login (and its API credit) is used.",
      default: 'oidc',
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed<'cli' | 'oidc'>('oidc'))),
  remoteSetup: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'Install a project\'s dependencies on a worker before a turn whose account lives there: e.g. ["pnpm","install","--frozen-lockfile","--prefer-offline"]. A snapshot carries no node_modules, so without it a remote turn starts with none. Off by default.',
  }),
  remoteTurnTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'How long a turn on a fleet worker may run before its process group is killed. Default 4 h.',
  }),
  mcpGateway: Schema.Boolean.annotate({
    description:
      "Hand each Claude Code, Codex and OpenCode turn on this machine maocode's own MCP server (`mao mcp serve`): the exposed operations and the configured MCP servers' tools. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  globalInstructions: Schema.Boolean.annotate({
    description:
      "Let Claude Code and OpenCode load your own global instructions (`~/.claude/CLAUDE.md`, `~/.config/opencode/AGENTS.md`) in a turn on this machine. Off runs them with the thread's instructions only (Claude Code then skips every CLAUDE.md); Codex has no switch and always reads `$CODEX_HOME/AGENTS.md`. Default true.",
    default: true,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  models: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyString)).annotate({
    description:
      'The model each CLI runs when neither the turn nor its thread names one, by agent id, as the CLI spells it: { "codex": "gpt-6-sol" }. The model picker\'s Default sets it. Unset, a CLI runs its own default.',
  }),
})

const agentRuntimesEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'agent-runtimes',
    description:
      'Claude Code, Codex, OpenCode, Copilot, Vibe, pi and Command Code as agents: turns run through their official CLIs, on the accounts ai-accounts selects.',
    enabledByDefault: false,
    config: AgentRuntimesConfig,
    manifest: { name: 'Agent runtimes', requires: { plugins: ['agent-loop', 'runs'] }, capabilities: { permissions: ['process'] } },
    load: async config => {
      const {
        claudeCodeRuntime,
        CliLedger,
        codexRuntime,
        keeperPlugin,
        commandcodeRuntime,
        copilotRuntime,
        McpGateway,
        McpGatewayServers,
        opencodeRuntime,
        piRuntime,
        PlainChatRoot,
        protocolsLayer,
        vibeRuntime,
      } = await import('@maocode/agent-runtimes')
      // The protocols these runtimes resolve, declared once here: a distribution that ships another CLI swaps this
      // layer for `withProtocols([itsProtocol])`, which keeps them and adds its own.
      const platform = Layer.merge(options.platform, protocolsLayer)
      // Opt-in for every runtime: the same install runs on whichever worker holds the turn's account, and none by default.
      const setup = config.remoteSetup === undefined ? {} : { remoteSetup: [...config.remoteSetup] }
      // Every one of them runs a remote turn under the same limit (unset leaves each runtime's own default) and loads the
      // person's global instructions or not alike.
      const turnOptions =
        config.remoteTurnTimeoutMs === undefined
          ? { globalInstructions: config.globalInstructions }
          : { globalInstructions: config.globalInstructions, remoteTurnTimeoutMs: config.remoteTurnTimeoutMs }
      // The config Schema decodes `auth` with `oidc` as its default, so a profile that sets nothing bills the subscription.
      const auth = config.auth
      // The model a CLI runs when nothing names one (`agent-runtimes.models`); a CLI with none keeps its own default.
      const modelOf = (agent: string): { readonly model?: string } => {
        const model = config.models?.[agent]
        return model === undefined ? {} : { model }
      }
      // The gateway reaches this installation, whose home is known only once the runtime resolved it at setup; the CLI
      // processes a turn starts are written down under the same home, so the next start stops what a killed server left.
      // A plain chat (a thread with no folder) runs its CLI in a directory of its own under the home, never the server's.
      const homed = <R>(plugin: Plugin<R>, gateway: boolean): Plugin<R | RuntimeConfig> =>
        definePlugin({
          id: plugin.id,
          version: plugin.version,
          operations: plugin.operations ?? [],
          setup: Effect.flatMap(RuntimeConfig, runtimeConfig => {
            const homedSetup = plugin.setup.pipe(
              Effect.provideService(CliLedger, { home: runtimeConfig.home }),
              Effect.provideService(PlainChatRoot, `${runtimeConfig.home}/chats`),
            )
            // Started the way this server starts `mao` itself: a service manager's `PATH` often holds no `mao`.
            return gateway && config.mcpGateway
              ? Effect.flatMap(McpGatewayServers.of(runtimeConfig.home), mcp => Effect.provideService(homedSetup, McpGateway, mcp))
              : homedSetup
          }),
        })
      return [
        homed(withSetupServices<EventBus, PlatformServices>(claudeCodeRuntime({ ...modelOf('claude-code'), ...turnOptions, ...setup }), platform), true),
        homed(withSetupServices<EventBus, PlatformServices>(codexRuntime({ ...modelOf('codex'), ...turnOptions, ...setup }), platform), true),
        homed(withSetupServices<EventBus, PlatformServices>(copilotRuntime({ ...modelOf('copilot'), ...turnOptions, ...setup }), platform), false),
        // Command Code is keyed: it leases an `api/commandcode` account and never runs on an ambient key or `cmd login`,
        // so it takes neither the subscription `auth` mode nor a worker (`remoteSetup`): its key is set in the child here.
        homed(withSetupServices<EventBus, PlatformServices>(commandcodeRuntime({ ...modelOf('commandcode'), ...turnOptions }), platform), false),
        homed(withSetupServices<EventBus, PlatformServices>(opencodeRuntime({ ...modelOf('opencode'), ...turnOptions, ...setup }), platform), true),
        homed(withSetupServices<EventBus, PlatformServices>(piRuntime({ ...modelOf('pi'), ...turnOptions, ...setup }), platform), false),
        homed(withSetupServices<EventBus, PlatformServices>(vibeRuntime({ auth, ...modelOf('vibe'), ...turnOptions, ...setup }), platform), false),
        // The keeper registry these runtimes share: the draining `mao serve` hands their CLI turns over through it.
        keeperPlugin(),
      ]
    },
  })

const WatchtowerConfig = Schema.Struct({
  ...WatchtowerOptions.fields,
  weekly: Schema.optionalKey(WeeklyOptions).annotate({
    description: 'The weekly run kind (`watchtower.weekly`): when it skips because a scan is fresh, and where it writes the report.',
  }),
})

/**
 * Watchtower and its weekly run kind (`watchtower.weekly`) under one id, so `plugins.builtin.watchtower.config` holds both
 * (`weekly` is the run's options). Imported only when enabled; a scan reads git and `--help` output, never on its own.
 */
const watchtowerEntry = (options: CapabilityBuiltinsOptions): BuiltinPlugin =>
  builtin({
    id: 'watchtower',
    description: 'Watches related harnesses and keeps the feature map and COMPARISON.md current (watchtower.* and the watchtower.weekly run kind).',
    manifest: { requires: { plugins: ['runs'] } },
    enabledByDefault: options.enabled.has('watchtower'),
    config: WatchtowerConfig,
    load: async config => {
      const { watchtowerPlugin, watchtowerWeeklyPlugin } = await import('@maocode/watchtower')
      const { weekly, ...settings } = config
      // The git cache lives under the installation home the runtime resolved, unless the config names another one.
      const plugin = definePlugin({
        id: 'watchtower',
        version: '0.1.0',
        operations: watchtowerOperations,
        setup: Effect.gen(function* () {
          const runtimeConfig = yield* RuntimeConfig
          return yield* watchtowerPlugin({ home: runtimeConfig.home, ...settings }).setup
        }),
      })
      // `docsUrls` are read with the fetch client; the CLI entry provides none, so the entry brings it.
      return [
        withSetupServices<RuntimeConfig | SqlClient.SqlClient, PlatformServices | HttpClient>(plugin, Layer.merge(options.platform, fetchClient)),
        watchtowerWeeklyPlugin(weekly ?? {}),
      ]
    },
  })

/**
 * The capability entries, in the order the runtime's own built-ins must be followed by: each one stays in the list even
 * when the profile does not turn it on, so a config that enables it is honoured (and unknown built-in ids still fail).
 * `config` is not here: every profile adds it last through `withConfigBuiltin`.
 */
export const capabilityBuiltins = (options: CapabilityBuiltinsOptions): ReadonlyArray<BuiltinPlugin> => [
  modelsEntry(options),
  toolsEntry(options),
  instructionsEntry(options),
  memoryEntry(options),
  workspaceEntry(options),
  checkpointsEntry(options),
  processesEntry(options),
  processesSupervisorEntry(options),
  terminalEntry(options),
  codeIntelEntry(options),
  agentLoopEntry(options),
  codemodeEntry(options),
  watchtowerEntry(options),
  sessionsEntry(options),
  aiAccountsEntry(options),
  agentRuntimesEntry(options),
]
