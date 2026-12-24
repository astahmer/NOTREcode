import { toolNameOf } from '@notrecode/agent-loop/tool-name'
import { agentContext } from '@notrecode/agent-loop/context'
import { agentTools } from '@notrecode/agent-loop/contracts'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { isUnaryOperation } from '@notrecode/kernel/operation-kind'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { mcpServersList } from '@notrecode/mcp/contracts/servers'
import { memoryList } from '@notrecode/memory/contracts'
import { skillsList } from '@notrecode/skills/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import {
  type ToolkitContext,
  type ToolkitGap,
  type ToolkitMcpServer,
  type ToolkitMemory,
  type ToolkitPart,
  type ToolkitPlugin,
  type ToolkitReport,
  type ToolkitSkill,
  type ToolkitTool,
  ToolkitUnavailable,
  type ToolOffer,
  type ToolSource,
} from './contracts.ts'
import { ToolkitFilter } from './filter.ts'

/**
 * `toolkit.describe`: every read goes through the kernel to the plugin that owns it (`agent.tools`, `agent.context`,
 * `skills.list`, `mcp.servers.list`, `memory.list`, `plugins.list`, `tools.exposed`), so the panel shows what those
 * plugins answer and nothing this plugin guessed. A part whose plugin is off is `null` with a gap that names the way
 * back; only the tool set itself is required, because without an agent loop there is no agent to describe.
 */

/** The fields every notrecode error carries, read once at this boundary: a failure becomes a sentence and a next step. */
const Explained = Schema.Struct({ message: Schema.String, hint: Schema.optionalKey(Schema.String) })

const Tagged = Schema.Struct({ _tag: Schema.String })

/** An error's own sentence, else its tag in one; its own hint, else ours. */
const explain = (error: unknown, hint: string): { readonly message: string; readonly hint: string } => {
  const tag = Option.match(Schema.decodeUnknownOption(Tagged)(error), { onNone: () => 'an unknown error', onSome: tagged => tagged._tag })
  return Option.match(Schema.decodeUnknownOption(Explained)(error), {
    onNone: () => ({ message: `${tag}: the thread or agent could not be read.`, hint }),
    onSome: explained => ({
      message: explained.message === '' ? `${tag}: the thread or agent could not be read.` : explained.message,
      hint: explained.hint === undefined || explained.hint === '' ? hint : explained.hint,
    }),
  })
}

/**
 * The fields of `plugins.list` this read draws, decoded here: the plugin manager depends on the runtime, which carries
 * this plugin, so it is called by id (`invokeEncoded`) rather than through its package.
 */
const InstalledPlugins = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    version: Schema.NullOr(Schema.String),
    status: Schema.Literals(['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending']),
    exposes: Schema.Array(Schema.String),
  }),
)

const installedPlugins = Kernel.pipe(
  Effect.flatMap(kernel => kernel.invokeEncoded('plugins.list', {})),
  Effect.flatMap(Schema.decodeUnknownEffect(InstalledPlugins)),
)

const registered = (operationId: string) =>
  Kernel.pipe(
    Effect.flatMap(kernel => Effect.option(kernel.operation(operationId))),
    Effect.map(Option.isSome),
  )

const pluginOff = (part: ToolkitPart, plugin: string, what: string): ToolkitGap => ({
  part,
  message: `${what} are unknown because the ${plugin} plugin is off.`,
  hint: `Turn it on with \`notre plugins enable ${plugin}\` or in Settings › Plugins, then select Refresh.`,
})

const failed = (part: ToolkitPart, what: string, error: unknown): ToolkitGap => ({
  part,
  ...explain(error, `Select Refresh; if ${what} still do not load, \`notre doctor\` names the failing plugin.`),
})

interface PartRead<A> {
  readonly value: A | null
  readonly gap: ToolkitGap | null
}

/** One optional part: `null` and a gap when its plugin is off or its read fails, never a failure of the whole read. */
const part = <A, E, R>(options: {
  readonly part: ToolkitPart
  readonly operation: string
  readonly plugin: string
  readonly what: string
  readonly read: Effect.Effect<A, E, R>
}) =>
  registered(options.operation).pipe(
    Effect.flatMap(on =>
      on
        ? options.read.pipe(
            Effect.map((value): PartRead<A> => ({ value, gap: null })),
            Effect.catch(error => Effect.succeed<PartRead<A>>({ value: null, gap: failed(options.part, options.what, error) })),
          )
        : Effect.succeed<PartRead<A>>({ value: null, gap: pluginOff(options.part, options.plugin, options.what) }),
    ),
  )

/** `agent.tools` input for the request: no conditional spread, one literal per shape. */
const toolsInput = (request: DescribeRequest) => {
  if (request.threadId !== undefined && request.agent !== undefined) return { threadId: request.threadId, agent: request.agent, catalog: true }
  if (request.threadId !== undefined) return { threadId: request.threadId, catalog: true }
  if (request.agent !== undefined) return { agent: request.agent, catalog: true }
  return { catalog: true }
}

