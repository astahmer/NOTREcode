/**
 * What each selection costs a landing gate: today's, the graph alone, the graph and recordings, each cut by the lander's
 * own budget (`budgeted`: 900 recorded s, 1 s per file, no file over 90 s).
 * `node verification/bench/fine-select/budget.ts --baseline <json> --covered <json>`
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { execFileSync } from 'node:child_process'
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readFileSync, writeFileSync } from 'node:fs'
import { Effect } from 'effect'
import { budgeted } from '../../../plugins/project-checks/src/test-budget.ts'
import { treeGuardsIn } from '../../../plugins/project-checks/src/tree-guards.ts'

const flag = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
const baseline = JSON.parse(readFileSync(flag('baseline'), 'utf8'))
const rows: ReadonlyArray<{ tip: string; graph: ReadonlyArray<string>; why: Record<string, string> }> = JSON.parse(readFileSync(flag('covered'), 'utf8'))
const byTip = new Map(rows.map(row => [row.tip, row]))
const universe: ReadonlyArray<string> = baseline.universe
const seconds = new Map(Object.entries(baseline.durations as Record<string, number | null>).flatMap(([file, ms]) => (ms === null ? [] : [[file, ms / 1000] as const])))
const of = (files: ReadonlyArray<string>) => files.reduce((sum, file) => sum + (seconds.get(file) ?? 3), 0)
const texts = new Map<string, string>()
const text = (file: string) =>
  Effect.sync(() => {
    const known = texts.get(file)
    if (known !== undefined) return known
    let read = ''
    try { read = readFileSync(file, 'utf8') } catch { /* deleted since */ }
    texts.set(file, read)
    return read
  })
const out = []
for (const row of baseline.rows) {
  const answer = byTip.get(row.tip)
  if (answer === undefined) continue
  const changed = execFileSync('git', ['diff', '--name-only', '--no-renames', row.base, row.tip], { encoding: 'utf8' }).split('\n').filter(Boolean)
  const all = new Set(universe)
  const today = row.tag === 'Full' ? universe : Object.keys(row.why).filter(file => all.has(file))
  const inToday = new Set(today)
  const lists = { today, graph: answer.graph.filter(file => inToday.has(file)), recorded: Object.keys(answer.why).filter(file => inToday.has(file)) }
  const line: Record<string, unknown> = { tip: row.tip, tag: row.tag }
  const runs: Record<string, ReadonlyArray<string>> = {}
  for (const [name, files] of Object.entries(lists)) {
    const cut = Effect.runSync(
      budgeted({ selection: { _tag: 'Selected', files: [...files].sort(), recorded: files.length, unrecorded: [] }, changed, durations: { seconds, unknownSeconds: 3 }, budgetSeconds: 900, maxFileSeconds: 90, fileOverheadSeconds: 1, text }),
    )
    runs[name] = cut.files
    const deferred = cut.deferred?.files ?? []
    line[name] = { files: files.length, s: of(files), run: cut.files.length, runS: of(cut.files), cost: of(cut.files) + cut.files.length, deferred: deferred.length, deferredS: of(deferred), guards: treeGuardsIn(cut.files).length }
  }
  // Files the narrower selection has room for that today's cut leaves to main, and those it no longer runs.
  for (const name of ['graph', 'recorded']) {
    const before = new Set(runs['today']); const now = new Set(runs[name])
    const wide = new Set(lists[name as 'graph' | 'recorded'])
    const spare = (runs['today'] ?? []).filter(file => !wide.has(file))
    line[`${name}Spare`] = of(spare) + spare.length
    line[`${name}SpareFiles`] = spare.length
    line[`${name}Gained`] = [...now].filter(file => !before.has(file)).length
  }
  out.push(line)
}
writeFileSync(flag('out'), JSON.stringify(out))
const q = (values: ReadonlyArray<number>) => { const s = [...values].sort((a, b) => a - b); return `${Math.round(s[Math.floor(s.length / 2)] ?? 0)} / ${Math.round(s[Math.floor(s.length * 0.9)] ?? 0)}` }
for (const name of ['today', 'graph', 'recorded']) {
  const at = (key: string) => q(out.map(line => (line[name] as Record<string, number>)[key] ?? 0))
  console.log(name.padEnd(9), 'selected', at('files'), 'files', at('s'), 's | after the cut', at('run'), 'files', at('runS'), 's, cost', at('cost'), '| deferred', at('deferred'), 'files', at('deferredS'), 's | lines with nothing deferred', out.filter(line => (line[name] as Record<string, number>)['deferred'] === 0).length)
}
console.log('files the gate newly fits, p50/p90: graph', q(out.map(line => line['graphGained'] as number)), 'recorded', q(out.map(line => line['recordedGained'] as number)))
// Seconds (file overhead included) today's cut spends on files the narrower choice calls untouched: a gate could stop running them and check no less.
for (const name of ['graph', 'recorded']) console.log('unrelated work in the cut of today, p50/p90:', name, q(out.map(line => line[`${name}SpareFiles`] as number)), 'files', q(out.map(line => line[`${name}Spare`] as number)), 's of cost; share of cost', q(out.map(line => (100 * (line[`${name}Spare`] as number)) / (line['today'] as { cost: number }).cost)), '%')
