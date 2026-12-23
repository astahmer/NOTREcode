// oxlint-disable-next-line no-restricted-imports -- the recorder writes beside Vitest's own record from inside a worker, where no Effect runtime runs
import fs from 'node:fs'
// oxlint-disable-next-line no-restricted-imports -- V8's precise coverage is only reachable through the inspector protocol
import inspector from 'node:inspector'
// oxlint-disable-next-line no-restricted-imports -- Node's own resolver names the module a workspace specifier loads, the way the run loaded it
import { createRequire } from 'node:module'
import { afterAll, type RunnerTask } from 'vitest'
import { type EntityTable, type FileCoverage, FunctionCarry, type FunctionEntry, type ModuleRecord } from '@notrecode/project-checks/function-carry'

/**
 * The function bodies each unit test file executed, per module it loaded (land's "covered function bodies": the selector
 * then drops a selected file whose observed skeleton and called functions an edit left byte for byte intact —
 * `plugins/project-checks/src/function-carry.ts`).
 *
 * Loaded only when `NOTRECODE_TRACE_COVERAGE=1` (vitest.config.ts), in a run that isolates test files (`--isolate`): with
 * one module graph per worker a file can call what another file's run built, and its observation would miss the
 * function that built it. A worker that does not isolate records nothing, so a missing observation keeps a file selected.
 *
 * Each worker starts V8's precise call-count coverage once; every test file resets it when this setup file runs (before
 * the file's own imports) and takes it in its last hook. V8 counts in the code Vite evaluated, so each executed function
 * is mapped back through the module's source map to the source the map carries, and found there by its span. A function
 * that maps nowhere makes its module **opaque** for that file: any edit to the module keeps the file selected.
 * Output: `node_modules/.vitest/coverage/<file>.json`, a `FileCoverage`: whether every test in the file passed, and per
 * module its text's hash with the observation, or `opaque`.
 */

declare global {
  var __vitest_worker__:
    | {
        readonly filepath?: string | undefined
        readonly config?: { readonly isolate?: boolean } | undefined
        readonly evaluatedModules?: {
          readonly fileToModulesMap: Map<string, Set<{ readonly id: string; readonly imports: Set<string> }>>
          getModuleById(id: string): { readonly file: string | null } | undefined
          getModuleSourceMapById(id: string): { readonly map: { readonly mappings: string; readonly sourcesContent?: ReadonlyArray<string | null> } } | null
        }
      }
    | undefined
  var __notrecode_coverage_session__: inspector.Session | undefined
  var __notrecode_coverage_tables__: Map<string, EntityTable | null> | undefined
  // Read by tooling/vitest/trace-reads.ts: while set, the reads this recorder makes are not charged to the test file.
  var __notrecode_trace_reads_paused__: boolean | undefined
}

interface Range {
  readonly startOffset: number
  readonly endOffset: number
  readonly count: number
}
interface ScriptCoverage {
  readonly scriptId: string
  readonly url: string
  readonly functions: ReadonlyArray<{ readonly functionName: string; readonly ranges: ReadonlyArray<Range> }>
}

const parser = await FunctionCarry.loadParser()

const root = fs.realpathSync.native('.')
const directory = `${root}/node_modules/.vitest/coverage`
const worker = globalThis.__vitest_worker__
const isolated = worker?.config?.isolate === true

/** The parameters of the protocol methods this sends. */
interface Params {
  readonly scriptId?: string
  readonly callCount?: boolean
  readonly detailed?: boolean
}

/** The inspector answers a session in its own thread synchronously; this turns that callback into a value. */
const post = <A>(session: inspector.Session, method: string, params: Params = {}): A | undefined => {
  let out: A | undefined
  session.post(method, params, (error, result) => {
    if (error !== null) return
    // SAFETY: each call site names the protocol method whose documented result shape `A` is.
    out = result as A
  })
  return out
}

const session = isolated
  ? (globalThis.__notrecode_coverage_session__ ??= (() => {
      const created = new inspector.Session()
      created.connect()
      post(created, 'Debugger.enable')
      post(created, 'Profiler.enable')
      post(created, 'Profiler.startPreciseCoverage', { callCount: true, detailed: false })
      return created
    })())
  : undefined

