import * as NodeServices from '@effect/platform-node/NodeServices'
import { AgentLoopSettings, agentLoopPlugin, ThreadSettings } from '@notrecode/agent-loop'
import { type AgentPreset, AgentPresetsOptions, agentPresetsPlugin, type PresetLocations } from '@notrecode/agent-presets'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { instructionsPlugin } from '@notrecode/instructions'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, local, type Runtime, type RuntimeServices, distributionBuiltins } from '@notrecode/runtime'
import { type RunEventBody, runsWatch, type RunState } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const NoConfig = Schema.Struct({})

const withSetupServices = <R>(plugin: Plugin<R>, services: Layer.Layer<R>): Plugin<never> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** A fresh home, workspace and project directory. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-agent-presets-' })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(workspace, { recursive: true })

  const writeText = (file: string, text: string) => Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, text))
  return {
    home,
    workspace,
    project,
    /** Writes `<home>/agents/<id>.json`: a preset, or raw text for a broken file. */
    homePreset: (id: string, value: AgentPreset | string) =>
      writeText(path.join(home, 'agents', `${id}.json`), typeof value === 'string' ? value : JSON.stringify(value)),
    projectPreset: (id: string, value: AgentPreset) => writeText(path.join(project, '.notrecode', 'agents', `${id}.json`), JSON.stringify(value)),
    exists: (file: string) => fs.exists(file),
  }
})

export interface SessionOptions {
  readonly home: string
  readonly workspace: string
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly agentLoop?: AgentLoopSettings
  /** The presets built-in's config; `false` leaves the plugin out (a profile without presets). */
  readonly presets?: AgentPresetsOptions | false
  /** Overrides where the file layers are (a project and its trust); default: `runtime.info`. */
  readonly locations?: PresetLocations
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /** Boot only these built-ins and what they require; default: every built-in, whose modules a first boot loads. */
  readonly onlyBuiltins?: ReadonlyArray<string>
}

/** One process on `home`: the local runtime with models (scripted), tools-core, instructions, the agent loop, config and presets. */
export const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Runtime>) => {
  const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(options.workspace), ShellJobs.layer))
  const locations = options.locations
  const configured = options.presets === false ? undefined : (options.presets ?? {})
  // The real entry's shape (id, config Schema, thread setting), with the test's presets and file locations passed in.
  const entry = builtinPlugins.find(candidate => candidate.id === 'agent-presets')
  if (entry === undefined) throw new Error('the runtime ships the agent-presets built-in: this harness reads its entry')
  const { manifest, threadSettings } = entry
  if (manifest === undefined || threadSettings === undefined) throw new Error('the agent-presets entry declares its manifest and thread setting')
  const presets =
    configured === undefined
      ? []
      : [
          builtin({
            id: entry.id,
            description: entry.description,
            enabledByDefault: entry.enabledByDefault,
            config: AgentPresetsOptions,
            threadSettings,
            manifest,
            plugins: config => [agentPresetsPlugin({ ...configured, ...config }, locations === undefined ? {} : { locations: Effect.succeed(locations) })],
          }),
        ]
  const extra = [
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: options.turns })],
    }),
    builtin({ id: 'tools', description: 'File and shell tools.', enabledByDefault: true, config: NoConfig, plugins: () => [tools] }),
    builtin({
      id: 'instructions',
      description: 'AGENTS.md discovery.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [instructionsPlugin({ globalRoots: [], home: options.home })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      plugins: () => [agentLoopPlugin({ memory: { enabled: false }, ...options.agentLoop })],
    }),
    ...presets,
  ]
  const runtime = local({
    project: options.workspace,
    pluginLoad: 'off',
    ...(options.onlyBuiltins === undefined ? {} : { onlyBuiltins: options.onlyBuiltins }),
    // NOTREui and the workstream each add their own paragraph to every thread's instructions; these tests read a prompt
    // that holds only what they put in it.
    builtins: distribution => withConfigBuiltin([...distribution.filter(entry => !['agent-presets', 'notreui', 'workstream'].includes(entry.id)), ...extra]),
    plugins: options.plugins ?? [],
  })
  // HOME is the same scratch home, so a test that enables Claude Code files never reads the real ~/.claude.
  const environment = Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home, HOME: options.home } })),
  )
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

export const startThread = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsCreate, { title: 'task' })
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] })

    return thread.id
  })

const fixtureGate = defineOperation({
  id: 'fixture.gate',
  kind: 'query',
  description: 'Signals that it was reached, then waits until the test releases it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ released: Schema.Boolean }),
})

/** `fixture.gate`: a tool call the test holds open while it changes the thread's preset. */
export const gatePlugin = (gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-gate',
    version: '1.0.0',
    operations: [fixtureGate],
    setup: Effect.succeed([
      contribute(fixtureGate).impl({
        name: 'gate',
        run: () => Effect.as(Effect.andThen(Deferred.succeed(gates.reached, undefined), Deferred.await(gates.release)), { released: true }),
      }),
    ]),
  })

const settledStates: ReadonlyArray<RunState> = ['completed', 'failed', 'cancelled', 'waitingApproval', 'paused']

/** Waits on the run journal (not on time) until the run completes, fails, is cancelled or parks. */
export const settled = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const event = yield* kernel.stream(runsWatch, { runId }).pipe(
      Stream.map(entry => entry.event),
      Stream.filter((event): event is Extract<RunEventBody, { _tag: 'Lifecycle' }> => event._tag === 'Lifecycle' && settledStates.includes(event.state)),
      Stream.runHead,
    )

    return Option.getOrThrow(event)
  })
