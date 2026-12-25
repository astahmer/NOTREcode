// oxlint-disable-next-line no-restricted-imports -- the trace wraps the Node fs module itself: no Effect service can observe another module's reads
import fs from 'node:fs'
// oxlint-disable-next-line no-restricted-imports -- `syncBuiltinESMExports` is how a wrapped CJS export reaches `import * as fs` callers
import { createRequire, syncBuiltinESMExports } from 'node:module'
// oxlint-disable-next-line no-restricted-imports -- wrapped, never called: a child's reads are invisible here, so a file that starts one over this checkout says so
import childProcess from 'node:child_process'
// oxlint-disable-next-line no-restricted-imports -- same: a worker thread has its own fs module this trace never wrapped
import workerThreads from 'node:worker_threads'
import { Predicate } from 'effect'
import { afterAll, vi } from 'vitest'
import { FsCalls, type CallKind, type ReadKind, type Target } from '../gate-cache/fs-calls.ts'

/**
 * The inputs a unit test file reads without importing them, traced once on main's full run (owner, 2026-12-07: "an
 * unrecorded input gets recorded"). Vitest records the modules a file imports; this records, per test file, the
 * checkout files it read, the folders it listed and the paths it probed (exists, stat, access — including paths that
 * do not exist yet), the three ways a data file, an added file or a deleted one reaches a test. The selector
 * (`plugins/project-checks/src/test-select.ts`) answers an added, deleted or unrecorded path with the files that read,
 * listed or probed it, where it used to run the whole unit project.
 *
 * A file the test copied, linked or moved counts as read, and so does everything below such a folder: what is read at the
 * new path is this checkout's content. What cannot be followed (a huge folder, a link inside a copied one, a call
 * `fs-calls.ts` has no row for) marks the file `spawned`, as a child over this checkout does.
 *
 * What a module kept from an earlier file of the worker is an input too: this checkout's modules are dropped after each
 * file, so the next one reads again, and an installed package's reads count for every later file.
 *
 * Loaded only when `NOTRECODE_TRACE_READS=1` (vitest.config.ts): main-check sets it for its recording run, and no other
 * run pays for it. Each worker wraps `node:fs` once; a call is charged to the test file the worker is running
 * (`__vitest_worker__.filepath`, which Vitest sets before a file's setup, collection and run), so the reads a file makes
 * while importing count too. Each file's trace is written after its last hook, sorted, with checkout-relative paths, to
 * `node_modules/.vitest/reads/<file>.json`; `tooling/land-shard/shard-unit.ts` merges them into `reads.json` beside
 * Vitest's own record. What it cannot see: a child process's reads, a worker thread's, a native addon's (a bundler), and the main process's (config
 * and global setup, which the selector already treats as the toolchain).
 */

declare global {
  // Vitest's per-worker state: `filepath` is the test file the worker is running.
  var __vitest_worker__:
    | {
        readonly filepath?: string | undefined
        readonly config?: { readonly setupFiles?: ReadonlyArray<string> } | undefined
        readonly evaluatedModules?: {
          /** `promise` is set while a module is loaded: `vi.resetModules()` clears it. */
          readonly fileToModulesMap: Map<string, Set<{ readonly id: string; readonly imports: Set<string>; readonly promise?: Promise<object> | undefined }>>
          getModuleById(id: string): { readonly file: string | null } | undefined
        }
      }
    | undefined
  var __notrecode_trace_reads__: Map<string, Trace> | undefined
  var __notrecode_trace_reads_wrapped__: boolean | undefined
  var __notrecode_trace_packages__: Trace | undefined
  /** The file whose trace this worker wrote last: a hook that runs after the recorder's own may still start a child. */
  var __notrecode_trace_written__: { readonly key: string; readonly target: string } | undefined
  /** Every native addon this worker loaded: one dropped from `require.cache` is still there. */
  var __notrecode_trace_addons__: Set<string> | undefined
  /** The worker's variables before its first test file set any. */
  var __notrecode_trace_env__: NodeJS.ProcessEnv | undefined
  // `processState` (packages/kernel/src/process-state.ts): what our modules keep across a fresh copy of themselves.
  var __notrecodeProcessState: Map<string, unknown> | undefined
  // Node's own functions, kept from before the wrap: this file is loaded once per test file, the wrap happens once.
  var __notrecode_trace_fs__: typeof fs | undefined
  // Set while another recorder (tooling/vitest/trace-coverage.ts) reads the modules a file loaded: those reads are the
  // recorder's, not the test's.
  var __notrecode_trace_reads_paused__: boolean | undefined
}