interface DescribeRequest {
  readonly threadId?: string | undefined
  readonly agent?: string | undefined
}

interface Exposed {
  readonly readOnly?: boolean | undefined
  readonly destructive?: boolean | undefined
}

/** What plugins declared about their tools (`exposeTools`): read-only mutations and destructive ones. Empty without MCP. */
const exposures = Effect.gen(function* () {
  if (!(yield* registered(toolsExposed.id))) return new Map<string, Exposed>()
  const kernel = yield* Kernel
  const entries = yield* kernel.invoke(toolsExposed, {}).pipe(Effect.orElseSucceed(() => []))

  return new Map(
    entries.flatMap(entry => (entry._tag === 'Tool' ? [[entry.operation, { readOnly: entry.readOnly, destructive: entry.destructive }] as const] : [])),
  )
})

const sourceOf = (input: { readonly operation: string; readonly owner: string | null; readonly mcp: ReadonlySet<string> }): ToolSource => {
  if (input.mcp.has(input.operation)) return 'mcp'
  if (input.owner === 'memory') return 'memory'
  return input.owner !== null && ToolkitFilter.nativeOwners.has(input.owner) ? 'native' : 'plugin'
}

interface ToolsRequest {
  readonly offers: ReadonlyArray<{ readonly operation: string; readonly offer: ToolOffer }>
  readonly servers: ReadonlyArray<{ readonly name: string; readonly operations: ReadonlyArray<string> }>
  readonly plugins: ReadonlyArray<{ readonly id: string; readonly name: string; readonly exposes: ReadonlyArray<string> }>
}

const describeTools = Effect.fn('toolkit tools describe')(function* (input: ToolsRequest) {
  const kernel = yield* Kernel
  const invocation = yield* CurrentInvocation
  const declared = yield* exposures
  const serverOf = new Map(input.servers.flatMap(server => server.operations.map(operation => [operation, server.name] as const)))
  // A plugin whose name is its id (`goals`) reads as a feature (`Goals`), as DSH named its owners.
  const pluginOf = new Map(
    input.plugins.flatMap(plugin =>
      plugin.exposes.map(operation => [operation, plugin.name === plugin.id ? ToolkitFilter.featureName(plugin.id) : plugin.name] as const),
    ),
  )
  const mcp = new Set(serverOf.keys())
  const rows = yield* Effect.forEach(input.offers, entry =>
    Effect.gen(function* () {
      const found = yield* Effect.option(kernel.operation(entry.operation))
      if (Option.isNone(found) || !isUnaryOperation(found.value)) return []
      const operation = found.value
      // The plan's winner is `<plugin>/<name>`: the plugin whose implementation this caller reaches today.
      const plan = yield* Effect.option(kernel.explain(operation, invocation))

      const owner = Option.getOrNull(Option.map(plan, explained => explained.impl.winner.split('/')[0] ?? null))
      const exposure = declared.get(operation.id)
      const kind = operation.kind === 'query' ? 'query' : 'mutation'
      const tool: ToolkitTool = {
        name: toolNameOf(operation.id),
        operation: operation.id,
        source: sourceOf({ operation: operation.id, owner, mcp }),
        owner,
        ownerName: serverOf.get(operation.id) ?? pluginOf.get(operation.id) ?? (owner === null ? null : ToolkitFilter.featureName(owner)),
        kind,
        readOnly: kind === 'query' || exposure?.readOnly === true,
        destructive: exposure?.destructive === true,
        offer: entry.offer,
        description: operation.description ?? '',
      }
      return [tool]
    }),
  )

  return rows.flat().sort((left, right) => left.name.localeCompare(right.name))
})

const contextOf = Effect.fn('toolkit context read')(function* (request: DescribeRequest & { readonly threadId: string }) {
  const kernel = yield* Kernel
  const report = yield* kernel.invoke(
    agentContext,
    // Only the figures: the prompt text would read the whole thread.
    { threadId: request.threadId, summary: true, ...(request.agent === undefined ? {} : { agent: request.agent }) },
  )

  const context: ToolkitContext = {
    agent: report.agent,
    model: report.model,
    instructions: report.instructions,
    sections: report.breakdown.map(entry => ({ section: entry.section, tokens: entry.tokens })),
    estimatedTokens: report.estimatedTokens,
    window: report.window.size,
  }
  return { context, digest: report.memory }
})

