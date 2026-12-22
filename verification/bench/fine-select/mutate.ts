/**
 * Plants one small fault per draw in code a unit test loads, spread over kernel, packages, plugins, web and CLI, and asks each
 * selector which files it would run: `node …/mutate.ts --map .fine --coverage .fine/cov --rev HEAD --out .fine/mutants.json`.
 */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { readFileSync, writeFileSync } from 'node:fs'
import { parseSync, Visitor } from 'oxc-parser'
import { coverageOf, narrow } from './covered.ts'
import { tree } from './graph.ts'
import { recorded, selector } from './static.ts'

const flag = (name: string, fallback = '') => { const at = process.argv.indexOf(`--${name}`); return at === -1 ? fallback : (process.argv[at + 1] ?? fallback) }
let state = Number(flag('seed', '20261223'))
const random = () => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return state / 0x7fffffff }
const strata: ReadonlyArray<readonly [string, RegExp, number]> = [
  ['kernel', /^packages\/kernel\/src\//u, 9],
  ['packages', /^packages\/(?!kernel\/|cli)[^/]+\/src\//u, 7],
  // What a booting test runs of every plugin (registration, schemas, module-level code) apart from what only its users run.
  ['plugin-wiring', /^plugins\/[^/]+\/src\/(builtin|settings|contracts|plugin|index|operations)\.ts$/u, 12],
  ['plugin-handlers', /^plugins\/[^/]+\/src\/(?!ui|cli|tui|(builtin|settings|contracts|plugin|index|operations)\.ts$)/u, 12],
  ['web', /^(apps\/web\/src|plugins\/[^/]+\/(src\/)?ui)\//u, 10],
  ['cli', /^(apps\/(cli|tui)\/src|packages\/cli[^/]*\/src|plugins\/[^/]+\/src\/(cli|tui))\//u, 10],
]
interface Site { readonly start: number; readonly end: number; readonly text: string; readonly op: string }
// oxlint-disable-next-line typescript/no-explicit-any -- walks the raw tree
type Any = any
const sites = (path: string, text: string): ReadonlyArray<Site> => {
  const out: Array<Site> = []
  let depth = 0
  let typed = 0
  const keys = new Set<object>()
  const put = (node: Any, replacement: string, op: string) => void out.push({ start: node.start, end: node.end, text: replacement, op: depth === 0 ? `top-${op}` : op })
  const enter = () => void depth++
  const leave = () => void depth--
  const swap: Record<string, string> = { '===': '!==', '!==': '===', '<': '>=', '>': '<=', '<=': '>', '>=': '<', '+': '-', '&&': '||', '||': '&&' }
  new Visitor({
    FunctionDeclaration: enter, 'FunctionDeclaration:exit': leave, FunctionExpression: enter, 'FunctionExpression:exit': leave,
    ArrowFunctionExpression: enter, 'ArrowFunctionExpression:exit': leave,
    IfStatement: (node: Any) => put(node.test, `!(${text.slice(node.test.start, node.test.end)})`, 'negate'),
    ConditionalExpression: (node: Any) => put(node.test, `!(${text.slice(node.test.start, node.test.end)})`, 'negate'),
    BinaryExpression: (node: Any) => { const to = swap[node.operator]; if (to !== undefined) put(node, `${text.slice(node.start, node.left.end)} ${to} ${text.slice(node.right.start, node.end)}`, 'operator') },
    LogicalExpression: (node: Any) => { const to = swap[node.operator]; if (to !== undefined) put(node, `(${text.slice(node.left.start, node.left.end)}) ${to} (${text.slice(node.right.start, node.right.end)})`, 'operator') },
    TSLiteralType: () => void typed++, 'TSLiteralType:exit': () => void typed--,
    Literal: (node: Any) => {
      if (typed > 0 || keys.has(node)) return
      if (typeof node.value === 'number') put(node, String(node.value + 1), 'number')
      else if (typeof node.value === 'boolean') put(node, String(!node.value), 'boolean')
    },
    ExpressionStatement: (node: Any) => { if (depth > 0 && node.expression.type === 'CallExpression') put(node, ';', 'drop-call') },
    ReturnStatement: (node: Any) => { if (node.argument !== null) put(node, 'return undefined', 'return') },
    Property: (node: Any) => { keys.add(node.key); if (node.value.type === 'Literal' && typeof node.value.value === 'string' && node.value.value.length > 2) put(node.value, JSON.stringify(`${node.value.value}x`), 'string') },
  }).visit(parseSync(path, text, { lang: path.endsWith('x') ? 'tsx' : 'ts' }).program)
  return out
}
const rev = flag('rev', 'HEAD')
const at = tree(rev)
const records = recorded(flag('map'))
const loaders = new Map<string, Array<string>>()
for (const [file, loaded] of records) for (const path of loaded) if (path !== file) { const list = loaders.get(path) ?? []; list.push(file); loaders.set(path, list) }
const durations = JSON.parse(readFileSync(flag('baseline'), 'utf8')).durations
const coverage = coverageOf(flag('coverage'))
const select = selector(flag('map'))
const mutants = []
for (const [stratum, pattern, count] of strata) {
  const paths = [...loaders.keys()].filter(path => pattern.test(path) && at.blobs.has(path)).sort()
  const used = new Set<string>()
  for (let made = 0, tries = 0; made < count && tries < 2000; tries++) {
    const path = paths[Math.floor(random() * paths.length)] ?? ''
    if (used.has(path)) continue
    const text = at.text(path)
    const found = sites(path, text)
    const top = found.filter(site => site.op.startsWith('top-'))
    const pool = made % (stratum === 'plugin-wiring' ? 2 : 4) === 1 && top.length > 0 ? top : found
    const site = pool[Math.floor(random() * pool.length)]
    if (site === undefined) continue
    used.add(path)
    made++
    const all = loaders.get(path) ?? []
    const why = Object.fromEntries([...records.keys()].map(file => [file, all.includes(file) ? [`imports ${path}`] : []]))
    const got = select({ base: rev, tip: rev, edit: { path, text: text.slice(0, site.start) + site.text + text.slice(site.end) }, why, durations })
    const fine = narrow({ got, coverage })
    const line = text.slice(0, site.start).split('\n').length
    mutants.push({ id: mutants.length, stratum, path, line, ...site, was: text.slice(site.start, site.end).slice(0, 120), loaders: all, static: [...got.selected.keys()], covered: [...fine.kept.keys()], why: Object.fromEntries([...fine.kept].slice(0, 400)) })
    process.stdout.write(`${mutants.length - 1} ${stratum} ${site.op} ${path}:${line} loaded ${all.length} static ${got.selected.size} covered ${fine.kept.size}\n`)
  }
}
writeFileSync(flag('out'), JSON.stringify(mutants))