interface Trace {
  readonly read: Set<string>
  readonly listed: Set<string>
  /** The listed folders a call walked to the bottom (`recursive: true`): it saw every name below, not only the folder's own. */
  readonly walked: Set<string>
  readonly probed: Set<string>
  /** `<kind> <absolute path>` for what it read or listed outside the checkout and did not make itself: nothing in a pass's key speaks for it. */
  readonly outside: Set<string>
  /** What it only asked about there, with the answer it got: that much a key can hold. */
  readonly asked: Map<string, string>
  /** What it made outside the checkout: such a folder, and all below it, is the file's own. */
  readonly made: Set<string>
  /** A child process or a worker thread that names this checkout, or a native addon that may read files: nothing here sees what it reads. */
  spawned: boolean
  /**
   * It started any child but a host probe (`hostProbes`), named or not: what the child inherits or is told out of sight may
   * lead it here, so no pass is stored (`tooling/cache/run-unit.ts`). With `told`, this checkout's path handed on where a
   * child could find it, it counts as `spawned`.
   */
  started: boolean
  told: boolean
}

// Vitest runs every worker in the checkout root, so the worker's cwd is the root and a relative path is read against it.
// Not `import.meta.url`: a DOM environment (happy-dom, jsdom) serves this module as `file:///tooling/…`, and 227 web files
// failed their traced run writing to `/node_modules/.vitest/reads` (2026-12-07).
const native = (globalThis.__notrecode_trace_fs__ ??= { ...fs })
const root = native.realpathSync.native('.')
const ignored = [`${root}/node_modules/`, `${root}/.git/`, `${root}/.jj/`]

