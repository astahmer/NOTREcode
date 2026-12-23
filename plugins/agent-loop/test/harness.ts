import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { instructionsPlugin } from '@notrecode/instructions'
import { memoryPlugin, type MemoryOptions } from '@notrecode/memory'
import { modelsInvoke } from '@notrecode/models/contracts'
import { modelsConfig, modelsPlugin, type ModelsSettings, offlineModels, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { builtin, local, type Runtime, type RuntimeServices, distributionBuiltins } from '@notrecode/runtime'
import { type RunEventBody, runsWatch, type RunState } from '@notrecode/runs'
import { approvalsPlugin, type ApprovalsOptions, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { fsEdit } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schema, Stream } from 'effect'
import { AgentLoopSettings, agentLoopPlugin, ThreadSettings } from '../src/index.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/** Their plugin modules load here, before a test's clock starts: else the first case of a worker pays for all of them. */
await Effect.runPromise(
  Effect.forEach(
    builtinPlugins.filter(entry => entry.enabledByDefault || entry.people === true),
    entry => entry.resolve({}),
    { discard: true },
  ),
)

const NoConfig = Schema.Struct({})

/** Provides a plugin's setup with services the runtime does not offer (tools-core needs a workspace, a spawner and the job table). */
const withSetupServices = <R>(plugin: Plugin<R>, services: Layer.Layer<R>): Plugin<never> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** A fresh installation home that shares, and a workspace directory. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-agent-loop-' })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })
  // The home shares (multiplayer M34: a fresh one is solo): these tests share threads with guests and move queued
  // messages into a thread's shared composer draft. A test that writes its own config.json replaces it.
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify({ sharing: true })}\n`)

  return {
    home,
    workspace,
    file: (name: string) => path.join(workspace, name),
    write: (name: string, text: string) => fs.writeFileString(path.join(workspace, name), text),
    read: (name: string) => fs.readFileString(path.join(workspace, name)),
    exists: (name: string) => fs.exists(path.join(workspace, name)),
  }
})

export interface SessionOptions {
  readonly home: string
  readonly workspace: string
  readonly turns: ReadonlyArray<ScriptedStep>
  /** Loads only the offline demo instead of the scripted provider: a fresh install, where no model is usable. */
  readonly offlineOnly?: boolean
  readonly agentLoop?: AgentLoopSettings
  /** Loads tools-core's approval guards with these options; omitted means no approval guards. */
  readonly approvals?: ApprovalsOptions
  /** Loads the memory plugin (notes, search and the prompt digest). */
  readonly memory?: MemoryOptions | false
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /** Loads the config built-in (`config.set`), so thread settings such as `agent-loop.mode` can be written. */
  readonly config?: boolean
  /** Built-in ids left out of the profile (`['mcp']`: no `tools.exposed`, as a profile without the MCP plugin). */
  readonly without?: ReadonlyArray<string>
  /** Model providers loaded instead of the scripted one, with `models.*` settings (a fallback chain). */
  readonly models?: { readonly providers: ReadonlyArray<Plugin<RuntimeServices>>; readonly settings: ModelsSettings }
}

/**
 * One process lifetime on `home`: the local runtime profile with the built-ins plus models (scripted provider),
 * tools-core, instructions and the agent loop, extended through `ProfileOptions.builtins`.
 */
export const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Runtime>) => {
  const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(options.workspace), ShellJobs.layer))
  const extra = [
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () =>
        options.models === undefined
          ? [modelsPlugin(), options.offlineOnly === true ? offlineModels() : scriptedModels({ turns: options.turns })]
          : [withSetupServices(modelsPlugin(), Layer.orDie(modelsConfig(options.models.settings))), ...options.models.providers],
    }),
    builtin({
      id: 'tools',
      description: 'File and shell tools.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => (options.approvals === undefined ? [tools] : [tools, approvalsPlugin(options.approvals)]),
    }),
    builtin({
      id: 'instructions',
      description: 'AGENTS.md discovery.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [instructionsPlugin({ globalRoots: [], home: options.home })],
    }),
    builtin({
      id: 'memory',
      description: 'Durable notes and the prompt digest.',
      enabledByDefault: options.memory !== undefined && options.memory !== false,
      config: NoConfig,
      plugins: () => [memoryPlugin(typeof options.memory === 'object' ? options.memory : {})],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      threadOnlySettings: ThreadSettings.threadOnlyFields,
      plugins: () => [agentLoopPlugin(options.agentLoop)],
    }),
  ]
  // NOTREui adds its own paragraph to every thread's instructions; these tests read a prompt that holds only what they put in it.
  const base = [...builtinPlugins, ...extra].filter(entry => entry.id !== 'notreui' && !(options.without ?? []).includes(entry.id))
  const builtins = options.config === true ? withConfigBuiltin(base) : base
  const runtime = local({ project: null, pluginLoad: 'off', builtins: () => builtins, plugins: options.plugins ?? [] })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const fixtureWait = defineOperation({
  id: 'fixture.wait',
  kind: 'query',
  description: 'Waits until the test releases it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ waited: Schema.Boolean }),
})

const fixtureBig = defineOperation({
  id: 'fixture.big',
  kind: 'query',
  description: 'Returns a large text.',
  input: Schema.Struct({ size: Schema.Int }),
  output: Schema.Struct({ text: Schema.String }),
})

/**
 * A turn that streams one line, calls `fixture.wait` and streams the answer: with `fixtureTools` it parks on the gate
 * until the test releases it. Shared so a second process on the same home runs the same script (`attach-worker.ts`).
 */
export const gatedTurn = {
  turns: [{ text: ['before the gate '], toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['after the gate'] }],
  agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: ['fixture.wait'], approvalMode: 'inherit' as const }] },
}

/** Tools a test controls: `fixture.wait` signals `reached` and blocks until `release`; `fixture.big` returns `size` characters. */
export const fixtureTools = (gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-tools',
    version: '1.0.0',
    operations: [fixtureWait, fixtureBig],
    setup: Effect.succeed([
      contribute(fixtureWait).impl({
        name: 'gate',
        run: () => Effect.as(Effect.andThen(Deferred.succeed(gates.reached, undefined), Deferred.await(gates.release)), { waited: true }),
      }),
      contribute(fixtureBig).impl({ name: 'fill', run: input => Effect.succeed({ text: 'x'.repeat(input.size) }) }),
    ]),
  })

const fixtureRecord = defineOperation({
  id: 'fixture.record',
  kind: 'mutation',
  description: 'Records the participant that called it.',
  input: Schema.Struct({ note: Schema.String, count: Schema.Int }),
  output: Schema.Struct({ participant: Schema.String, kind: Schema.String, onBehalfOf: Schema.optionalKey(Schema.String) }),
})
export type RecordedCall = typeof fixtureRecord.output.Type

/**
 * `fixture.record` asks when an agent calls it (a human is allowed, as tools-core's guards do) and records who really
 * ran the implementation, so a test can tell an agent-provenance call from one run as the approver.
 */
export const fixtureApproval = (calls: Ref.Ref<ReadonlyArray<RecordedCall>>) =>
  definePlugin({
    id: 'fixture-approval',
    version: '1.0.0',
    operations: [fixtureRecord],
    setup: Effect.succeed([
      contribute(fixtureRecord).admit({
        name: 'agents-ask',
        guard: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation =>
            invocation.participant.kind === 'agent' ? Verdict.ask(`agent ${invocation.participant.id} asks before fixture.record`) : Verdict.allow,
          ),
      }),
      contribute(fixtureRecord).impl({
        name: 'record',
        run: () =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const onBehalfOf = invocation.participant.onBehalfOf
            const call: RecordedCall =
              onBehalfOf === undefined
                ? { participant: invocation.participant.id, kind: invocation.participant.kind }
                : { participant: invocation.participant.id, kind: invocation.participant.kind, onBehalfOf: onBehalfOf.id }
            yield* Ref.update(calls, previous => [...previous, call])

            return call
          }),
      }),
    ]),
  })

/**
 * Holds the `holdOnCall`-th model call (1-based) after its text: it signals `reached` and never finishes, as a stuck
 * or slow provider would. Same id and version with or without a hold, so a restart keeps the run's pinned plan.
 */
export const modelHold = (options: { readonly holdOnCall?: number; readonly reached: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-model-hold',
    version: '1.0.0',
    setup: Effect.sync(() => {
      let calls = 0
      return [
        contribute(modelsInvoke).around({
          name: 'hold',
          wrap: next => request => {
            calls++
            if (calls !== options.holdOnCall) return next(request)
            return Stream.concat(
              next(request).pipe(Stream.filter(part => part._tag !== 'Finish')),
              Stream.fromEffect(Deferred.succeed(options.reached, undefined)).pipe(Stream.drain, Stream.concat(Stream.never)),
            )
          },
        }),
      ]
    }),
  })

/** Counts fs.edit calls that really ran (not replayed), across sessions when the same Ref is passed. */
export const countEdits = (counter: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture-count',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(fsEdit).observe({ name: 'count', tap: event => (event._tag === 'Started' ? Ref.update(counter, count => count + 1) : Effect.void) }),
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