// This setup file runs before the test file's imports: what ran before belongs to the previous file.
if (session !== undefined) post(session, 'Profiler.takePreciseCoverage')

const vlq = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
/** A source map's `mappings`, per generated line, as `[generatedColumn, originalLine, originalColumn]`, sorted by column. */
const decode = (mappings: string) => {
  const lines: Array<Array<readonly [number, number, number]>> = []
  let source = 0
  let line = 0
  let column = 0
  for (const text of mappings.split(';')) {
    const segments: Array<readonly [number, number, number]> = []
    let generated = 0
    for (const segment of text.split(',')) {
      if (segment === '') continue
      const fields: Array<number> = []
      let value = 0
      let shift = 0
      for (const char of segment) {
        const digit = vlq.indexOf(char)
        value += (digit & 31) << shift
        if ((digit & 32) !== 0) shift += 5
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
          value = 0
          shift = 0
        }
      }
      generated += fields[0] ?? 0
      if (fields.length >= 4) {
        source += fields[1] ?? 0
        line += fields[2] ?? 0
        column += fields[3] ?? 0
        if (source === 0) segments.push([generated, line, column])
      }
    }
    lines.push(segments)
  }
  return lines
}

const lineStarts = (text: string) => {
  const starts = [0]
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1)
  return starts
}

/** The line holding `offset`, by binary search over the line starts. */
const lineOf = (starts: ReadonlyArray<number>, offset: number) => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return low
}

interface Mapped {
  readonly table: EntityTable
  readonly source: string
  readonly sourceStarts: ReadonlyArray<number>
  readonly generatedStarts: ReadonlyArray<number>
  readonly prefix: number
  readonly lines: ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>
}

/**
 * The source offsets an evaluated offset may have come from, most likely first: the segment at it; the last segment
 * before it on its line, moved by the distance from that segment (a token is copied verbatim, so the last character of an
 * expression-bodied arrow maps too); a segment at most two columns after it (the transform added a token before the
 * mapped one: `file =>` evaluated as `(file) =>`); the first segment after it, moved back by the distance. A transform that lengthens a line (`import(` evaluated as
 * `__vite_ssr_dynamic_import__(`) makes the distance wrong, so the caller tries each against the table.
 */
const original = (mapped: Mapped, offset: number): ReadonlyArray<number> => {
  const line = lineOf(mapped.generatedStarts, offset)
  const column = offset - (mapped.generatedStarts[line] ?? 0) - (line === 0 ? mapped.prefix : 0)
  const segments = mapped.lines[line] ?? []
  const at = (segment: readonly [number, number, number], delta = 0) => (mapped.sourceStarts[segment[1]] ?? 0) + segment[2] + delta
  const out: Array<number> = []
  const exact = segments.find(candidate => candidate[0] === column)
  if (exact !== undefined) out.push(at(exact))
  let floor: readonly [number, number, number] | undefined
  for (const candidate of segments) if (candidate[0] < column) floor = candidate
  if (floor !== undefined) out.push(at(floor, column - floor[0]))
  const next = segments.find(candidate => candidate[0] > column)
  if (next !== undefined && next[0] - column <= 2) out.push(at(next))
  // The first segment after it, moved back by the distance: what the floor gets wrong after a lengthened token.
  if (next !== undefined) out.push(at(next, column - next[0]))
  return [...new Set(out)]
}

/** A mapped offset that landed on the blank before or after a token (a transform that rewraps a line), moved onto it. */
const skipBlank = (source: string, offset: number, step: 1 | -1) => {
  let at = offset
  while (at >= 0 && at < source.length && /\s/u.test(source[at] ?? '')) at += step
  return at
}

const scripts = new Map<string, Mapped | null>()
const sources = new Map<string, string>()