/** `a/./b/../c` → `a/c`, for a path that is already absolute. */
const normalize = (path: string) => {
  const parts: Array<string> = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

const absoluteOf = (target: Target) => {
  const text = FsCalls.spelled(target)
  return text === undefined ? undefined : normalize(text.startsWith('/') ? text : `${root}/${text}`)
}
const inCheckout = (absolute: string) => absolute === root || absolute.startsWith(`${root}/`)

/** The checkout-relative path a call named, or `undefined` for a descriptor or a path outside the checkout. */
const relative = (target: Target) => {
  const absolute = absoluteOf(target)
  if (absolute === undefined || !inCheckout(absolute)) return undefined
  if (ignored.some(prefix => absolute.startsWith(prefix) || `${absolute}/` === prefix)) return undefined
  return absolute === root ? '.' : absolute.slice(root.length + 1)
}

const empty = (): Trace => ({
  read: new Set(),
  listed: new Set(),
  walked: new Set(),
  probed: new Set(),
  outside: new Set(),
  asked: new Map(),
  made: new Set(),
  spawned: false,
  started: false,
  told: false,
})

/** Two answers about one path are no answer a key can hold. */
const ask = (trace: Trace, path: string, state: string) => {
  if ((trace.asked.get(path) ?? state) !== state) trace.outside.add(`asked twice about ${path}`)
  trace.asked.set(path, state)
}

/** What `from` saw, `into` depends on too. */
const inherit = (into: Trace, from: Trace) => {
  for (const kind of ['read', 'listed', 'walked', 'probed', 'outside', 'made'] as const) for (const path of from[kind]) into[kind].add(path)
  for (const [path, state] of from.asked) ask(into, path, state)
  for (const flag of ['spawned', 'started', 'told'] as const) into[flag] ||= from[flag]
}

/**
 * What installed packages read in this worker. Files share their worker's modules (`isolate: false`), and one that keeps
 * a result hands it to a later file, which then reads nothing. This checkout's modules are dropped after each traced file
 * (`forget`), so the next one makes its own reads; a package stays loaded, so every later file depends on its reads too.
 */
const packages = (globalThis.__notrecode_trace_packages__ ??= empty())

/** Packages that read what their caller names and keep none of it: without them every Effect read would count for all. */
const passesOn = /\/node_modules\/(?:effect|@effect|vitest|@vitest)\//u

/** Whether an installed package makes the call itself. */
const fromPackage = () => {
  const caller = (new Error('trace').stack ?? '')
    .split('\n')
    .slice(1)
    .find(line => line.includes('/') && !line.includes('node:') && !line.includes('/tooling/vitest/trace-reads.ts'))
  // Below the root only: a checkout that itself lies in a `node_modules` (a test's fixture) is no package.
  return caller !== undefined && caller.replaceAll(root, '').includes('/node_modules/') && !passesOn.test(caller)
}

const traces = (globalThis.__notrecode_trace_reads__ ??= new Map<string, Trace>())

const traceFor = (key: string) => {
  const known = traces.get(key)
  if (known !== undefined) return known
  const trace = empty()
  inherit(trace, packages)
  // Left by a file that ended without its last hook (every test skipped, a failed import): its modules are still loaded.
  for (const left of traces.values()) inherit(trace, left)
  traces.set(key, trace)
  return trace
}

/**
 * Empties the page's custom elements. A worker keeps one happy-dom page for all its files, and a tag stays with the first
 * class defined for it: beside fresh modules it would hand the next file elements of the dropped copy of that class. The
 * registry has no public way back, so its own maps (symbol keys, `CustomElementRegistry.js`) are cleared.
 */
const forgetElements = () => {
  const registry: object | undefined = globalThis.customElements
  if (registry === undefined) return
  for (const held of Object.getOwnPropertySymbols(registry).map(key => Object.getOwnPropertyDescriptor(registry, key)?.value))
    if (held instanceof Map) held.clear()
}

/** Drops this checkout's modules and what they keep, so the worker's next file reads for itself what it depends on. */
const forget = () => {
  traces.clear()
  globalThis.__notrecodeProcessState = undefined
  forgetElements()
  vi.resetModules()
}

/** Whether nothing is at a path. One that cannot be asked about counts as there. */
const gone = (path: string) => {
  try {
    return native.statSync(path, { throwIfNoEntry: false }) === undefined
  } catch {
    return false
  }
}

/**
 * Takes an earlier test file's own scratch modules out of the module graph Vitest records a file's inputs from.
 * `vi.resetModules()` drops what a module gave and keeps whom it imported, so a loader that did `import(path)` for one test
 * file names that path for every later file that uses the loader, and none of them keeps a pass. Only a link between two
 * dropped modules goes, and only to a file outside the checkout that is no longer there: a file that loads it itself links
 * it again, and one still there may be anybody's.
 */
const forgetScratch = () => {
  const graph = globalThis.__vitest_worker__?.evaluatedModules
  if (graph === undefined) return
  const scratch = new Set<string>()
  for (const [file, nodes] of graph.fileToModulesMap)
    if (
      file.startsWith('/') &&
      !file.startsWith(`${root}/`) &&
      !file.includes('/node_modules/') &&
      [...nodes].every(node => node.promise === undefined) &&
      gone(file)
    )
      for (const node of nodes) scratch.add(node.id)
  if (scratch.size === 0) return
  for (const nodes of graph.fileToModulesMap.values())
    for (const node of nodes) if (node.promise === undefined) for (const id of scratch) node.imports.delete(id)
}

/** The checkout files a test file loaded, its setup files included; `undefined` when Vitest's module graph is not there. */
const loadedBy = (file: string): ReadonlySet<string> | undefined => {
  const graph = globalThis.__vitest_worker__?.evaluatedModules
  if (graph === undefined || !graph.fileToModulesMap.has(file)) return undefined
  const seen = new Set([file, ...(globalThis.__vitest_worker__?.config?.setupFiles ?? [])])
  for (const each of seen)
    for (const node of graph.fileToModulesMap.get(each) ?? [])
      for (const id of node.imports) {
        const loaded = graph.getModuleById(id)?.file
        if (Predicate.isString(loaded)) seen.add(loaded)
      }
  return seen
}

const keyOf = (file: string) => (file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file)

/** After the running file's trace is written, a child or an addon changes that trace: whether it did. The next file has no part in it. */
const amended = (key: string, spawned: boolean) => {
  const written = globalThis.__notrecode_trace_written__
  if (written?.key !== key) return false
  const trace: object = JSON.parse(native.readFileSync(written.target, 'utf8'))
  native.writeFileSync(written.target, `${JSON.stringify({ ...trace, unseen: true, ...(spawned ? { spawned, ran: undefined } : {}) })}\n`)
  return true
}

/** Marks the running test file, and every later one of the worker when an installed package did it. */
const mark = (flag: 'spawned' | 'started' | 'told') => {
  const file = globalThis.__vitest_worker__?.filepath
  if (file === undefined || globalThis.__notrecode_trace_reads_paused__ === true) return
  const key = keyOf(file)
  if (flag === 'told' || !amended(key, flag === 'spawned')) traceFor(key)[flag] = true
  if (!packages[flag] && fromPackage()) packages[flag] = true
}

const above = (path: string) => path.slice(0, Math.max(1, path.lastIndexOf('/')))

const isOwn = (trace: Trace, path: string) => {
  for (let at = path; at !== '/'; at = above(at)) if (trace.made.has(at)) return true
  return false
}

/** Notes a path outside the checkout as the running file's own, under the name it was given and its real one. */
const own = (trace: Trace, path: string) => {
  const folder = realOf(above(path))
  const names = [path, ...(folder === undefined ? [] : [`${folder === '/' ? '' : folder}${path.slice(path.lastIndexOf('/'))}`])]
  for (const name of names) trace.made.add(name)
  if (fromPackage()) for (const name of names) packages.made.add(name)
}

/** The trace of the running test file, if a call counts for one. */
const running = () => {
  const file = globalThis.__vitest_worker__?.filepath
  return file === undefined || globalThis.__notrecode_trace_reads_paused__ === true ? undefined : traceFor(keyOf(file))
}

/** A call is about to make something at a path outside the checkout: the file's own from the first missing folder on, unless it is there already. */
const makes = (target: Target) => {
  const trace = running()
  const path = absoluteOf(target)
  if (trace === undefined || path === undefined || inCheckout(path) || isOwn(trace, path) || !gone(path)) return
  let first = path
  while (above(first) !== '/' && gone(above(first))) first = above(first)
  own(trace, first)
}

/** The real path of one whose last names may not be there. */
const realBelow = (path: string): string => realOf(path) ?? (path === '/' ? path : normalize(`${realBelow(above(path))}${path.slice(path.lastIndexOf('/'))}`))

/** What a call that only asks learns at a path. The cache spells it the same way (`tooling/cache/outside.ts`). */
const stateOutside = (path: string) => {
  const answer = <A>(give: () => A) => {
    try {
      return give()
    } catch {
      return undefined
    }
  }
  // As whole numbers, like the cache's own look: without `bigint` Node rounds the milliseconds up where that one cuts them off.
  const found = answer(() => native.statSync(path, { bigint: true }))
  const there = found === undefined ? 'absent' : found.isDirectory() ? 'folder' : `file ${found.mode} ${found.size} ${found.mtime.getTime()}`
  const link = answer(() => native.readlinkSync(path))
  return link === undefined ? there : `-> ${link} ${there}`
}

/** Whether a path is the worker's temporary folder or on the way to it: each run gets one, under a name of its own. */
const leadsToTemporary = (path: string) => {
  const given = normalize(startedWith.TMPDIR || startedWith.TMP || startedWith.TEMP || '/tmp')
  return [given, realOf(given) ?? given].some(folder => path === '/' || `${folder}/`.startsWith(`${path}/`))
}

/** A path outside the checkout by its text: another spelling of a checkout path counts as that one, the file's own scratch and an installed package not at all. */
const chargeOutside = (kind: ReadKind | 'walked', target: Target) => {
  const trace = running()
  const path = absoluteOf(target)
  if (trace === undefined || path === undefined || inCheckout(path) || isOwn(trace, path)) return
  const real = realBelow(path)
  if (inCheckout(real)) return charge(kind, real)
  if (isOwn(trace, real) || isInstalled(real)) return
  const state = stateOutside(path)
  if (kind === 'probed' || state === 'absent') {
    if (leadsToTemporary(path) && state.endsWith('folder')) return
    ask(trace, path, state)
    if (packages.asked.get(path) !== state && fromPackage()) ask(packages, path, state)
    return
  }
  const seen = `${kind} ${path}`
  trace.outside.add(seen)
  if (!packages.outside.has(seen) && fromPackage()) packages.outside.add(seen)
}

const charge = (kind: ReadKind | 'walked', target: Target) => {
  if (globalThis.__notrecode_trace_reads_paused__ === true) return
  const file = globalThis.__vitest_worker__?.filepath
  const path = relative(target)
  if (path === undefined) return chargeOutside(kind, target)
  if (file === undefined) return
  traceFor(keyOf(file))[kind].add(path)
  if (!packages[kind].has(path) && fromPackage()) packages[kind].add(path)
}

/** A relative path that climbs out of a folder and down into this checkout holds its name, not its path. */
const climbs = new RegExp(`\\.\\./(?:[^"\\s]*/)?${RegExp.escape(root.slice(root.lastIndexOf('/') + 1))}(?![\\w-])`, 'u')
const holdsRoot = (text: string) => text.includes(root) || climbs.test(text)

const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array

/**
 * Whether any of these values holds this checkout's path, as text or as bytes (a child's `input` too); one JSON cannot
 * write (a cycle, a stream) counts as holding it.
 */
const namesRoot = (values: ReadonlyArray<unknown>) => {
  const inside = values.flatMap(value => (Predicate.isObject(value) && !isBytes(value) ? Object.values(value) : [value]))
  try {
    return (
      holdsRoot(JSON.stringify(values.filter(value => !isBytes(value)))) || inside.filter(isBytes).some(bytes => holdsRoot(new TextDecoder().decode(bytes)))
    )
  } catch {
    return true
  }
}

const startedWith = (globalThis.__notrecode_trace_env__ ??= { ...process.env })

/**
 * The variables a child gets that this worker did not start with: what every child inherits says nothing about this one. A
 * child given none inherits the worker's, with whatever a test set there.
 */
const ownVariables = (env: NodeJS.ProcessEnv | undefined) => Object.entries(env ?? process.env).filter(([name, value]) => startedWith[name] !== value)

/** The options of a `child_process` call: its one argument that is neither a text, a list nor a URL. */
const optionsOf = (args: ReadonlyArray<unknown>) =>
  args.find(
    (arg): arg is { readonly cwd?: unknown; readonly env?: NodeJS.ProcessEnv; readonly shell?: unknown } =>
      Predicate.isObject(arg) && !Array.isArray(arg) && !(arg instanceof URL),
  )

/**
 * Whether a call's arguments (command, argv, a script's text, its options, the variables it adds) name this checkout. No
 * `cwd` means the worker's, the checkout: a `Worker` has none, so every one counts, whatever its `argv` or `workerData`.
 */
const overCheckout = (args: ReadonlyArray<unknown>) => {
  const options = optionsOf(args)
  const cwd = options?.cwd instanceof URL ? options.cwd.pathname : options?.cwd
  if (!Predicate.isString(cwd)) return true
  const folder = normalize(cwd.startsWith('/') ? cwd : `${root}/${cwd}`)
  // From a folder above, any relative path may lead back in; from `/`, only one that spells the whole way.
  if (folder !== '/' && (`${folder}/`.startsWith(`${root}/`) || root.startsWith(`${folder}/`))) return true
  if (folder === '/' && namesRoot(args.flat().map(arg => (Predicate.isString(arg) ? `/${arg}` : arg)))) return true
  return namesRoot(args.map(arg => (arg === options ? { ...options, env: ownVariables(options?.env) } : arg)))
}

const redefined = <F>(value: F) => ({ value, writable: true, configurable: true })

/** The same function or class, calling `before` with its arguments first and `after` with what it returned. `shell` stands in for one a Proxy may not change. */
const watched = <F extends object, R = never>(original: F, before: (args: ReadonlyArray<never>) => void, after?: (result: R) => void, shell?: () => void): F =>
  // SAFETY: a shell is only ever called, and every call is answered by `original`.
  new Proxy((shell ?? original) as F, {
    apply: (_target, self, args: Array<never>) => {
      before(args)
      // oxlint-disable-next-line antislop/no-reflect-apply -- a Proxy's apply trap forwards a call it cannot type
      const result: R = Reflect.apply(original as never, self, args)
      after?.(result)
      return result
    },
    construct: (_target, args: Array<never>, self) => {
      before(args)
      return Reflect.construct(original as never, args, self)
    },
  })

const tells = (args: ReadonlyArray<unknown>) => {
  if (namesRoot(args.filter(arg => !Predicate.isFunction(arg)))) mark('told')
}

const hearing = <O extends object>(holder: O | null | undefined, names: ReadonlyArray<keyof O>) => {
  for (const name of holder === null || holder === undefined ? [] : names) {
    const original = holder?.[name]
    if (holder && Predicate.isFunction(original)) Object.defineProperty(holder, name, redefined(watched(original, tells)))
  }
}

/** What a child is told after it started: text on its input, or a message. A call that waits for its child returns none. */
const listening = (child: childProcess.ChildProcess | childProcess.SpawnSyncReturns<string> | Uint8Array | string | undefined) => {
  if (!(child instanceof childProcess.ChildProcess)) return
  hearing(child.stdin, ['write', 'end'])
  hearing(child, ['send'])
}

/** What a turn asks about the host: these read no file of a checkout and run none of its code, wherever they start. */
const hostProbes = new Set(['df', 'hostname', 'ps', 'uname'])
/** What keeps the host awake while a turn runs. Both also run a command they are given. */
const sleepInhibitors = new Set(['caffeinate', 'systemd-inhibit'])
/** The wait keep-awake puts under `systemd-inhibit`, held to this text by `keep-awake.test.ts`; another one only makes a file rerun more. */
const keepAwakeWait = 'sh -c while kill -0 "$1" 2>/dev/null; do sleep 2; done notrecode'

/** Whether an inhibitor's arguments make it wait for a process and run nothing else: it then looks for no path it was told. */
const onlyWaits = ([, argv]: ReadonlyArray<unknown>) => {
  if (!Array.isArray(argv) || !argv.every(Predicate.isString)) return false
  const command = argv.findIndex((word, at) => !word.startsWith('-') && argv[at - 1] !== '-w')

  return command === -1 || argv.slice(command, -1).join(' ') === keepAwakeWait
}

/** Where a host keeps its own programs; `''` is a bare name, looked up in the PATH this worker started with. */
const systemFolders = new Set(['', '/bin/', '/sbin/', '/usr/bin/', '/usr/sbin/'])

/** Whether a call starts one of the host's own programs and nothing else: no command line, no file or PATH of a test's. */
const startsHostProgram = (args: ReadonlyArray<unknown>, names: ReadonlySet<string>) => {
  const [command] = args
  if (!Predicate.isString(command)) return false
  const name = command.lastIndexOf('/') + 1
  if (!names.has(command.slice(name)) || !systemFolders.has(command.slice(0, name))) return false
  const options = optionsOf(args)
  const searched = (options?.env ?? process.env).PATH

  return (options?.shell ?? false) === false && (searched === undefined || searched === startedWith.PATH)
}

const starts = (args: ReadonlyArray<unknown>) => {
  if (startsHostProgram(args, hostProbes)) return
  if (overCheckout(args)) mark('spawned')
  else if (!startsHostProgram(args, sleepInhibitors) || !onlyWaits(args)) mark('started')
}

/**
 * Node's own start of a child, which every call that does not wait for its child ends in: also one of a function taken
 * before the wrap (`cluster`, a package loaded earlier). It gets the program, its argv from `argv[0]` on, and `NAME=value` pairs.
 */
const startsBelow = ([options]: ReadonlyArray<{
  readonly file?: string
  readonly args?: ReadonlyArray<string>
  readonly envPairs?: ReadonlyArray<string>
}>) => {
  const pairs = (options?.envPairs ?? []).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const)
  const args = [options?.file, (options?.args ?? []).slice(1), { env: Object.fromEntries(pairs) }]
  if (startsHostProgram(args, hostProbes) || (startsHostProgram(args, sleepInhibitors) && onlyWaits(args))) return
  mark('started')
}
const promisified: unique symbol = Symbol.for('nodejs.util.promisify.custom')

