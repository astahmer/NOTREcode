/**
 * A change to code every runtime boot runs selects every booting file, and those are the slow ones. This replays a rule:
 * such a function does not select a booting file by itself; the cheapest N of the files it leaves out run as canaries, the
 * rest is deferred to the run on main after the push. Everything else a file ran, read or is kept for selects it as before.
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readFileSync, writeFileSync } from 'node:fs'
import { type Coverage, coverageOf, narrow } from './covered.ts'
import { recorded, selector } from './static.ts'

const flag = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
const baseline = JSON.parse(readFileSync(flag('baseline'), 'utf8'))
const durations: Record<string, number | null> = baseline.durations
const cost = (file: string) => durations[file] ?? 3000
const coverage = coverageOf(flag('coverage'))
const pluginOf = (path: string) => /^plugins\/([^/]+)\/(?!test\/)/u.exec(path)?.[1]
const booting = new Set([...coverage.run].filter(([, calls]) => new Set([...calls.keys()].map(pluginOf).filter(name => name !== undefined)).size >= 60).map(([file]) => file))
const ranBy = new Map<string, number>()
for (const file of booting) for (const [path, fns] of coverage.run.get(file) ?? []) for (const fn of fns) ranBy.set(`${path}\0${fn}`, (ranBy.get(`${path}\0${fn}`) ?? 0) + 1)
const without = (share: number): Coverage => ({
  ...coverage,
  run: new Map([...coverage.run].map(([file, calls]) => [file, booting.has(file)
    ? new Map([...calls].map(([path, fns]) => [path, new Set([...fns].filter(fn => fn === '?' || (ranBy.get(`${path}\0${fn}`) ?? 0) < booting.size * share))]))
    : calls])),
})
const shares = [0.95, 0.8, 0.5]
const views = shares.map(share => ({ share, coverage: without(share) }))
const select = selector(flag('map'))
const rows = baseline.rows.map((row: { base: string; tip: string; why: Record<string, string> }) => {
  const got = select({ base: row.base, tip: row.tip, why: row.why, durations })
  const kept = [...narrow({ got, coverage }).kept.keys()]
  const kinds = narrow({ got, coverage }).kept
  const by = views.map(view => {
    const left = narrow({ got, coverage: view.coverage }).kept
    const out = kept.filter(file => !left.has(file)).sort((a, b) => cost(a) - cost(b))
    return { share: view.share, deferred: out.slice(4), canaries: out.slice(0, 4), files: kept.length - Math.max(0, out.length - 4), left: [...left] }
  })
  return { tip: row.tip, kept, kinds: Object.fromEntries(kinds), by }
})
writeFileSync(flag('out'), JSON.stringify({ booting: [...booting], boot: Object.fromEntries(shares.map(share => [share, [...ranBy].filter(([, count]) => count >= booting.size * share).map(([name]) => name)])), rows }))
