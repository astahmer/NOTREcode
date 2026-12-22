/**
 * Records, per unit test file (and with FINE_PER_TEST=1 per test), the functions V8 saw run, as `unit:function` of `units.ts`.
 * A setup file: `FINE_OUT=<dir>`. Unlike tooling/vitest/trace-coverage.ts it also works without `--isolate`: what loading a
 * module called is written apart (`load`), with the modules that load evaluated, so a later file that finds the module
 * already loaded in its worker can inherit it.
 */
import fs from 'node:fs'
import inspector from 'node:inspector'
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest'
import { cut, type Module } from './units.ts'

type Any = any
const root = fs.realpathSync.native('.')
const out = process.env['FINE_OUT'] ?? `${root}/.fine/coverage`
const perTest = process.env['FINE_PER_TEST'] === '1'
const state: Any = ((globalThis as Any).__fine__ ??= (() => {
  const session = new inspector.Session()
  session.connect()
  const post = (method: string, params: Any = {}): Any => {
    let value: Any
    session.post(method as Any, params, (error: Any, result: Any) => void (error === null && (value = result)))
    return value
  }
  post('Debugger.enable')
  post('Profiler.enable')
  post('Profiler.startPreciseCoverage', { callCount: true, detailed: false })
  return { post, scripts: new Map(), tables: new Map(), seen: new Set<string>(), worker: `${process.pid}-${Math.random().toString(36).slice(2, 8)}`, order: 0, ms: 0 }
})())
const post = state.post
const worker: Any = (globalThis as Any).__vitest_worker__
const file: string = worker.filepath
const key = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file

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
  readonly table: ReadonlyArray<{ readonly path: string; readonly start: number; readonly end: number }>
  readonly source: string
  readonly sourceStarts: ReadonlyArray<number>
  readonly generated: string
  readonly generatedStarts: ReadonlyArray<number>
  readonly prefix: number
  readonly lines: ReadonlyArray<ReadonlyArray<readonly [number, number, number]>>
  /** Where V8 reported a function → its path, `null` for code the transform added, `undefined` for one nobody placed. */
  readonly known: Map<string, string | null | undefined>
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