/**
 * A `child_process` function that marks the running test file. `promisify` takes a version of its own from `exec` and
 * `execFile`, which calls past the wrap and which a Proxy of them may not replace: hence the shell.
 */
const spawning = <F extends object>(original: F): F => {
  const wrapped = watched(original, starts, listening, () => undefined)
  if (Predicate.hasProperty(original, promisified) && Predicate.isFunction(original[promisified])) {
    const promise = watched(original[promisified], starts, (result: Promise<string> & { readonly child?: childProcess.ChildProcess }) =>
      listening(result.child),
    )
    Object.defineProperty(wrapped, promisified, { value: promise })
  }
  return wrapped
}

/** More files than this below one taken folder is no fixture: the whole tree is the honest input. */
const mostTaken = 2000

const realOf = (path: string) => {
  try {
    return native.realpathSync.native(path)
  } catch {
    return undefined
  }
}

/** Where this checkout's packages lie: its own folder, and the one its links lead to when another checkout installed them. */
const installed = [realOf(`${root}/node_modules/.pnpm`), realOf(`${root}/node_modules/vitest`)?.replace(/(?<=\/node_modules\/\.pnpm)\/.*$/u, '')].filter(
  folder => folder?.endsWith('/node_modules/.pnpm') === true,
)
/** An installed package never changes under one lockfile, which is in every key. */
const isInstalled = (real: string) => installed.some(folder => `${real}/`.startsWith(`${folder}/`))

