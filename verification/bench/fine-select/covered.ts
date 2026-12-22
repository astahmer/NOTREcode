/**
 * Approach (a) on top of (b): of the test files the symbol graph reaches, keep the ones whose recorded run executed code
 * that moved, or executed code that reads a value that moved. What runs while a module loads is answered by the graph
 * (`tainted`), so the recording needs no `--isolate`.
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { type Graph, isCode, seedsOf, type Tree } from './graph.ts'
import { recorded, selector } from './static.ts'
import { diff, type Module } from './units.ts'

type Calls = ReadonlyMap<string, ReadonlySet<string>>
export interface Coverage {
  /** Test file → module → functions its hooks and tests executed (`unit:function`, or `?`). */
  readonly run: ReadonlyMap<string, Calls>
  /** Module → functions that ran while some module loaded. */
  readonly load: Calls
  readonly tests: ReadonlyMap<string, number>
}
export const coverageOf = (directory: string): Coverage => {
  const run = new Map<string, Calls>()
  const load = new Map<string, Set<string>>()
  const tests = new Map<string, number>()
  const names = new Map<string, string>()
  const one = (text: string) => { const known = names.get(text); if (known !== undefined) return known; names.set(text, text); return text }
  for (const name of readdirSync(directory)) {
    const row = JSON.parse(readFileSync(`${directory}/${name}`, 'utf8'))
    if (row.passed !== true) continue
    const calls = new Map<string, Set<string>>()
    const add = (into: Map<string, Set<string>>, modules: Record<string, ReadonlyArray<string>>) => {
      for (const [path, fns] of Object.entries(modules)) {
        let set = into.get(path)
        if (set === undefined) into.set(one(path), (set = new Set()))
        for (const fn of fns) set.add(one(fn))
      }
    }
    for (const modules of [row.run, ...(row.shared ?? []), ...(row.perTest ?? []).map((test: { modules: object }) => test.modules)]) add(calls, modules)
    add(load, row.load)
    if (row.late.length > 0) add(load, row.run) // Modules loaded inside a test: what they ran is not told apart.
    run.set(row.file, calls)
    tests.set(row.file, row.tests)
  }
  return { run, load, tests }
}

