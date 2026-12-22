/**
 * Approach (b): the symbols a change moved, spread through the checkout's own unit graph, against today's selection.
 * `node verification/bench/fine-select/static.ts --baseline .fine/baseline.json --map .fine --out .fine/static.json`
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readFileSync, writeFileSync } from 'node:fs'
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { execFileSync } from 'node:child_process'
import { LockfileImpact } from '../../../plugins/project-checks/src/lockfile-impact.ts'
import { type Graph, graph, isCode, seedsOf, spread, tree, type Tree } from './graph.ts'
import { cut, diff } from './units.ts'

const flag = (name: string, fallback = '') => process.argv[process.argv.indexOf(`--${name}`) + 1 || process.argv.length] ?? fallback
const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })

/** What each unit file loaded when it was recorded, repo-relative. */
export const recorded = (map: string) => {
  const unit = JSON.parse(readFileSync(`${map}/dependencies.json`, 'utf8')).projects.unit
  const root = `${process.cwd()}/`
  const modules: ReadonlyArray<string> = unit.modules.map((path: string) => (path.startsWith(root) ? path.slice(root.length) : path))
  // FINE_SAMPLE=<file>: only these test files exist (a full recording is hours on a busy host).
  const sample = process.env['FINE_SAMPLE'] === undefined ? undefined : new Set(readFileSync(process.env['FINE_SAMPLE'], 'utf8').split('\n'))
  return new Map(Object.entries(unit.files as Record<string, { deps: ReadonlyArray<number> }>).filter(([file]) => sample?.has(file) ?? true).map(([file, row]) => [file, new Set(row.deps.map(index => modules[index] ?? '').filter(path => !path.includes('node_modules/')))] as const))
}
const untraced = /ChildProcess|child_process|\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\(|new Worker\(|from ['"](?:vite|rolldown|esbuild|tsdown|oxc-[a-z-]+)['"]/u
const readsCheckout = /import\.meta\.(url|dirname|filename)|process\.cwd\(\)/u

export interface Change { readonly status: string; readonly path: string }
export const changesOf = (base: string, tip: string): ReadonlyArray<Change> =>
  git('diff', '--name-status', '--no-renames', base, tip).split('\n').filter(Boolean).map(line => ({ status: line.slice(0, 1), path: line.split('\t')[1] ?? '' }))

/** Everything about one change the static graph can say. */
export const seeded = (input: { readonly before: Tree; readonly after: Tree; readonly graph: Graph; readonly changes: ReadonlyArray<Change> }) => {
  const seeds = new Set<string>()
  const effects = new Set<string>()
  const loads = new Set<string>()
  const opaque = new Set<string>()
  for (const { status, path } of input.changes) {
    if (!isCode(path)) { if (status !== 'A') opaque.add(path); continue }
    if (status === 'A') continue // Its importers changed or read a name that did not resolve before; its own statements run only for them.
    const moved = diff(input.before.module(path), input.after.module(path))
    const module = input.after.module(path) ?? input.before.module(path)
    for (const seed of seedsOf(path, moved, module)) seeds.add(seed)
    if (moved.effects) effects.add(path)
    if (moved.load) loads.add(path)
  }
  return { seeds, effects, loads, opaque }
}
const markReason = /^(marks|fallback) /u
/** Reasons that are not an import edge and stay as they are. */
export const keeps = (reason: string) => !/^(imports|folder-loader|marks|package-consumer) /u.test(`${reason} `)

export const selector = (map: string) => {
  const records = recorded(map)
  return (input: { readonly base: string; readonly tip: string; readonly edit?: { readonly path: string; readonly text: string }; readonly why: Readonly<Record<string, ReadonlyArray<string>>>; readonly durations: Readonly<Record<string, number | null>> }) => {
    const t0 = performance.now()
    const { edit } = input
    const changes = edit === undefined ? changesOf(input.base, input.tip) : [{ status: 'M', path: edit.path }]
    const before = tree(input.base)
    const landed = tree(input.tip)
    const edited = edit === undefined ? undefined : cut(edit.path, edit.text)
    const after: Tree = edit === undefined ? landed : { ...landed, module: path => (path === edit.path ? edited : landed.module(path)), text: path => (path === edit.path ? edit.text : landed.text(path)) }
    const t1 = performance.now()
    const at = graph(after)
    const { seeds, effects, loads, opaque } = seeded({ before, after, graph: at, changes })
    // A path a module spells and reads out of the trace's sight: the statements that spell it.
    const spelled = new Set<string>()
    for (const reasons of Object.values(input.why)) for (const reason of reasons) if (markReason.test(reason)) for (const path of reason.replace(markReason, '').split(', ')) spelled.add(path)
    const kept = new Set([...spelled].filter(path => path.endsWith('.md') || path.endsWith('/package.json') || path === 'package.json'))
    const spelling = new Set<string>()
    const names = [...new Set([...spelled].filter(path => !kept.has(path)).map(path => (path.endsWith('ui-scenes/index.json') ? 'ui-scenes' : path.slice(path.lastIndexOf('/') + 1))))]
    if (names.length > 0)
      for (const path of after.blobs.keys()) {
        if (!isCode(path)) continue
        const text = after.text(path)
        const hit = names.filter(name => text.includes(name))
        if (hit.length === 0 || !untraced.test(text) || !readsCheckout.test(text)) continue
        const module = after.module(path)
        if (path.endsWith('.test.ts')) { seeds.add(`${path}\0spells`); continue }
        for (const unit of module?.units.values() ?? []) if (hit.some(name => unit.words.some(word => word.includes(name)))) { seeds.add(`${path}\0${unit.key}`); spelling.add(`${path}\0${unit.key}`) }
      }
    // An external package that moved: the statements that read it.
    if (changes.some(change => change.path === 'pnpm-lock.yaml')) {
      const impact = LockfileImpact.of({ before: git('show', `${input.base}:pnpm-lock.yaml`), after: git('show', `${input.tip}:pnpm-lock.yaml`) })
      if (impact._tag === 'Importers') for (const node of at.readers.keys()) if (node.startsWith('pkg\0') && impact.packages.some(name => node === `pkg\0${name}` || node.startsWith(`pkg\0${name}/`))) seeds.add(node)
    }
    const dirty = spread(at.readers, seeds)
    const dirtyModules = new Set<string>()
    for (const node of dirty) {
      const path = node.slice(0, node.indexOf('\0'))
      const unit = node.slice(path.length + 1)
      if (path === 'pkg' || unit.startsWith('export ')) continue
      dirtyModules.add(path)
      if (unit.startsWith('#') && !path.endsWith('.test.ts')) effects.add(path)
    }
    const selected = new Map<string, string>()
    const closures = new Map<string, Set<string>>()
    const closureOf = (start: string) => {
      const seen = new Set([start])
      for (const path of seen) for (const next of at.loads.get(path) ?? []) seen.add(next)
      closures.set(start, seen)
      return seen
    }
    const touched = changes.filter(change => change.status !== 'A').map(change => change.path)
    const packages = [...seeds].some(seed => seed.startsWith('pkg\0'))
    const own = new Set(changes.map(change => change.path))
    for (const [file, loaded] of records) {
      if (own.has(file)) { selected.set(file, 'changed'); continue }
      const reasons = input.why[file] ?? []
      const keep = reasons.find(reason => keeps(reason) || (reason.startsWith('marks ') && reason.slice(6).split(', ').some(path => kept.has(path))))
      if (keep !== undefined) { selected.set(file, `kept ${keep}`); continue }
      // The record is the truth about loading: a file that loaded nothing the change touched cannot see it.
      if (!touched.some(path => loaded.has(path)) && ![...spelling].some(node => loaded.has(node.slice(0, node.indexOf('\0')))) && !packages) continue
      if (dirtyModules.has(file)) { selected.set(file, 'reads'); continue }
      if (dirtyModules.size === 0 && effects.size === 0 && opaque.size === 0) continue
      const reach = closureOf(file)
      let why: string | undefined
      for (const path of effects) if (loaded.has(path)) why = `effect ${path}`
      if (why === undefined) for (const path of loaded) if (opaque.has(path)) why = `opaque ${path}`
      if (why === undefined) for (const path of loaded) if (dirtyModules.has(path) && !reach.has(path)) { why = `dynamic ${path}`; break }
      if (why !== undefined) selected.set(file, why)
    }
    // A module whose load-time code moved must load at least once.
    for (const path of loads) {
      const loaders = [...records].filter(([, loaded]) => loaded.has(path)).map(([file]) => file)
      if (loaders.length === 0 || loaders.some(file => selected.has(file))) continue
      const cheapest = loaders.reduce((best, file) => ((input.durations[file] ?? 3000) < (input.durations[best] ?? 3000) ? file : best))
      selected.set(cheapest, `load ${path}`)
    }
    // Every unrecorded test file on disk runs, as today.
    return { selected, parseMs: Math.round(t1 - t0), ms: Math.round(performance.now() - t1), parsed: after.parsed + before.parsed, dirty, dirtyModules, seeds, changes, before, after, graph: at, spelled: spelling }
  }
}

if (process.argv[1]?.endsWith('static.ts') === true) {
  const baseline = JSON.parse(readFileSync(flag('baseline'), 'utf8'))
  const durations: Record<string, number | null> = baseline.durations
  const seconds = (files: Iterable<string>) => Math.round([...files].reduce((sum, file) => sum + (durations[file] ?? 3000) / 1000, 0))
  const select = selector(flag('map'))
  const rows = []
  for (const row of baseline.rows) {
    const got = select({ base: row.base, tip: row.tip, why: row.why, durations })
    const kinds: Record<string, number> = {}
    for (const why of got.selected.values()) { const kind = why.split(' ').slice(0, why.startsWith('kept') ? 2 : 1).join(':'); kinds[kind] = (kinds[kind] ?? 0) + 1 }
    rows.push({ base: row.base, tip: row.tip, files: got.selected.size, seconds: seconds(got.selected.keys()), ms: got.ms, parseMs: got.parseMs, parsed: got.parsed, why: Object.fromEntries(got.selected) })
    process.stdout.write(`${row.tip.slice(0, 8)} ${row.tag}${row.reason.slice(0, 90)} today ${row.files}/${Math.round(row.seconds)}s static ${got.selected.size}/${seconds(got.selected.keys())}s parse ${got.parseMs} (${got.parsed}) rest ${got.ms}ms ${JSON.stringify(kinds)}\n`)
  }
  writeFileSync(flag('out'), JSON.stringify(rows))
}
