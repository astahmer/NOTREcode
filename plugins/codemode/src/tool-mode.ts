import { toolNameOf } from '@notrecode/agent-loop/tool-name'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type ModelRequest, modelsInvoke, type ToolSpec } from '@notrecode/models/contracts'
import { Effect, Option, Stream } from 'effect'
import { agentIdOf } from './allowlist.ts'
import { codeApi, type CodemodeBackend, codeRun, type ToolMode } from './contracts.ts'
import { declarationsCache } from './declarations.ts'

const runTool = toolNameOf(codeRun.id)
const apiTool = toolNameOf(codeApi.id)

/** Marks a system prompt that already carries the API, so a fallback re-entering `models.invoke` does not add it twice. */
const marker = '# Code mode'

/** Said when the agent defers tools: the declarations are its core, `api.tools.search` finds the rest. */
const deferredNote =
  'Tools not declared here are found with `api.tools.search({ query })`; call a match as `api.<namespace>.<name>(input)` by its id (`backlog.list` → `api.backlog.list`), and read its input schema first with `api.tools.describe({ operations: [id] })`.'

/** The language a program is written in: psychoscript takes plain JavaScript, so the declarations are a reference only. */
const languageOf = (backend: CodemodeBackend) =>
  backend === 'psychoscript' ? 'plain JavaScript function (no type annotations: the declarations below are only a reference)' : 'TypeScript function'

const codemodePrompt = (declarations: string, options: { readonly deferred?: boolean; readonly backend: CodemodeBackend }) =>
  [
    marker,
    '',
    `Work through \`${runTool}\`: write the body of an async ${languageOf(options.backend)} that calls \`api.<namespace>.<name>(input)\` as declared below. One program can make many calls: loop, branch, run independent calls with \`Promise.all\`, and filter or aggregate in code so only what you need comes back. \`return\` the result (JSON); \`console.log\` output comes back too, bounded. A failed call throws \`OperationError\` (\`tag\`, \`operationId\`, \`data\` with the hint); catch it to carry on. The program runs in a sandbox: no imports, timers, files, network or processes except through \`api\`. Every call keeps your permissions; a call that needs approval pauses the program until the person answers, and calls that already completed are not repeated when it resumes.`,
    ...(options.deferred === true ? ['', deferredNote] : []),
    '',
    '```ts',
    declarations.trimEnd(),
    '```',
  ].join('\n')

/**
 * `hybrid`: plain tools stay the default way to work, and `codemode_run` takes the batches. No declarations: the evals
 * showed the typed API in every step's prompt is what made code mode cost more, and each tool's own schema is already
 * the input of its `api` call.
 */
const hybridPrompt = (options: { readonly deferred: boolean; readonly backend: CodemodeBackend }) =>
  [
    `${marker} (hybrid)`,
    '',
    `Use your tools as usual. When you would make more than 5 independent reads or queries (read many files, total data across files, read every match of a search), make one \`${runTool}\` call instead: write the body of an async ${languageOf(options.backend)} that calls each tool as \`api.<namespace>.<name>(input)\` (\`fs_read\` → \`api.fs.read\`) with the same input as the tool and gets the same result object back. Run independent calls with \`Promise.all\`, aggregate in code and \`return\` only what you need (JSON). A failed call throws \`OperationError\` (\`tag\`, \`data\` with the hint). Only batch independent reads or queries in \`${runTool}\`; never edit files inside \`${runTool}\`: every edit, and a few reads, stay plain tool calls.`,
    ...(options.deferred ? ['', deferredNote] : []),
  ].join('\n')

/** `codemode` with `searchInside`: names only; a program asks `search` for the declarations of what it needs. */
const searchPrompt = (options: { readonly offered: ReadonlyArray<string>; readonly backend: CodemodeBackend }) =>
  [
    `${marker} (search inside)`,
    '',
    `Work through \`${runTool}\`: write the body of an async ${options.backend === 'psychoscript' ? 'plain JavaScript function (no type annotations)' : 'TypeScript function'} that calls \`tools.<namespace>.<name>(input)\`. No tool is described here: first run \`return await search("a few words")\`, which answers the TypeScript declarations of the best matches, then call them; what you found once you need not search again. One program can make many calls: loop, branch, run independent calls with \`Promise.all\`, and \`return\` only the small JSON result you need. A failed call throws \`OperationError\` (\`tag\`, \`data\` with the hint). No imports, timers, files, network or processes except through \`tools\`. Every call keeps your permissions; one that needs approval pauses the program and it resumes without repeating finished calls.`,
    '',
    `Always there: ${options.offered.join(', ')}. More are found with \`search\`.`,
  ].join('\n')