/** Charges a copied, linked or moved path: its content, or that of every file below it, can be read elsewhere from now on. */
const take = (name: string, args: ReadonlyArray<Target>) => {
  const source = FsCalls.takenFrom({ name, args, cwd: root, realFolder: path => realOf(path) ?? path })
  if (source === undefined || globalThis.__notrecode_trace_reads_paused__ === true) return
  const real = realOf(source)
  if (real === undefined) return charge('probed', source)
  if (isInstalled(real)) return
  if (real === root || real === '/' || root.startsWith(`${real}/`)) return mark('spawned')
  const path = [normalize(source), real].find(candidate => relative(candidate) !== undefined)
  if (path === undefined) {
    if (`${real}/`.startsWith(`${root}/`)) mark('spawned')
    else chargeOutside('read', source)
    return
  }
  // A program started through a link finds its neighbours by their real path.
  if (name.startsWith('symlink')) mark('told')
  if (native.statSync(real).isFile()) return charge('read', path)
  const folders = [path]
  let files = 0
  for (const folder of folders) {
    charge('listed', folder)
    for (const entry of native.readdirSync(folder, { withFileTypes: true })) {
      const below = `${folder}/${entry.name}`
      if (entry.isDirectory()) folders.push(below)
      else if (entry.isFile()) charge('read', below)
      else return mark('spawned')
      files += 1
      if (files > mostTaken) return mark('spawned')
    }
  }
}

