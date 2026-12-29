import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin, type AgentLoopSettings } from '@notrecode/agent-loop'
import { makeApprovalIssuer } from '@notrecode/kernel/approval'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { layer } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, local, type Runtime } from '@notrecode/runtime'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { approvalsPlugin, type ApprovalsOptions, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Ref, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { SqlClient } from 'effect/sql'
import type { CodemodeSettings } from '../src/contracts.ts'
import { codemodePlugin, codemodeToolModePlugin } from '../src/plugin.ts'

/** Provides a plugin's setup with services the runtime does not offer (a spawner, a workspace, the shell job table). */
const withSetupServices = <Rest, A>(plugin: Plugin<Rest | A>, services: Layer.Layer<A>): Plugin<Rest> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

export const codemode = (settings: CodemodeSettings = {}) =>
  withSetupServices<SqlClient.SqlClient | Path.Path, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>(
    codemodePlugin(settings),
    NodeServices.layer,
  )

export const mathAdd = defineOperation({
  id: 'math.add',
  kind: 'query',
  description: 'Adds two numbers.',
  input: Schema.Struct({ a: Schema.Finite, b: Schema.Finite }),
  output: Schema.Struct({ sum: Schema.Finite }),
})

class NoteMissing extends Schema.TaggedError<NoteMissing>()('NoteMissing', { name: Schema.String, hint: Schema.String }) {}

export const notesGet = defineOperation({
  id: 'notes.get',
  kind: 'query',
  description: 'Reads a note by name.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ name: Schema.String, text: Schema.String }),
  error: NoteMissing,
})

export const ledgerBump = defineOperation({
  id: 'ledger.bump',
  kind: 'mutation',
  description: 'Counts calls that really ran.',
  input: Schema.Struct({}),
  output: Schema.Struct({ count: Schema.Int }),
})

const ledgerRecord = defineOperation({
  id: 'ledger.record',
  kind: 'mutation',
  description: 'Records who ran it; agents need approval.',
  input: Schema.Struct({ note: Schema.String }),
  output: Schema.Struct({ participant: Schema.String, note: Schema.String }),
})

export const ticker = defineOperation({
  id: 'ticker.watch',
  kind: 'subscription',
  description: 'A stream, which code mode cannot call.',
  input: Schema.Struct({}),
  output: Schema.Struct({ tick: Schema.Int }),
})

export interface Ledger {
  readonly bumps: Ref.Ref<number>
  readonly records: Ref.Ref<ReadonlyArray<string>>
}

export const makeLedger = Effect.all({ bumps: Ref.make(0), records: Ref.make<ReadonlyArray<string>>([]) })

/** Test operations: two queries, a counting mutation and a mutation agents must get approved. */
export const fixtures = (ledger: Ledger) =>
  definePlugin({
    id: 'fixtures',
    version: '1.0.0',
    operations: [mathAdd, notesGet, ledgerBump, ledgerRecord, ticker],
    setup: Effect.succeed([
      contribute(mathAdd).impl({ name: 'add', run: input => Effect.succeed({ sum: input.a + input.b }) }),
      contribute(notesGet).impl({
        name: 'get',
        run: input =>
          input.name === 'todo'
            ? Effect.succeed({ name: 'todo', text: 'write tests' })
            : Effect.fail(new NoteMissing({ name: input.name, hint: 'Use notes.get with name "todo".' })),
      }),
      contribute(ledgerBump).impl({
        name: 'bump',
        run: () =>
          Effect.map(
            Ref.updateAndGet(ledger.bumps, count => count + 1),
            count => ({ count }),
          ),
      }),
      contribute(ledgerRecord).admit({
        name: 'agents-ask',
        guard: () =>
          Effect.map(Effect.service(CurrentInvocation), invocation =>
            invocation.participant.kind === 'agent' ? Verdict.ask('agents ask before ledger.record') : Verdict.allow,
          ),
      }),
      contribute(ledgerRecord).impl({
        name: 'record',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            yield* Ref.update(ledger.records, records => [...records, invocation.participant.id])

            return { participant: invocation.participant.id, note: input.note }
          }),
      }),
    ]),
  })

/** An operation whose answer has a type far longer than a search spells out beside a better match. */
export const mathReport = defineOperation({
  id: 'math.report',
  kind: 'query',
  description: 'Reports on numbers. Long.',
  input: Schema.Struct({}),
  output: Schema.Struct(Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`measuredColumnNumber${index}`, Schema.String]))),
})

/** Marks these operations as exposed, as the MCP plugin does for a whole installation. */
const exposing = (operations: ReadonlyArray<string>) =>
  definePlugin({
    id: 'exposing',
    version: '1.0.0',
    operations: [toolsExposed],
    setup: Effect.succeed([
      contribute(toolsExposed).impl({ name: 'marked', run: () => Effect.succeed(operations.map(operation => ({ _tag: 'Tool' as const, operation }))) }),
    ]),
  })

/** A bare kernel with code mode, the fixtures and an in-memory SQLite journal. */
/** The test is the composition root: it approves as the human, and code mode resumes with grants from the same issuer. */
export const approvals = makeApprovalIssuer()

export const kernelLayer = (options: {
  readonly ledger: Ledger
  readonly settings?: CodemodeSettings
  readonly exposed?: ReadonlyArray<string>
  readonly extra?: Plugin
}) =>
  layer(
    [
      codemode(options.settings),
      fixtures(options.ledger),
      ...(options.exposed === undefined ? [] : [exposing(options.exposed)]),
      ...(options.extra === undefined ? [] : [options.extra]),
    ],
    {
      approvalIssuer: approvals,
      approvalIssuers: ['codemode'],
    },
  ).pipe(Layer.provide(Layer.mergeAll(SqlitePlatform.node({ filename: ':memory:' }), NodeServices.layer)), Layer.orDie)

/** A fresh installation home and workspace directory. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codemode-' })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })

  return {
    root,
    home,
    workspace,
    write: (name: string, text: string) => fs.writeFileString(path.join(workspace, name), text),
    read: (name: string) => fs.readFileString(path.join(workspace, name)),
  }
})

const NoConfig = Schema.Struct({})

export interface SessionOptions {
  readonly home: string
  readonly workspace: string
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly agentLoop: AgentLoopSettings
  readonly codemode: CodemodeSettings
  /** `false` boots without the codemode entry, as an installation that turned the plugin off: the before of a default. */
  readonly codemodeEnabled?: boolean
  readonly approvals?: ApprovalsOptions
}

/** One process lifetime on `home`: the local runtime with scripted models, tools-core, the agent loop and code mode. */
export const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Runtime>) => {
  const tools = withSetupServices<never, Workspace | ShellJobs | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>(
    toolsCorePlugin(),
    Layer.mergeAll(NodeServices.layer, Workspace.layer(options.workspace), ShellJobs.layer),
  )
  const extra = [
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: options.turns })],
    }),
    builtin({
      id: 'tools',
      description: 'File and shell tools.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => (options.approvals === undefined ? [tools] : [tools, approvalsPlugin(options.approvals)]),
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [agentLoopPlugin(options.agentLoop)],
    }),
    builtin({
      id: 'codemode',
      description: 'Code mode.',
      enabledByDefault: options.codemodeEnabled ?? true,
      config: NoConfig,
      plugins: () => [codemode(options.codemode), codemodeToolModePlugin(options.codemode)],
    }),
  ]
  const runtime = local({ project: options.workspace, pluginLoad: 'off', builtins: distribution => [...distribution, ...extra] })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}
