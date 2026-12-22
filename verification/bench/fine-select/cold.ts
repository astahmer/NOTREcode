/** What a gate pays for the graph from nothing: read the tree, module records only, every module cut. `node cold.ts <sha>` */
// oxlint-disable-next-line no-restricted-imports -- a one-off bench
import { execFileSync } from 'node:child_process'
import { parseSync } from 'oxc-parser'
import { graph, isCode, tree } from './graph.ts'
import { cut } from './units.ts'
const sha = process.argv[2] ?? 'HEAD'
const time = <A>(name: string, run: () => A) => { const at = performance.now(); const out = run(); process.stdout.write(`${name} ${String(Math.round(performance.now() - at))}ms\n`); return out }
const files = time('list and read', () => {
  const rows = execFileSync('git', ['ls-tree', '-r', sha], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').map(line => line.split('\t')).filter(([, path = '']) => isCode(path)).map(([meta = '', path = '']) => [path, meta.split(' ')[2] ?? ''] as const)
  const out = execFileSync('git', ['cat-file', '--batch'], { input: rows.map(([, blob]) => blob).join('\n'), maxBuffer: 1 << 30 })
  let at = 0
  return rows.map(([path]) => { const end = out.indexOf(10, at); const size = Number(out.subarray(at, end).toString('utf8').split(' ')[2]); const text = out.subarray(end + 1, end + 1 + size).toString('utf8'); at = end + size + 2; return [path, text] as const })
})
process.stdout.write(`${String(files.length)} files, ${String(Math.round(files.reduce((sum, [, text]) => sum + text.length, 0) / 1e6))} MB, load ${process.version}\n`)
time('module records only', () => { let count = 0; for (const [path, text] of files) { const parsed = parseSync(path, text, { lang: path.endsWith('x') ? 'tsx' : 'ts' }); count += parsed.module.staticImports.length + parsed.module.staticExports.length + parsed.module.dynamicImports.length } return count })
time('every module cut', () => { for (const [path, text] of files) cut(path, text) })
const at = time('tree (cached parse of its own)', () => tree(sha))
time('graph', () => graph(at))