const reads = (kind: string | number | undefined) =>
  kind === undefined || kind === 'r' || kind === 'rs' || kind === 'sr' || (Predicate.isNumber(kind) && (kind & 3) === 0)

/** What one call of `fs` (or of `fs.promises`, whose `open` hands out writes no wrap here sees) means for the running file. */
const noting = (name: string, kind: CallKind, promised: boolean) => (args: ReadonlyArray<Target>) => {
  const [first, second] = args
  if (kind === 'quiet') {
    if (/^(?:mkdir|createWriteStream)(?:Sync)?$/u.test(name)) makes(first)
    return
  }
  if (kind === 'taken') {
    take(name, args)
    return makes(second)
  }
  if (kind === 'written') {
    makes(first)
    if (namesRoot([second].flat())) mark('told')
    return
  }
  if (kind === 'unknown') {
    if (relative(first) !== undefined || namesRoot(args)) mark('spawned')
    else chargeOutside('read', first)
    return
  }
  if (kind === 'matched') {
    const cwd = Predicate.hasProperty(second, 'cwd') && (Predicate.isString(second.cwd) || second.cwd instanceof URL) ? FsCalls.spelled(second.cwd) : undefined
    for (const pattern of [first].flat()) {
      const fixed = FsCalls.fixedPart(String(pattern))
      const folder = fixed.startsWith('/') || cwd === undefined ? fixed : `${cwd}/${fixed}`
      charge('listed', folder)
      // The pattern was held against every path below, not only the folder's own names.
      charge('walked', folder)
    }
    return
  }
  if (promised && name === 'open' && !(second instanceof URL) && !(second instanceof Uint8Array) && !reads(second)) mark('told')
  if (name.startsWith('open') && (Predicate.isString(second) || Predicate.isNumber(second)) && !reads(second)) makes(first)
  charge(kind, first)
  // `readdir` and `opendir` both take `recursive`: such a call saw everything below the folder.
  if (kind === 'listed' && Predicate.hasProperty(second, 'recursive') && Boolean(second.recursive)) charge('walked', first)
}