const searchRunDescription =
  'Runs a short program in a sandbox. Inside it, `search("words")` answers the declarations of matching tools and `tools.<namespace>.<name>(input)` calls one. Loop, filter and aggregate in code and return only what you need. Runs only when the person asked for the work it performs.'

const hybridRunNote =
  ' Use it instead of more than 5 independent reads or queries: one program calls them all and returns only the aggregate. Never edit files inside it: edits stay plain tool calls.'

/**
 * The agent-loop integration: an `around` on `models.invoke` for agent participants that applies the agent's tool
 * mode to the request the loop built. `tools` removes `codemode_run`/`codemode_api`; `codemode` keeps only `codemode_run` and adds
 * the typed API of the other offered tools to the system prompt; `both` keeps every tool and adds the API; `hybrid`
 * keeps every tool and adds a short batching note instead of the API. An agent whose allowlist lacks `codemode.run` is left
 * unchanged in every mode.
 */
export const toolModeContribution = (settings: {
  readonly searchInside: boolean
  readonly toolMode: ToolMode
  readonly agents: Readonly<Record<string, ToolMode>>
  /** A thread's own tool mode (`codemode.toolMode` set with `config.set --thread`); it wins over the agent's and the default. */
  readonly threadMode?: ((thread: string) => Effect.Effect<Option.Option<ToolMode>, never, Kernel>) | undefined
  /** The sandbox backend `codemode.run` uses, which decides the language the prompt asks for. */
  readonly backend: CodemodeBackend
}) => {
  const declarations = declarationsCache()
  const warned = new Set<string>()

  const rewrite = (request: ModelRequest) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const agentId = agentIdOf(invocation.participant.id)
      const thread = invocation.scope.thread
      const threadMode = thread === undefined || settings.threadMode === undefined ? Option.none<ToolMode>() : yield* settings.threadMode(thread)
      const mode = Option.getOrElse(threadMode, () =>
        Object.hasOwn(settings.agents, agentId) ? (settings.agents[agentId] ?? settings.toolMode) : settings.toolMode,
      )
      const tools = request.tools ?? []
      const run = tools.find(tool => tool.name === runTool)
      const others = tools.filter(tool => tool.name !== runTool && tool.name !== apiTool)
      if (mode !== 'tools' && run === undefined && tools.length > 0 && !warned.has(agentId)) {
        warned.add(agentId)
        yield* Effect.logWarning(`agent ${agentId} is in ${mode} tool mode but its tools do not include codemode.run; add 'codemode.run' to the agent's tools`)
      }
      if (mode === 'tools' || run === undefined) return others.length === tools.length ? request : { ...request, tools: others }
      if (request.system?.includes(marker) === true) return request
      const names = new Set(others.map(tool => tool.name))
      const deferred = names.has(toolNameOf('tools.search'))
      if (mode === 'codemode' && settings.searchInside) {
        const kernel = yield* Kernel
        const offered = (yield* kernel.operations).filter(operation => names.has(toolNameOf(operation.id)) && operation.id !== 'tools.search')
        const system = [request.system, searchPrompt({ offered: offered.map(operation => operation.id).sort(), backend: settings.backend })]
          .filter(part => part !== undefined && part.length > 0)
          .join('\n\n---\n\n')
        return { ...request, system, tools: [{ ...run, description: searchRunDescription }] }
      }
      if (mode === 'hybrid') {
        const system = [request.system, hybridPrompt({ deferred, backend: settings.backend })]
          .filter(part => part !== undefined && part.length > 0)
          .join('\n\n---\n\n')
        return { ...request, system, tools: [...others, { ...run, description: `${run.description ?? ''}${hybridRunNote}` }] }
      }
      const kernel = yield* Kernel
      const operations = (yield* kernel.operations).filter(operation => names.has(toolNameOf(operation.id)))
      const api = declarations((yield* kernel.generation).id, operations)

      const system = [request.system, codemodePrompt(api.text, { deferred, backend: settings.backend })]
        .filter(part => part !== undefined && part.length > 0)
        .join('\n\n---\n\n')
      const offered: ReadonlyArray<ToolSpec> = mode === 'codemode' ? [run] : [...others, run]
      return { ...request, system, tools: offered }
    })

  return contribute(modelsInvoke).around({
    name: 'tool-mode',
    band: 'outermost',
    match: { participant: 'agent' },
    wrap: next => request => Stream.unwrap(Effect.map(rewrite(request), next)),
  })
}