/** What Vite evaluated for one function, for the one shape the transform adds: `() => { try { return x } catch {} }`. */
const generatedText = (script: ScriptCoverage, range: Range) => {
  let text = sources.get(script.scriptId)
  if (text === undefined) {
    text = session === undefined ? '' : (post<{ scriptSource: string }>(session, 'Debugger.getScriptSource', { scriptId: script.scriptId })?.scriptSource ?? '')
    sources.set(script.scriptId, text)
  }
  return text.slice(range.startOffset, range.endOffset)
}
const exportGetter = /^\(\) => \{ try \{ return [\w$.]+ \} catch \{\} \}$/u
// An isolated run evaluates this file once per test file; the parsed modules outlive it, keyed by their text.
const tables = (globalThis.__notrecode_coverage_tables__ ??= new Map<string, EntityTable | null>())

const mappedOf = (script: ScriptCoverage, file: string): Mapped | null => {
  const known = scripts.get(script.scriptId)
  if (known !== undefined) return known
  let mapped: Mapped | null = null
  const nodes = worker?.evaluatedModules?.fileToModulesMap.get(file)
  const node = nodes === undefined ? undefined : [...nodes][0]
  const map = node === undefined ? null : (worker?.evaluatedModules?.getModuleSourceMapById(node.id) ?? null)
  const source = map?.map.sourcesContent?.[0] ?? undefined
  const generated = session === undefined ? undefined : post<{ scriptSource: string }>(session, 'Debugger.getScriptSource', { scriptId: script.scriptId })
  if (map !== null && source !== undefined && generated !== undefined) {
    const key = `${file}\u0000${source.length}\u0000${source}`
    let table = tables.get(key)
    if (table === undefined) {
      table = FunctionCarry.entityTable(parser, file, source) ?? null
      tables.set(key, table)
    }
    // Vite evaluates `'use strict';async (<names>)=>{{<code>`: the wrapper shifts the first line only.
    const wrapper = generated.scriptSource.indexOf(')=>{{')
    if (table !== null && wrapper >= 0)
      mapped = {
        table,
        source,
        sourceStarts: lineStarts(source),
        generatedStarts: lineStarts(generated.scriptSource),
        prefix: wrapper + 5,
        lines: decode(map.map.mappings),
      }
  }
  scripts.set(script.scriptId, mapped)
  return mapped
}

/** The checkout path an import specifier names from a module of the checkout, `undefined` when it names none. */
const resolveFrom = (from: string, specifier: string): string | undefined => {
  try {
    const resolved = createRequire(`${root}/${from}`).resolve(specifier)
    return resolved.startsWith(`${root}/`) ? resolved.slice(root.length + 1) : undefined
  } catch {
    return undefined
  }
}

/** The checkout paths a module loaded in this run, static and dynamic imports alike, as the module runner recorded them. */
const loadedBy = (from: string): ReadonlyArray<string> | undefined => {
  const nodes = worker?.evaluatedModules?.fileToModulesMap.get(`${root}/${from}`)
  if (nodes === undefined) return undefined
  const ids = [...nodes].flatMap(node => [...node.imports])
  const files = ids.map(id => worker?.evaluatedModules?.getModuleById(id)?.file ?? undefined)
  return files.flatMap(file => (file?.startsWith(`${root}/`) === true ? [file.slice(root.length + 1)] : []))
}

/** Whether every test the file ran passed: a skipped or todo test ran nothing, a failed or unfinished one did not pass. */
const passed = (task: RunnerTask): boolean =>
  task.type === 'suite'
    ? task.tasks.every(passed) && task.result?.state !== 'fail'
    : task.mode === 'skip' || task.mode === 'todo' || task.result?.state === 'pass'

// Vitest reads a hook's first parameter as a fixture pattern; the file's suite is the second.
// oxlint-disable-next-line no-empty-pattern
afterAll(({}, suite) => {
  // The reads below are this recorder's, not the test's: tooling/vitest/trace-reads.ts must not charge them to the file.
  globalThis.__notrecode_trace_reads_paused__ = true
  try {
    record(suite)
  } finally {
    globalThis.__notrecode_trace_reads_paused__ = undefined
  }
  // Mapping a file that loaded a thousand modules takes seconds the project's two-second hook timeout does not have.
}, 600_000)