type Made = string | Uint8Array | { readonly path: string } | undefined

/** `mkdtemp` in its three forms: the name of the folder is only known once it is made. */
const namingFolder = <F extends object>(original: F): F => {
  const keep = (trace: Trace | undefined, made: Made) => {
    const path = absoluteOf(Predicate.isObject(made) && 'path' in made ? made.path : made)
    if (trace !== undefined && path !== undefined) own(trace, path)
  }
  return new Proxy(original, {
    // SAFETY: the arguments go to the function they were meant for.
    apply: (target, self, args: Array<never>) => {
      const trace = running()
      const last: ((error: Error | null, made: Made) => void) | undefined = args.at(-1)
      const handed = Predicate.isFunction(last)
        ? [
            ...args.slice(0, -1),
            (error: Error | null, made: Made) => {
              keep(trace, made)
              last(error, made)
            },
          ]
        : args
      // oxlint-disable-next-line antislop/no-reflect-apply -- a Proxy's apply trap forwards a call it cannot type
      const result: Made | Promise<Made> = Reflect.apply(target as never, self, handed)
      if (!(result instanceof Promise)) {
        keep(trace, result)
        return result
      }
      return result.then(made => {
        keep(trace, made)
        return made
      })
    },
  })
}

/** Wraps every function of `fs` or `fs.promises` in place, and the `native` form two of them carry. */
const wrap = <M extends object>(module: M, promised: boolean) => {
  for (const { name, kind } of FsCalls.kindsOf(Object.keys(module))) {
    // SAFETY: `name` is one of this object's own keys.
    const original = module[name as keyof M]
    if (!Predicate.isFunction(original)) continue
    const before = noting(name, kind, promised)
    const wrapped = name.startsWith('mkdtemp') ? namingFolder(original) : watched(original, before)
    const inner = Predicate.hasProperty(original, 'native') && Predicate.isFunction(original.native) ? watched(original.native, before) : undefined
    // SAFETY: the trap is asked for keys of its target, and one it lacks reads as undefined.
    const outer = inner === undefined ? wrapped : new Proxy(wrapped, { get: (target, key) => (key === 'native' ? inner : target[key as keyof typeof target]) })
    Object.defineProperty(module, name, redefined(outer))
  }
}

