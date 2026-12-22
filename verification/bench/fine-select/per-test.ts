/**
 * Approach (c): of the slow files a landing keeps, which TESTS ran code that moved. `--per <dir>` holds recordings made
 * with FINE_PER_TEST=1. A test's calls are the hooks shared before it plus its own; a file kept for a reason no recording
 * answers (it changed, a tree guard, an opaque read) keeps every test.
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { coverageOf, narrow } from './covered.ts'
import { selector } from './static.ts'

const flag = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
const baseline = JSON.parse(readFileSync(flag('baseline'), 'utf8'))
const base = coverageOf(flag('coverage'))
const per = coverageOf(flag('per'))
const load = new Map([...base.load].map(([path, set]) => [path, new Set(set)] as const))
for (const [path, set] of per.load) { const into = load.get(path) ?? new Set<string>(); for (const fn of set) into.add(fn); load.set(path, into) }
type Row = { file: string; run: Record<string, Array<string>>; shared: Array<Record<string, Array<string>>>; perTest: Array<{ name: string; ms: number; modules: Record<string, Array<string>> }>; passed: boolean }
const rows: Array<Row> = readdirSync(flag('per')).map(name => JSON.parse(readFileSync(`${flag('per')}/${name}`, 'utf8'))).filter(row => row.passed === true && row.perTest?.length > 0)
const run = new Map(base.run)
for (const [file, calls] of per.run) run.set(file, calls)
for (const row of rows)
  row.perTest.forEach((test, index) => {
    const calls = new Map<string, Set<string>>()
    for (const modules of [...row.shared.slice(0, index + 1), test.modules]) for (const [path, fns] of Object.entries(modules)) { const set = calls.get(path) ?? new Set<string>(); for (const fn of fns) set.add(fn); calls.set(path, set) }
    run.set(`${row.file}#${index}`, calls)
  })
const select = selector(flag('map'))
const out = []
for (const row of baseline.rows) {
  const got = select({ base: row.base, tip: row.tip, why: row.why, durations: baseline.durations })
  const selected = new Map(got.selected)
  for (const one of rows) { const why = selected.get(one.file); if (why !== undefined) one.perTest.forEach((_, index) => selected.set(`${one.file}#${index}`, why)) }
  const { kept } = narrow({ got: { ...got, selected } as typeof got, coverage: { ...base, load, run } })
  for (const one of rows) {
    if (!got.selected.has(one.file)) continue
    const total = one.perTest.reduce((sum, test) => sum + test.ms, 0)
    const why = kept.get(one.file)
    let tests = one.perTest.filter((_, index) => kept.has(`${one.file}#${index}`))
    if (why !== undefined && (tests.length === 0 || /^(own read|kept|changed|load|opaque|unrecorded)/u.test(why))) tests = one.perTest
    if (why === undefined) tests = []
    out.push({ tip: row.tip.slice(0, 8), file: one.file, why: why?.split(' ')[0] ?? 'skipped', tests: tests.length, of: one.perTest.length, ms: Math.round(tests.reduce((sum, test) => sum + test.ms, 0)), total: Math.round(total) })
  }
}
writeFileSync(flag('out'), JSON.stringify(out))
