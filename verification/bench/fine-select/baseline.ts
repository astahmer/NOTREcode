/**
 * Today's selector over real landings: `node verification/bench/fine-select/baseline.ts --map <dir> --gates <jsonl> --out <json>`.
 * Every row is one pushed gate (base = the main revision before it), answered by the shipped `TestSelectCore.answer` from one record.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Option } from 'effect'
// oxlint-disable-next-line no-restricted-imports -- a one-off bench: synchronous git calls keep the replay loop flat
import { execFileSync } from 'node:child_process'
import { TestSelectCore } from '../../../plugins/project-checks/src/test-select.ts'

const root = process.cwd()
const flag = (name: string, fallback = '') => {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback)
}
const git = (...args: ReadonlyArray<string>) => {
  try {
    return execFileSync('git', [...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return undefined
  }
}
const show = (sha: string, file: string) => Option.fromUndefinedOr(git('show', `${sha}:${file}`))

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const map = flag('map')
  // The record names absolute module paths of the checkout that wrote it.
  const from = flag('recorded-root')
  const raw = yield* fs.readFileString(`${map}/dependencies.json`)
  const text = from === '' ? raw : raw.replaceAll(`${from}/`, `${root}/`)
  const records = yield* TestSelectCore.foldRecords({ cwd: root, texts: [text] })
  const traces = TestSelectCore.foldTraces({ merged: Option.some(yield* fs.readFileString(`${map}/reads.json`)), files: [] })
  const results = JSON.parse(yield* fs.readFileString(`${map}/results.json`))
  const durations: Record<string, { duration?: number }> = results.projects.unit.files
  const pairs: Array<{ base: string; tip: string }> = JSON.parse(yield* fs.readFileString(flag('pairs')))
  if (Option.isNone(records)) return yield* Effect.die('no record')
  const universe = [...records.value.files.keys()].map(file => (file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file))
  const rows = []
  for (const pair of pairs) {
    const changes = TestSelectCore.parseJj(
      (git('diff', '--name-status', '--no-renames', pair.base, pair.tip) ?? '').replaceAll('\t', ' '),
    )
    const started = performance.now()
    const answer = yield* TestSelectCore.answer({
      root,
      changes,
      records,
      traces,
      universe: Effect.succeed(universe),
      text: file => fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')),
      after: file => Effect.sync(() => show(pair.tip, file)),
      before: file => Effect.sync(() => show(pair.base, file)),
    })
    const ms = Math.round(performance.now() - started)
    const why = answer._tag === 'Selected' ? (answer.why ?? {}) : {}
    const seconds = (files: ReadonlyArray<string>) => files.reduce((sum, file) => sum + (durations[file]?.duration ?? 3000) / 1000, 0)
    const files = Object.keys(why)
    const only = files.filter(file => why[file]?.every(reason => reason.startsWith('imports ')) === true)
    rows.push({ ...pair, tag: answer._tag, reason: answer._tag === 'Full' ? `${answer.reason} ${answer.paths.join(',')}` : '', changed: changes.length, ms, files: files.length, seconds: seconds(files), importOnly: only.length, importSeconds: seconds(only), why })
    const kinds: Record<string, number> = {}
    for (const reasons of Object.values(why)) for (const kind of new Set(reasons.map(reason => reason.split(' ')[0] ?? ''))) kinds[kind] = (kinds[kind] ?? 0) + 1
    process.stdout.write(`${pair.tip.slice(0, 10)} ${answer._tag} changed ${changes.length} files ${files.length} (${Math.round(seconds(files))}s) import-only ${only.length} (${Math.round(seconds(only))}s) ${ms}ms ${JSON.stringify(kinds)}\n`)
  }
  yield* fs.writeFileString(flag('out'), JSON.stringify({ universe, durations: Object.fromEntries(universe.map(file => [file, durations[file]?.duration ?? null])), rows }))
})
Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer))).catch((error: unknown) => {
  process.stderr.write(`${String(error)}\n`)
  process.exitCode = 1
})