/** Given text its caller read through `node:fs`: it opens no file itself. */
const parsesText = /\/@?oxc-parser\//u
/** Vite and what it loads: the cache asks which test files use them (`tooling/cache/run-unit.ts`), since they stay loaded for all. */
const bundles = /\/(?:@rolldown|@oxc-resolver|lightningcss[^/]*|fsevents)\//u
/** Every addon from the call that loads it on, whatever `require.cache` says afterwards. */
const loadedAddons = (globalThis.__notrecode_trace_addons__ ??= new Set())
/** The native addons this worker holds: each reads past every call wrapped here, and stays loaded for the worker's later files. */
const addons = () => {
  const cached = Object.keys(createRequire(`${root}/package.json`).cache).filter(path => path.endsWith('.node'))
  const held = [...new Set([...cached, ...loadedAddons])].filter(path => !parsesText.test(path))
  const bundlers = held.filter(path => bundles.test(path)).length
  return { bundlers, unknown: held.length - bundlers }
}
const before = addons()

const directory = `${root}/node_modules/.vitest/reads`

globalThis.__notrecode_trace_written__ = undefined

// Before this file loads anything, and not in `forget`: Vitest reads the graph for the last file after its last hook.
forgetScratch()

// A worker loads this file once per test file: the wrap happens the first time only.
if (globalThis.__notrecode_trace_reads_wrapped__ !== true) {
  globalThis.__notrecode_trace_reads_wrapped__ = true
  wrap(fs, false)
  wrap(fs.promises, true)
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const)
    Object.defineProperty(childProcess, name, redefined(spawning(childProcess[name])))
  // Not in Node's types: the method is internal, and `ChildProcess` documents only what a started child has.
  const below: { readonly prototype: { spawn?: unknown } } = childProcess.ChildProcess as never
  if (Predicate.isFunction(below.prototype.spawn)) Object.defineProperty(below.prototype, 'spawn', redefined(watched(below.prototype.spawn, startsBelow)))
  Object.defineProperty(workerThreads, 'Worker', redefined(watched(workerThreads.Worker, starts)))
  const loads = ([, path]: ReadonlyArray<string>) => {
    const file = globalThis.__vitest_worker__?.filepath
    if (path === undefined) return
    loadedAddons.add(path)
    if (file !== undefined && !parsesText.test(path)) amended(keyOf(file), true)
  }
  Object.defineProperty(process, 'dlopen', redefined(watched(process.dlopen, loads)))
  syncBuiltinESMExports()
}

afterAll(() => {
  const file = globalThis.__vitest_worker__?.filepath
  if (file === undefined) return
  const key = keyOf(file)
  const trace = traceFor(key)
  const held = addons()
  // Nobody checked what an unknown addon reads, so it counts for every file from here on, whichever loaded it.
  if (held.unknown > 0 || held.bundlers > before.bundlers) trace.spawned = true
  // A child found by a path it was handed in a file, a link or its input reads what no call here names.
  if (trace.told && trace.started) trace.spawned = true
  const sorted = (paths: Set<string>) => [...paths].sort()
  // Vitest's record names every module the file could load, a lazy `import()` it never reached included. A child process
  // loads out of sight, so a file that starts one names none and keeps the whole list. Node's own modules have no path.
  const loaded = trace.spawned ? undefined : loadedBy(file)
  const ran = loaded === undefined ? undefined : [...loaded].flatMap(module => (module.startsWith('/') ? (relative(module) ?? []) : [])).sort()
  native.mkdirSync(directory, { recursive: true })
  const target = `${directory}/${key.replaceAll('/', '__')}.json`
  native.writeFileSync(
    target,
    `${JSON.stringify({ file: key, read: sorted(trace.read), listed: sorted(trace.listed), walked: sorted(trace.walked), probed: sorted(trace.probed), outside: sorted(trace.outside), asked: Object.fromEntries([...trace.asked].sort(([one], [other]) => (one < other ? -1 : 1))), spawned: trace.spawned, unseen: trace.spawned || trace.started, addons: held.bundlers > 0, ran })}\n`,
  )
  globalThis.__notrecode_trace_written__ = { key, target }
  forget()
})
