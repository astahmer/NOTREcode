/**
 * Of the plugins a runtime-booting test loads, how many run code beyond loading and registration. Registration runs inside the
 * test, so it is told apart by who else ran it: a function 90 % of the booting files run is boot code, the rest is use.
 * `node …/plugin-use.ts --coverage .fine/cov --out .fine/plugin-use.json`
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { coverageOf } from './covered.ts'

const flag = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1] ?? ''
const least = 60
const pluginOf = (path: string) => /^plugins\/([^/]+)\/(?!test\/)/u.exec(path)?.[1]
const directory = flag('coverage')
const { run } = coverageOf(directory)
// A module already loaded in the worker is in no `loaded` list of a later file, so what ran is the floor of what was loaded.
const booting = [...run].filter(([, calls]) => new Set([...calls.keys()].map(pluginOf).filter(name => name !== undefined)).size >= least)
const ranBy = new Map<string, number>()
for (const [, calls] of booting) for (const [path, functions] of calls) if (pluginOf(path) !== undefined) for (const fn of functions) ranBy.set(`${path}\0${fn}`, (ranBy.get(`${path}\0${fn}`) ?? 0) + 1)
const boot = new Set([...ranBy].filter(([, count]) => count >= booting.length * 0.9).map(([name]) => name))
const rows = booting.map(([file, calls]) => {
  const ran = new Set<string>()
  const used = new Set<string>()
  let opaque = 0
  for (const [path, functions] of calls) {
    const plugin = pluginOf(path)
    if (plugin === undefined) continue
    ran.add(plugin)
    if (functions.has('?')) opaque++
    if ([...functions].some(fn => !boot.has(`${path}\0${fn}`))) used.add(plugin)
  }
  return { file, ran: ran.size, used: used.size, opaque, names: [...used].sort() }
})
const at = (values: ReadonlyArray<number>, share: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))]
const line = (values: ReadonlyArray<number>) => `p50 ${at(values, 0.5)} p90 ${at(values, 0.9)} max ${at(values, 1)}`
process.stdout.write(`recordings ${readdirSync(directory).length}, passed ${run.size}, booting ${booting.length}, boot functions ${boot.size} of ${ranBy.size}\n`)
process.stdout.write(`plugins that ran anything: ${line(rows.map(row => row.ran))}\nplugins used beyond boot: ${line(rows.map(row => row.used))}\nmodules not placed: ${line(rows.map(row => row.opaque))}\n`)
writeFileSync(flag('out'), JSON.stringify(rows))
