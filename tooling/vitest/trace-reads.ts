// oxlint-disable-next-line no-restricted-imports -- the trace wraps the Node fs module itself: no Effect service can observe another module's reads
import fs from 'node:fs'
// oxlint-disable-next-line no-restricted-imports -- `syncBuiltinESMExports` is how a wrapped CJS export reaches `import * as fs` callers
import { syncBuiltinESMExports } from 'node:module'
import { Predicate } from 'effect'
import { afterAll } from 'vitest'

/**
 * The inputs a unit test file reads without importing them, traced once on main's full run (owner, 2026-12-07: "an
 * unrecorded input gets recorded"). Vitest records the modules a file imports; this records, per test file, the
 * checkout files it read, the folders it listed and the paths it probed (exists, stat, access — including paths that
 * do not exist yet), the three ways a data file, an added file or a deleted one reaches a test. The selector
 * (`plugins/project-checks/src/test-select.ts`) answers an added, deleted or unrecorded path with the files that read,
 * listed or probed it, where it used to run the whole unit project.
 *
 * Loaded only when `NOTRECODE_TRACE_READS=1` (vitest.config.ts): main-check sets it for its recording run, and no other
 * run pays for it. Each worker wraps `node:fs` once; a call is charged to the test file the worker is running
 * (`__vitest_worker__.filepath`, which Vitest sets before a file's setup, collection and run), so the reads a file makes
 * while importing count too. Each file's trace is written after its last hook, sorted, with checkout-relative paths, to
 * `node_modules/.vitest/reads/<file>.json`; `tooling/land-shard/shard-unit.ts` merges them into `reads.json` beside
 * Vitest's own record. What it cannot see: a child process's reads, a worker thread's, and the main process's (config
 * and global setup, which the selector already treats as the toolchain).
 */

declare global {
  // Vitest's per-worker state: `filepath` is the test file the worker is running.
  var __vitest_worker__: { readonly filepath?: string | undefined } | undefined
  var __notrecode_trace_reads__: Map<string, Trace> | undefined
  var __notrecode_trace_reads_wrapped__: boolean | undefined
  // Set while another recorder (tooling/vitest/trace-coverage.ts) reads the modules a file loaded: those reads are the
  // recorder's, not the test's.
  var __notrecode_trace_reads_paused__: boolean | undefined
}

interface Trace {
  readonly read: Set<string>
  readonly listed: Set<string>
  readonly probed: Set<string>
}

type Kind = keyof Trace

// Vitest runs every worker in the checkout root, so the worker's cwd is the root and a relative path is read against it.
// Not `import.meta.url`: a DOM environment (happy-dom, jsdom) serves this module as `file:///tooling/…`, and 227 web files
// failed their traced run writing to `/node_modules/.vitest/reads` (2026-12-07).
const root = fs.realpathSync.native('.')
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

/** What a traced call names first: a path, a `file:` URL, a descriptor or a buffer (the last two are not traced). */
type Target = string | URL | number | Uint8Array | undefined

/** The checkout-relative path a call named, or `undefined` for a descriptor, a buffer, or a path outside the checkout. */
const relative = (target: Target) => {
  const text = Predicate.isString(target) ? target : target instanceof URL && target.protocol === 'file:' ? decodeURIComponent(target.pathname) : undefined
  if (text === undefined) return undefined
  const absolute = normalize(text.startsWith('/') ? text : `${root}/${text}`)
  if (absolute !== root && !absolute.startsWith(`${root}/`)) return undefined
  if (ignored.some(prefix => absolute.startsWith(prefix) || `${absolute}/` === prefix)) return undefined
  return absolute === root ? '.' : absolute.slice(root.length + 1)
}

const traces = (globalThis.__notrecode_trace_reads__ ??= new Map<string, Trace>())

const charge = (kind: Kind, target: Target) => {
  if (globalThis.__notrecode_trace_reads_paused__ === true) return
  const file = globalThis.__vitest_worker__?.filepath
  const path = relative(target)
  if (file === undefined || path === undefined) return
  const key = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file
  let trace = traces.get(key)
  if (trace === undefined) {
    trace = { read: new Set(), listed: new Set(), probed: new Set() }
    traces.set(key, trace)
  }
  trace[kind].add(path)
}

/** The same function, charging its first argument before every call; a Proxy keeps its properties (`.native`, …). */
const traced = <F extends (...args: Array<never>) => void>(kind: Kind, original: F): F =>
  new Proxy(original, {
    apply: (target, self, args: Array<Target>) => {
      charge(kind, args[0])
      // oxlint-disable-next-line antislop/no-reflect-apply -- a Proxy's apply trap forwards a call it cannot type
      return Reflect.apply(target, self, args)
    },
  })

const syncCalls = [
  ['readFileSync', 'read'],
  ['readFile', 'read'],
  ['createReadStream', 'read'],
  ['openSync', 'read'],
  ['open', 'read'],
  ['readdirSync', 'listed'],
  ['readdir', 'listed'],
  ['opendirSync', 'listed'],
  ['opendir', 'listed'],
  ['existsSync', 'probed'],
  ['statSync', 'probed'],
  ['stat', 'probed'],
  ['lstatSync', 'probed'],
  ['lstat', 'probed'],
  ['accessSync', 'probed'],
  ['access', 'probed'],
  ['realpathSync', 'probed'],
  ['realpath', 'probed'],
] as const
const promiseCalls = [
  ['readFile', 'read'],
  ['open', 'read'],
  ['readdir', 'listed'],
  ['opendir', 'listed'],
  ['stat', 'probed'],
  ['lstat', 'probed'],
  ['access', 'probed'],
  ['realpath', 'probed'],
] as const

const write = fs.writeFileSync
const mkdir = fs.mkdirSync
const directory = `${root}/node_modules/.vitest/reads`

// A worker loads this file once per test file: the wrap happens the first time only.
if (globalThis.__notrecode_trace_reads_wrapped__ !== true) {
  globalThis.__notrecode_trace_reads_wrapped__ = true
  for (const [name, kind] of syncCalls) Object.defineProperty(fs, name, { value: traced(kind, fs[name]), writable: true, configurable: true })
  for (const [name, kind] of promiseCalls)
    Object.defineProperty(fs.promises, name, { value: traced(kind, fs.promises[name]), writable: true, configurable: true })
  syncBuiltinESMExports()
}

afterAll(() => {
  const file = globalThis.__vitest_worker__?.filepath
  if (file === undefined) return
  const key = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file
  const trace = traces.get(key) ?? { read: new Set<string>(), listed: new Set<string>(), probed: new Set<string>() }
  traces.delete(key)
  const sorted = (paths: Set<string>) => [...paths].sort()
  mkdir(directory, { recursive: true })
  write(
    `${directory}/${key.replaceAll('/', '__')}.json`,
    `${JSON.stringify({ file: key, read: sorted(trace.read), listed: sorted(trace.listed), probed: sorted(trace.probed) })}\n`,
  )
})