const record = (suite: RunnerTask): void => {
  const file = worker?.filepath
  if (session === undefined || file === undefined) return
  const taken = post<{ result: ReadonlyArray<ScriptCoverage> }>(session, 'Profiler.takePreciseCoverage')
  if (taken === undefined) return
  const modules: Record<string, ModuleRecord> = {}
  const observed: Array<{ readonly path: string; readonly blob: string; readonly table: EntityTable; readonly called: ReadonlyArray<string> }> = []
  for (const script of taken.result) {
    if (!script.url.startsWith(`file://${root}/`)) continue
    const path = decodeURIComponent(script.url.slice(`file://${root}/`.length))
    if (path.startsWith('node_modules/') || path.includes('/node_modules/') || !FunctionCarry.entityFile(path)) continue
    // A module a test wrote into a scratch folder and removed is not the checkout's: nothing can change it.
    if (!fs.existsSync(`${root}/${path}`)) continue
    const blob = FunctionCarry.hash(fs.readFileSync(`${root}/${path}`, 'utf8'))
    const mapped = mappedOf(script, `${root}/${path}`)
    if (mapped === null) {
      modules[path] = { blob, opaque: 'no source map' }
      continue
    }
    const called = new Set<string>()
    let opaque: string | undefined
    for (const fn of script.functions) {
      const range = fn.ranges[0]
      // The script itself and Vite's module wrapper are the skeleton, which every loader observes.
      if (range === undefined || range.count === 0 || range.startOffset < mapped.prefix) continue
      // A class's field initializers and static blocks run as a function over its body, which is skeleton or enclosing
      // function text: what they ran is in the observation already.
      if (fn.functionName === '<instance_members_initializer>' || fn.functionName === '<static_initializer>') continue
      const starts = original(mapped, range.startOffset).map(offset => skipBlank(mapped.source, offset, 1))
      const ends = original(mapped, range.endOffset - 1).map(offset => skipBlank(mapped.source, offset, -1) + 1)
      let entry: FunctionEntry | undefined
      for (const start of starts) for (const end of ends) entry ??= FunctionCarry.functionAt(mapped.table, start, end)
      // Neither end maps (a template literal Vite rewrote): a function that starts exactly there is the one.
      for (const start of starts) entry ??= mapped.table.functions.find(candidate => candidate.start === start)
      if (entry === undefined) {
        // Vite's export getters are code the transform added, not the module's source.
        if (exportGetter.test(generatedText(script, range))) continue
        opaque = `unmapped ${starts.join('/')}..${ends.join('/')} ${JSON.stringify(generatedText(script, range).slice(0, 80))}`
        break
      }
      called.add(entry.path)
      // A nested function ran inside its parents: their own text is part of what this file observed.
      for (let parent = entry.path.lastIndexOf('.'); parent > 0; parent = entry.path.lastIndexOf('.', parent - 1)) called.add(entry.path.slice(0, parent))
    }
    if (opaque === undefined) observed.push({ path, blob, table: mapped.table, called: [...called] })
    else modules[path] = { blob, opaque }
  }
  // An export is read where an importer's run reads it; a namespace, a re-export of everything or a dynamic import reads them all.
  const uncut = Object.values(modules).some(module => 'opaque' in module && module.opaque === 'no source map')
  for (const [index, observation] of FunctionCarry.observeAll(observed, { resolve: resolveFrom, loaded: loadedBy }, uncut).entries()) {
    const entry = observed[index]
    if (entry !== undefined) modules[entry.path] = { blob: entry.blob, ...observation }
  }
  // Every other repository file the run evaluated (a JSON, a `?raw` text, a module V8 reported nothing for): only the
  // same text carries it.
  for (const loaded of worker?.evaluatedModules?.fileToModulesMap.keys() ?? []) {
    if (!loaded.startsWith(`${root}/`) || loaded.includes('/node_modules/')) continue
    const path = loaded.slice(root.length + 1)
    if (modules[path] !== undefined || !fs.existsSync(loaded) || !fs.statSync(loaded).isFile()) continue
    modules[path] = { blob: FunctionCarry.hash(fs.readFileSync(loaded, 'utf8')), opaque: 'not observed' }
  }
  const key = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file
  fs.mkdirSync(directory, { recursive: true })
  const coverage: FileCoverage = { file: key, passed: passed(suite), modules }
  fs.writeFileSync(`${directory}/${key.replaceAll('/', '__')}.json`, `${JSON.stringify(coverage)}\n`)
}
