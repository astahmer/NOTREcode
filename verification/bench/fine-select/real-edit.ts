// real.ts MODULE EDIT-PATH STATUS [link target]: the selector's own answer to one real edit, from main's record and traces
import { readFileSync } from 'node:fs'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Option } from 'effect'
const [, , module, path, status, ...links] = process.argv
const { TestSelectCore } = await import(module!)
const here = '.tmp/speed/links/', root = process.cwd()
const deps = readFileSync(here + 'dependencies.json', 'utf8'), reads = readFileSync(here + 'reads.json', 'utf8')
const universe = Object.keys(JSON.parse(deps).projects.unit.files)
const read = (f: string) => { try { return readFileSync(f, 'utf8') } catch { return undefined } }
const before = read(path!) ?? ''
const program = Effect.gen(function* () {
  const a = yield* TestSelectCore.answer({ root, changes: [{ status, path }], records: yield* TestSelectCore.foldRecords({ cwd: root, texts: [deps] }),
    traces: TestSelectCore.foldTraces({ merged: Option.some(reads), files: [], links: new Map(links.map(l => l.split('=') as [string, string])) }), universe: Effect.succeed(universe),
    text: (f: string) => Effect.sync(() => read(f) ?? ''), before: () => Effect.succeed(Option.some(before)), after: (f: string) => Effect.succeed(f === path ? Option.some(before + '\nan edited line\n') : Option.fromUndefinedOr(read(f))) })
  if (a._tag !== 'Selected') return console.log(a)
  const readers = Object.entries(JSON.parse(reads).files).filter(([, t]: any) => t.read.includes(path!.replace('packs/notrecode-skills/skills', '.agents/skills'))).map(([f]) => f)
  const guards = new Set(TestSelectCore.treeGuardsIn(universe))
  console.log(path, status, 'selected', a.files.length, 'fallbacks', a.fallbacks ?? [], 'inert', a.inert ?? [])
  for (const f of readers) console.log(a.files.includes(f) ? 'picked ' : 'MISSED ', f, guards.has(f) ? '(guard)' : '', a.why[f] ?? '')
})
await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)) as any)