type Got = ReturnType<ReturnType<typeof selector>>
export const narrow = (input: { readonly got: Got; readonly coverage: Coverage }) => {
  const { coverage, got } = input
  const { before, after, graph: at }: { before: Tree; after: Tree; graph: Graph } = got
  const movedFunctions = new Map<string, ReadonlySet<string>>()
  const movedNames = new Set([...got.seeds].filter(seed => seed.startsWith('pkg\0')))
  const moved = new Set<string>()
  for (const { status, path } of got.changes) {
    if (status === 'A' || !isCode(path)) continue
    const what = diff(before.module(path), after.module(path))
    if (what.functions.size > 0) movedFunctions.set(path, what.functions)
    for (const seed of seedsOf(path, what.whole ? what : { ...what, functions: new Set() }, after.module(path) ?? before.module(path))) movedNames.add(seed)
    if (what.effects) moved.add(path)
  }
  // A statement that spells a moved path: whoever executes one of its functions, or reads its name.
  for (const node of got.spelled) {
    movedNames.add(node)
    const cut = node.indexOf('\0')
    const path = node.slice(0, cut)
    const unit = after.module(path)?.units.get(node.slice(cut + 1))
    if (unit !== undefined) movedFunctions.set(path, new Set([...(movedFunctions.get(path) ?? []), ...[...unit.functions.keys()].map(index => `${unit.key}:${index}`)]))
  }
  // Names whose value moved, spread through load-time code only.
  const tainted = new Set(movedNames)
  for (const [path, functions] of movedFunctions) {
    const loaded = coverage.load.get(path)
    for (const fn of functions) if (loaded?.has(fn) === true || loaded?.has('?') === true) tainted.add(`${path}\0${fn.slice(0, fn.lastIndexOf(':'))}`)
  }
  const hits = (path: string, names: Iterable<string>) => { for (const name of names) for (const node of at.binding(path, name)) if (tainted.has(node)) return true; return false }
  const effects = new Set<string>()
  for (const node of tainted) {
    for (const reader of at.readers.get(node) ?? []) {
      if (tainted.has(reader)) continue
      const cut = reader.indexOf('\0')
      const path = reader.slice(0, cut)
      const unit = after.module(path)?.units.get(reader.slice(cut + 1))
      if (unit === undefined) continue
      const loaded = coverage.load.get(path)
      const ran = hits(path, unit.loadReads) || [...unit.functions].some(([index, fn]) => loaded?.has(`${unit.key}:${index}`) === true && hits(path, fn.reads))
      if (!ran) continue
      tainted.add(reader)
      if (unit.kind === 'effect') effects.add(path)
    }
  }
  // Per module, the functions whose own text reads a tainted name.
  const readers = new Map<string, Set<string>>()
  for (const node of tainted)
    for (const reader of at.readers.get(node) ?? []) {
      const cut = reader.indexOf('\0')
      const path = reader.slice(0, cut)
      const unit = after.module(path)?.units.get(reader.slice(cut + 1))
      if (unit === undefined) continue
      let set = readers.get(path)
      if (set === undefined) readers.set(path, (set = new Set()))
      for (const [index, fn] of unit.functions) if (hits(path, fn.reads)) set.add(`${unit.key}:${index}`)
    }
  const observed = (file: string): string | undefined => {
    const calls = coverage.run.get(file)
    if (calls === undefined) return 'unrecorded'
    for (const [path, functions] of movedFunctions) {
      const ran = calls.get(path)
      if (ran === undefined) continue
      if (ran.has('?')) return `opaque ${path}`
      for (const fn of functions) if (ran.has(fn)) return `ran ${path} ${fn}`
    }
    for (const [path, functions] of readers) {
      const ran = calls.get(path)
      if (ran === undefined) continue
      for (const fn of functions) if (ran.has(fn)) return `read ${path} ${fn}`
    }
    return undefined
  }
  const own = (file: string, module: Module | undefined) => [...(module?.units.values() ?? [])].some(unit => tainted.has(`${file}\0${unit.key}`) || hits(file, unit.reads))
  const kept = new Map<string, string>()
  for (const [file, why] of got.selected) {
    if (/^(kept|changed|load|opaque)/u.test(why)) { kept.set(file, why); continue }
    const seen = observed(file) ?? (own(file, after.module(file)) ? 'own read' : undefined)
    if (seen !== undefined) kept.set(file, seen)
    else if (why.startsWith('effect ') && (effects.has(why.slice(7)) || moved.has(why.slice(7)))) kept.set(file, why)
  }
  return { kept, tainted }
}

if (process.argv[1]?.endsWith('covered.ts') === true) {
  const flag = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
  const baseline = JSON.parse(readFileSync(flag('baseline'), 'utf8'))
  const durations: Record<string, number | null> = baseline.durations
  const seconds = (files: Iterable<string>) => Math.round([...files].reduce((sum, file) => sum + (durations[file] ?? 3000) / 1000, 0))
  const t0 = performance.now()
  const coverage = coverageOf(flag('coverage'))
  process.stdout.write(`coverage of ${coverage.run.size} files read in ${Math.round(performance.now() - t0)}ms\n`)
  const select = selector(flag('map'))
  const universe = recorded(flag('map'))
  const rows = []
  for (const row of baseline.rows) {
    const got = select({ base: row.base, tip: row.tip, why: row.why, durations })
    const t1 = performance.now()
    const { kept } = narrow({ got, coverage })
    const ms = Math.round(performance.now() - t1)
    const kinds: Record<string, number> = {}
    for (const why of kept.values()) { const kind = why.split(' ').slice(0, why.startsWith('kept') ? 2 : 1).join(':'); kinds[kind] = (kinds[kind] ?? 0) + 1 }
    const today = (row.tag === 'Full' ? [...universe.keys()] : Object.keys(row.why)).filter(file => universe.has(file))
    rows.push({ base: row.base, tip: row.tip, tag: row.tag, today: today.length, todaySeconds: seconds(today), static: got.selected.size, staticSeconds: seconds(got.selected.keys()), parseMs: got.parseMs, graphMs: got.ms, files: kept.size, seconds: seconds(kept.keys()), ms, graph: [...got.selected.keys()], why: Object.fromEntries(kept) })
    process.stdout.write(`${row.tip.slice(0, 8)} ${row.tag} today ${today.length}/${seconds(today)}s static ${got.selected.size}/${seconds(got.selected.keys())}s covered ${kept.size}/${seconds(kept.keys())}s ${ms}ms ${JSON.stringify(kinds)}\n`)
  }
  writeFileSync(flag('out'), JSON.stringify(rows))
}
