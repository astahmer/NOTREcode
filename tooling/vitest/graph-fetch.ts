/**
 * A worker's first use of a module brings that module's whole static import graph with it.
 *
 * Vitest answers one module per exchange with its main process, and a module's imports are only known once it arrived, so
 * a deep graph is fetched level by level while the worker sits idle. It prepares a graph ahead for its VM pools only, and
 * no walk of a test file can see the plugins a boot imports by a computed URL. The first boot in a worker fetches about
 * 1,000 modules that way.
 *
 * This asks for the graph of each module the worker misses, with the two methods Vitest's own worker uses for the same
 * purpose (`prewarmModuleGraph`, `fetchWarmModules`). Modules missed in the same tick share one question. Every module
 * still goes through Vitest's transform, its cache and its module graph: only the number of exchanges changes. A setup or
 * test file itself always comes from the main process. When the main process refuses the question (a Vitest without these
 * methods), the worker stops asking and fetches as Vitest does; `test/graph-fetch.test.ts` fails then.
 */

/** Vitest's answer to one module request, as far as this reads it: a stored module names its file. */
interface FetchedModule {
  readonly file?: string | null
  readonly cached?: boolean
  /** The address the worker registers the module under. */
  readonly url?: string
}

type FetchModule = (
  id: string,
  importer: string | undefined,
  environment: string,
  options?: { readonly cached?: boolean },
  carrier?: Readonly<Record<string, string>>,
) => Promise<FetchedModule>

interface WorkerRpc {
  readonly fetch: FetchModule
  readonly prewarmModuleGraph: (environment: string, files: ReadonlyArray<string>) => Promise<void>
  readonly fetchWarmModules: (environment: string, files: ReadonlyArray<string>) => Promise<Readonly<Record<string, FetchedModule>>>
}

interface GraphQuestion {
  readonly files: Set<string>
  readonly answered: Promise<void>
}

interface GraphFetch {
  /** What the main process already sent, by the id a module is imported with, one map per Vite environment. */
  readonly known: Map<string, Map<string, FetchedModule>>
  readonly open: Map<string, GraphQuestion>
  readonly wrapped: WeakSet<object>
  /** Modules answered without an exchange, and the questions asked. */
  readonly counts: { answered: number; asked: number }
  refused: boolean
}

declare global {
  /** Vitest's worker state; its module runner reads the RPC from it at every fetch. */
  var __vitest_worker__:
    | {
        rpc: WorkerRpc
        readonly config: { readonly root: string; readonly setupFiles: ReadonlyArray<string> }
        readonly evaluatedModules: { readonly getModuleByUrl: (url: string) => object | undefined }
      }
    | undefined
  // One per worker: Vitest evaluates this file again before each test file, and the modules outlive the file.
  var __notrecode_graph_fetch__: GraphFetch | undefined
}

const graphFetch: GraphFetch = (globalThis.__notrecode_graph_fetch__ ??= {
  known: new Map(),
  open: new Map(),
  wrapped: new WeakSet(),
  counts: { answered: 0, asked: 0 },
  refused: false,
})

/** Taken before any test file runs: a test that fakes its timers would never see the question sent. */
const nextTurn = globalThis.setImmediate

const knownIn = (environment: string): Map<string, FetchedModule> => {
  const known = graphFetch.known.get(environment) ?? new Map<string, FetchedModule>()
  graphFetch.known.set(environment, known)
  return known
}

/** The question the modules missed in this tick share. A failure leaves them to Vitest's own fetches. */
const questionFor = (environment: string, rpc: WorkerRpc): GraphQuestion => {
  const open = graphFetch.open.get(environment)
  if (open !== undefined) return open
  const files = new Set<string>()
  const ask = async (): Promise<void> => {
    await new Promise<void>(resolve => nextTurn(resolve))
    graphFetch.open.delete(environment)
    graphFetch.counts.asked++
    await rpc.prewarmModuleGraph(environment, [...files])
    const known = knownIn(environment)
    for (const [id, module] of Object.entries(await rpc.fetchWarmModules(environment, [...files]))) if (!known.has(id)) known.set(id, module)
  }
  const question: GraphQuestion = { files, answered: ask().catch(() => void (graphFetch.refused = true)) }
  graphFetch.open.set(environment, question)
  return question
}

/**
 * A setup or test file under the address the worker asked for. The question loads every setup file by its path, and the main
 * process then names a file it had not met yet by that path. The worker looks a setup file up by the address it resolves to
 * when it evaluates the file again before each test file: registered under another one, the file runs once per worker and
 * its hooks are missing from every later test file.
 */
const asAsked = (id: string, fetched: FetchedModule): FetchedModule => (fetched.url === undefined || fetched.url === id ? fetched : { ...fetched, url: id })

const fetchGraph =
  (rpc: WorkerRpc): FetchModule =>
  async (id, importer, environment, options, carrier) => {
    const known = options?.cached === true ? undefined : knownIn(environment).get(id)
    // Without an importer it is a setup or test file: the main process answers those.
    if (known !== undefined && importer !== undefined) {
      graphFetch.counts.answered++
      return known
    }
    const answer = await rpc.fetch(id, importer, environment, options, carrier)
    const fetched = importer === undefined ? asAsked(id, answer) : answer
    if (known !== undefined || graphFetch.refused || fetched.cached !== true || typeof fetched.file !== 'string') return fetched
    const question = questionFor(environment, rpc)
    question.files.add(fetched.file)
    await question.answered
    return fetched
  }

const worker = globalThis.__vitest_worker__

if (worker !== undefined && !graphFetch.wrapped.has(worker.rpc)) {
  // Vitest's own RPC stays behind it and answers every other method.
  const rpc: WorkerRpc = Object.create(worker.rpc, { fetch: { value: fetchGraph(worker.rpc) } })
  worker.rpc = rpc
  graphFetch.wrapped.add(worker.rpc)
}