/** Notes this thread's next turn can draw from, counted by kind: personal and team ones, and its own project's. */
const notesByKind = Effect.fn('toolkit notes count')(function* (project: string | null) {
  const kernel = yield* Kernel
  const notes = yield* kernel.invoke(memoryList, { limit: 200 })

  const counts = new Map<string, number>()
  for (const note of notes)
    if (note.scope !== 'project' || (project !== null && note.project === project)) counts.set(note.kind, (counts.get(note.kind) ?? 0) + 1)
  return [...counts].map(([kind, count]) => ({ kind, count })).sort((left, right) => right.count - left.count || left.kind.localeCompare(right.kind))
})

export const describeToolkit = Effect.fn('toolkit describe')(function* (request: DescribeRequest) {
  const kernel = yield* Kernel
  yield* Effect.annotateCurrentSpan({ threadId: request.threadId ?? '' })
  if (!(yield* registered(agentTools.id)))
    return yield* new ToolkitUnavailable({
      message: 'No agent runs here: the agent-loop plugin is off, so no thread has an agent whose tools could be listed.',
      hint: 'Turn it on with `notre plugins enable agent-loop` or in Settings › Plugins, then select Refresh.',
    })
  const toolset = yield* kernel
    .invoke(agentTools, toolsInput(request))
    .pipe(
      Effect.mapError(
        error =>
          new ToolkitUnavailable(explain(error, 'Check the thread id with `notre threads list` and the agent with `notre agents list`, then select Refresh.')),
      ),
    )
  const always = toolset.alwaysLoaded.map(ref => ({ operation: ref.operationId, offer: 'always' as const }))
  const loaded = toolset.loaded.map(ref => ({ operation: ref.operationId, offer: 'loaded' as const }))
  const listed = new Set([...always, ...loaded].map(entry => entry.operation))
  const deferred = (toolset.catalog.operations ?? []).flatMap(operation => (listed.has(operation) ? [] : [{ operation, offer: 'deferred' as const }]))

  const threadId = request.threadId
  const [plugins, servers, skills, project] = yield* Effect.all(
    [
      part({ part: 'plugins', operation: 'plugins.list', plugin: 'plugin-manager', what: 'Plugins', read: installedPlugins }),
      part({ part: 'mcp', operation: mcpServersList.id, plugin: 'mcp', what: 'MCP servers', read: kernel.invoke(mcpServersList, {}) }),
      part({ part: 'skills', operation: skillsList.id, plugin: 'skills', what: 'Skills', read: kernel.invoke(skillsList, {}) }),
      threadId === undefined
        ? Effect.succeed(null)
        : kernel.invoke(threadsGet, { thread: threadId }).pipe(
            Effect.map(thread => thread.project),
            Effect.orElseSucceed(() => null),
          ),
    ],
    { concurrency: 'unbounded' },
  )
  const tools = yield* describeTools({ offers: [...always, ...loaded, ...deferred], servers: servers.value ?? [], plugins: plugins.value ?? [] })

  const noThread: PartRead<Effect.Success<ReturnType<typeof contextOf>>> = { value: null, gap: null }
  const context =
    threadId === undefined
      ? noThread
      : yield* part({
          part: 'context',
          operation: agentContext.id,
          plugin: 'agent-loop',
          what: 'The next turn’s instructions',
          read: contextOf({ ...request, threadId }),
        })
  const notes = yield* part({ part: 'memory', operation: memoryList.id, plugin: 'memory', what: 'Memory notes', read: notesByKind(project) })
  const memory: ToolkitMemory | null = notes.value === null ? null : { digest: context.value?.digest ?? null, byKind: notes.value }

  const report: ToolkitReport = {
    threadId: threadId ?? null,
    agent: toolset.agent,
    mode: toolset.mode,
    tools,
    plugins:
      plugins.value === null
        ? null
        : plugins.value.map((plugin): ToolkitPlugin => ({
            id: plugin.id,
            name: plugin.name,
            version: plugin.version,
            status: plugin.status,
            native: ToolkitFilter.nativeOwners.has(plugin.id),
            tools: tools.filter(tool => plugin.exposes.includes(tool.operation)).length,
          })),
    skills:
      skills.value === null
        ? null
        : skills.value.map((skill): ToolkitSkill => ({
            name: skill.name,
            description: skill.description,
            origin: skill.origin,
            pack: skill.pack,
            file: `${skill.path}/${skill.files[0] ?? 'SKILL.md'}`,
          })),
    mcp:
      servers.value === null
        ? null
        : servers.value.map((server): ToolkitMcpServer => ({
            name: server.name,
            transport: server.transport,
            state: server.state,
            error: server.error,
            tools: tools.filter(tool => server.operations.includes(tool.operation)).map(tool => tool.name),
          })),
    memory,
    context: context.value?.context ?? null,
    gaps: [plugins.gap, servers.gap, skills.gap, notes.gap, context.gap].filter(gap => gap !== null),
  }
  yield* Effect.annotateCurrentSpan({ tools: tools.length, gaps: report.gaps.length })

  return report
})
