/**
 * Real reds against each selection: for every refused gate (and every interval of main that turned a file red), today's
 * selection, the graph's part of it, and what a gate budget of 300 to 900 recorded seconds keeps of either.
 * `node --expose-gc verification/bench/fine-select/replay.ts --map .fine --pairs <json> --out <jsonl> --part 0/1 --max-mb 3000 --minutes 9 [--kind main] [--done <jsonl>,…]`
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Layer, Option, Path } from 'effect'
// oxlint-disable-next-line no-restricted-imports -- a one-off bench: synchronous git calls keep the replay loop flat
import { execFileSync } from 'node:child_process'
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { appendFileSync, writeFileSync } from 'node:fs'
import { Related } from '../../../plugins/project-checks/src/related.ts'
import { budgeted } from '../../../plugins/project-checks/src/test-budget.ts'
import { TestSelectCore } from '../../../plugins/project-checks/src/test-select.ts'
import { treeGuardsIn } from '../../../plugins/project-checks/src/tree-guards.ts'
import { forget, tree } from './graph.ts'
import { keeps, selector } from './static.ts'

const root = process.cwd()
// SAFETY: `--expose-gc` adds exactly this function to the global object, and its absence is handled.
const collect = (globalThis as { readonly gc?: () => void }).gc ?? (() => { throw new Error('run with node --expose-gc') })
const flag = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
const git = (...args: ReadonlyArray<string>) => {
  try { return execFileSync('git', [...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return undefined }
}
const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const map = flag('map')
  const records = yield* TestSelectCore.foldRecords({ cwd: root, texts: [yield* fs.readFileString(`${map}/dependencies.json`)] })
  const traces = TestSelectCore.foldTraces({ merged: Option.some(yield* fs.readFileString(`${map}/reads.json`)), files: [] })
  if (Option.isNone(records)) return yield* Effect.die('no record')
  const timed: Record<string, { duration?: number }> = JSON.parse(yield* fs.readFileString(`${map}/results.json`)).projects.unit.files
  const recorded = [...records.value.files.keys()].map(file => (file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file))
  const durations = Object.fromEntries(recorded.map(file => [file, timed[file]?.duration ?? null]))
  const seconds = new Map(Object.entries(durations).flatMap(([file, ms]) => (ms === null ? [] : [[file, ms / 1000] as const])))
  // One string per module path, not one per test file that loaded it: 4.6 million copies held most of 3 GB.
  const paths = new Map<string, string>()
  const inRoot = (path: string) => { let known = paths.get(path); if (known === undefined) paths.set(path, (known = path.replace(`${root}/`, ''))); return known }
  const loaded = new Map([...records.value.files].map(([file, modules]) => [inRoot(file), [...modules].map(inRoot)]))
  const [part = 0, parts = 1] = flag('part').split('/').map(Number)
  const pairs: ReadonlyArray<{ kind: string; gate: string; base: string; tip: string; files: ReadonlyArray<string> }> = JSON.parse(yield* fs.readFileString(flag('pairs')))
  // Rows other parts already wrote (`--done a.jsonl,b.jsonl`) are not computed again.
  const done = new Set<number>()
  for (const file of flag('done').split(',').filter(name => name.endsWith('.jsonl')))
    for (const match of (yield* fs.readFileString(file)).matchAll(/^\{"index":(\d+)/gmu)) done.add(Number(match[1]))
  writeFileSync(flag('out'), '')
  // `--lean`: the shipped filter alone, without the bench's own graph of the whole checkout (3.5 GB for one gate).
  const lean = process.argv.includes('--lean')
  const select = lean ? undefined : selector(map)
  collect()
  process.stdout.write(`ready rss ${Math.round(process.memoryUsage().rss / 2 ** 20)}\n`)
  let written = 0
  for (const [index, pair] of pairs.entries()) {
    if (done.has(index) || index % parts !== part) continue
    if (process.argv.includes('--kind') && pair.kind !== flag('kind')) continue
    // Ends by itself before the job's limit does; the next round continues from the rows.
    if (performance.now() > Number(flag('minutes')) * 60_000) break
    // A process grows with every pair, so the caller starts a fresh one after `--count` of them.
    if (process.argv.includes('--count') && written >= Number(flag('count'))) break
    yield* Effect.sync(() => console.log(`start ${index}`))
    written += 1
    const t0 = performance.now()
    const changes = TestSelectCore.parseJj((git('diff', '--name-status', '--no-renames', pair.base, pair.tip) ?? '').replaceAll('\t', ' '))
    const landed = tree(pair.tip, !lean)
    const show = (sha: string, file: string) => Option.fromUndefinedOr(git('show', `${sha}:${file}`))
    const answer = yield* TestSelectCore.answer({
      root, changes, records, traces, universe: Effect.succeed(recorded),
      text: file => Effect.succeed(landed.text(file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file)),
      after: file => Effect.sync(() => show(pair.tip, file)),
      before: file => Effect.sync(() => show(pair.base, file)),
    })
    const why: Readonly<Record<string, ReadonlyArray<string>>> = answer._tag === 'Selected' ? (answer.why ?? {}) : {}
    const got = select === undefined ? { after: landed, before: landed, selected: undefined, seeds: new Set<string>(), graph: { loads: new Map<string, ReadonlySet<string>>(), readers: new Map<string, ReadonlySet<string>>() } } : select({ base: pair.base, tip: pair.tip, why, durations })
    const exists = new Set(got.after.blobs.keys())
    const unrecorded = [...exists].filter(file => file.endsWith('.test.ts') && !/\.(system|acceptance)\.test\.ts$/u.test(file) && durations[file] === undefined)
    const today = new Set((answer._tag === 'Full' ? recorded : Object.keys(why)).filter(file => exists.has(file)))
    const graph = new Set([...(got.selected?.keys() ?? [])].filter(file => today.has(file)))
    // The plain rule: only a file every reason of which is an import may be left out.
    const plain = new Set([...today].filter(file => graph.has(file) || !(why[file] ?? ['']).every(reason => reason.startsWith('imports '))))
    const changed = changes.map(change => change.path)
    // The filter as the selector ships it (`--related`), over the landed tree instead of a checkout.
    const t1 = performance.now()
    const noop = FileSystem.makeNoop({})
    const inside = (path: string) => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path)
    const folders = new Map<string, Set<string>>()
    for (const file of exists) { const [head = '', name = ''] = file.split('/'); const known = folders.get(head); if (known === undefined) folders.set(head, new Set([name])); else known.add(name) }
    const landedFiles = FileSystem.makeNoop({
      readFileString: path => (exists.has(inside(path)) ? Effect.sync(() => got.after.text(inside(path))) : noop.readFileString(path)),
      readDirectory: path => Effect.succeed([...(folders.get(inside(path)) ?? [])]),
    })
    const cutBy = answer._tag === 'Full' ? undefined : yield* Related.withoutUnrelated({
      root,
      selection: { _tag: 'Selected', files: [...today].sort(), recorded: today.size, unrecorded: [], why },
      loaded,
      before: file => Effect.sync(() => show(pair.base, file)),
      secondsOf: file => seconds.get(file) ?? 3,
    }).pipe(Effect.provide(Layer.mergeAll(Layer.succeed(FileSystem.FileSystem, landedFiles), Path.layer)))
    const ship = new Set(cutBy === undefined ? today : cutBy.files)
    const shipMs = Math.round(performance.now() - t1)
    forget(got.before, got.after)
    const text = (file: string) => Effect.succeed(got.after.text(file))
    const run = (files: Iterable<string>, budget: number) =>
      budgeted({ selection: { _tag: 'Selected', files: [...files].sort(), recorded: 0, unrecorded: [] }, changed, durations: { seconds, unknownSeconds: 3 }, budgetSeconds: budget, maxFileSeconds: 90, fileOverheadSeconds: 1, text })
    // Tier by tier, as `budgeted` ranks them: a budget of nothing keeps the tier that always runs.
    const always = new Set((yield* run(today, 0)).files)
    const guards = new Set(treeGuardsIn([...today]))
    const packages = new Set(changed.map(path => path.split('/').slice(0, 2).join('/')))
    const stems = [...new Set(changed.filter(path => /\.(ts|tsx|mts|cts|js|mjs)$/u.test(path) && !path.endsWith('.d.ts') && !path.includes('.test.')).map(path => path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]+$/u, '')))].filter(stem => stem !== 'index')
    const names = stems.length === 0 ? undefined : new RegExp(`(?:from|import)\\s*\\(?\\s*['"][^'"]*/(?:${stems.map(stem => stem.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})(?:\\.[a-z]+)?['"]`, 'u')
    const tierOf = (file: string) => (always.has(file) ? (guards.has(file) ? 1 : 0) : packages.has(file.split('/').slice(0, 2).join('/')) ? 2 : names?.test(got.after.text(file)) === true ? 3 : 4)
    // Steps from a changed module, over whole modules and over the units that read a moved one.
    const importers = new Map<string, Array<string>>()
    for (const [from, tos] of got.graph.loads) for (const to of tos) { const list = importers.get(to); if (list === undefined) importers.set(to, [from]); else list.push(from) }
    const steps = new Map(changed.map(path => [path, 0]))
    for (const [path, at] of steps) for (const next of importers.get(path) ?? []) if (!steps.has(next)) steps.set(next, at + 1)
    const depth = new Map([...got.seeds].map(node => [node, 0]))
    for (const [node, at] of depth) for (const next of got.graph.readers.get(node) ?? []) if (!depth.has(next)) depth.set(next, at + 1)
    const near = new Map<string, number>()
    for (const [node, at] of depth) { const path = node.slice(0, node.indexOf('\0')); if (path.endsWith('.test.ts') && at < (near.get(path) ?? 99)) near.set(path, at) }
    const reds = pair.files.map(file => ({
      file,
      exists: exists.has(file), recorded: durations[file] !== undefined, today: today.has(file), graph: lean ? null : graph.has(file), plain: lean ? null : plain.has(file), ship: ship.has(file),
      why: (why[file] ?? []).slice(0, 4), got: got.selected?.get(file) ?? '', keep: (why[file] ?? []).find(keeps) ?? '',
    }))
    appendFileSync(flag('out'), `${JSON.stringify({ index, kind: pair.kind, gate: pair.gate, base: pair.base, tip: pair.tip, tag: answer._tag, reason: answer._tag === 'Full' ? `${answer.reason} ${answer.paths.slice(0, 4).join(',')}` : '', changed, unrecorded, reds, files: [...today].map(file => [file, graph.has(file) ? 1 : 0, tierOf(file), steps.get(file) ?? -1, near.get(file) ?? -1, (seconds.get(file) ?? 0) > 90 ? 1 : 0, plain.has(file) ? 1 : 0, ship.has(file) ? 1 : 0]), check: { today: (yield* run(today, 900)).files.length, graph: (yield* run(graph, 900)).files.length, plain: (yield* run(plain, 900)).files.length, ship: (yield* run(ship, 900)).files.length }, shipMs })}\n`)
    process.stdout.write(`${index} ${pair.gate} ${answer._tag} today ${today.size} graph ${graph.size} plain ${plain.size} ship ${ship.size} (${shipMs}ms) reds ${reds.map(red => `${red.file.split('/').at(-1)}:${!red.recorded ? 'unrecorded' : red.ship ? 'ship' : red.graph ? 'GRAPH-ONLY' : red.today ? 'TODAY-ONLY' : 'NEITHER'}`).join(' ')} ${Math.round(performance.now() - t0)}ms rss ${Math.round(process.memoryUsage().rss / 2 ** 20)}\n`)
    // The parser frees a file's native memory after a collection and a turn of the event loop, and its small heap seldom
    // asks for one: without both, a replay grew to 19 GB. Needs `--expose-gc`.
    for (let turn = 0; turn < 2; turn++) {
      collect()
      yield* Effect.promise(() => new Promise<void>(next => setImmediate(next)))
    }
    if (process.memoryUsage().rss > Number(flag('max-mb')) * 2 ** 20) return yield* Effect.die(`over ${flag('max-mb')} MB after pair ${index}: the rows so far are written`)
  }
  yield* fs.writeFileString(`${flag('out')}.durations`, JSON.stringify(durations))
})
Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer))).catch((error: unknown) => {
  process.stderr.write(`${String(error instanceof Error ? error.stack : error)}\n`)
  process.exitCode = 1
})