const spans = (module: Module | undefined) => (module === undefined ? [] : [...module.units].flatMap(([unit, value]) => [...value.functions].map(([at, fn]) => ({ path: `${unit}:${at}`, start: fn.start, end: fn.end }))))
const mappedOf = (script: Any, path: string): Mapped | null => {
  const known = state.scripts.get(script.scriptId)
  if (known !== undefined) return known
  let mapped: Mapped | null = null
  const nodes = worker?.evaluatedModules?.fileToModulesMap.get(`${root}/${path}`)
  const node = nodes === undefined ? undefined : ([...nodes][0] as Any)
  const map = node === undefined ? null : (worker.evaluatedModules.getModuleSourceMapById(node.id) ?? null)
  const source = map?.map.sourcesContent?.[0] ?? undefined
  const generated = post('Debugger.getScriptSource', { scriptId: script.scriptId })?.scriptSource
  if (source !== undefined && generated !== undefined) {
    const id = `${path}\u0000${source}`
    if (!state.tables.has(id)) state.tables.set(id, spans(cut(path, source)))
    const wrapper = generated.indexOf(')=>{{')
    if (wrapper >= 0)
      mapped = { table: state.tables.get(id), source, sourceStarts: lineStarts(source), generated, generatedStarts: lineStarts(generated), prefix: wrapper + 5, lines: decode(map.map.mappings), known: new Map() }
  }
  state.scripts.set(script.scriptId, mapped)
  return mapped
}
const exportGetter = /^\(\) => \{ try \{ return [\w$.]+ \} catch \{\} \}$/u
const place = (mapped: Mapped, range: Any): string | null | undefined => {
  const starts = original(mapped as Any, range.startOffset).map(offset => skipBlank(mapped.source, offset, 1))
  const ends = original(mapped as Any, range.endOffset - 1).map(offset => skipBlank(mapped.source, offset, -1) + 1)
  for (const start of starts)
    for (const end of ends) {
      let best: Any
      for (const entry of mapped.table) if (Math.abs(entry.end - end) <= 1 && entry.start <= end && start <= entry.end && (best === undefined || Math.abs(entry.start - start) < Math.abs(best.start - start))) best = entry
      if (best !== undefined) return best.path
    }
  for (const start of starts) {
    const entry = mapped.table.find(candidate => candidate.start === start)
    if (entry !== undefined) return entry.path
  }
  return exportGetter.test(mapped.generated.slice(range.startOffset, range.endOffset)) ? null : undefined
}
/** The functions that ran since the last call, per checkout module; `?` when one could not be placed. */
const take = (): Record<string, ReadonlyArray<string>> => {
  const started = performance.now()
  const modules: Record<string, ReadonlyArray<string>> = {}
  for (const script of post('Profiler.takePreciseCoverage')?.result ?? []) {
    if (!script.url.startsWith(`file://${root}/`)) continue
    const path = decodeURIComponent(script.url.slice(`file://${root}/`.length))
    if (path.includes('node_modules/') || !/\.[cm]?[jt]sx?$/u.test(path)) continue
    const mapped = mappedOf(script, path)
    if (mapped === null) {
      modules[path] = ['?']
      continue
    }
    const called = new Set<string>()
    for (const fn of script.functions) {
      const range = fn.ranges[0]
      if (range === undefined || range.count === 0 || range.startOffset < mapped.prefix) continue
      if (fn.functionName === '<instance_members_initializer>' || fn.functionName === '<static_initializer>') continue
      const at = `${range.startOffset}-${range.endOffset}`
      if (!mapped.known.has(at)) mapped.known.set(at, place(mapped, range))
      const found = mapped.known.get(at)
      if (found === undefined) called.add('?')
      else if (found !== null) {
        called.add(found)
        for (let parent = found.lastIndexOf('.'); parent > found.lastIndexOf(':'); parent = found.lastIndexOf('.', parent - 1)) called.add(found.slice(0, parent))
      }
    }
    if (called.size > 0) modules[path] = [...called]
  }
  state.ms += performance.now() - started
  return modules
}
const fresh = () => {
  const files: Array<string> = []
  for (const path of worker?.evaluatedModules?.fileToModulesMap.keys() ?? []) {
    if (!path.startsWith(`${root}/`) || path.includes('/node_modules/') || state.seen.has(path)) continue
    state.seen.add(path)
    files.push(path.slice(root.length + 1))
  }
  return files
}

const before = state.ms
if (worker?.config?.isolate === true) state.seen.clear()
state.scripts = worker?.config?.isolate === true ? new Map() : state.scripts
post('Profiler.takePreciseCoverage')
fresh()
let load: Record<string, ReadonlyArray<string>> = {}
let loaded: ReadonlyArray<string> = []
const tests: Array<{ readonly name: string; readonly modules: Record<string, ReadonlyArray<string>>; readonly ms: number }> = []
let shared: Array<Record<string, ReadonlyArray<string>>> = []
let at = 0
beforeAll(() => {
  load = take()
  loaded = fresh()
}, 60_000)
if (perTest) {
  beforeEach(() => {
    shared.push(take())
    at = performance.now()
  }, 60_000)
  afterEach(context => {
    const ms = performance.now() - at
    let name = context.task.name
    for (let suite = context.task.suite; suite !== undefined && suite.name !== ''; suite = suite.suite) name = `${suite.name} > ${name}`
    tests.push({ name, modules: take(), ms })
  }, 60_000)
}
const passed = (task: Any): boolean => (task.type === 'suite' ? task.tasks.every(passed) && task.result?.state !== 'fail' : task.mode === 'skip' || task.mode === 'todo' || task.result?.state === 'pass')
const count = (task: Any): number => (task.type === 'suite' ? task.tasks.reduce((sum: number, child: Any) => sum + count(child), 0) : task.mode === 'skip' || task.mode === 'todo' ? 0 : 1)
// oxlint-disable-next-line no-empty-pattern
afterAll(({}, suite: Any) => {
  const run = take()
  const modules = fresh()
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(`${out}/${key.replaceAll('/', '__')}.json`, JSON.stringify({ file: key, worker: state.worker, order: state.order++, passed: passed(suite), tests: count(suite), ms: Math.round(state.ms - before), loaded, late: modules, load, run, ...(perTest ? { shared, perTest: tests } : {}) }))
}, 600_000)
