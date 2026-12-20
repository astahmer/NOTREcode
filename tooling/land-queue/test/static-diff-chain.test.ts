import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A lander's base-status records only exist for the main shas main-check finished, so a gate whose base is a newer main
 * read "no base-status record" on every static red (2026-12-19..20: every static-diff line in the ledger said unknown).
 * `--base` takes main's first-parent chain, tip first: the nearest record decides, and the answer names which sha it read.
 */
const main = new URL('../static-diff-main.ts', import.meta.url).pathname
const capture = new URL('./fixtures/static-diff/lint-all-captured.txt', import.meta.url).pathname
const tip = 'a'.repeat(40)
const ancestor = 'b'.repeat(40)

const run = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('node', [main, ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', extendEnv: true }))
    const [code, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

    return { code: Number(code), stdout }
  })

const withRecord = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const state = yield* fs.makeTempDirectoryScoped()
  const rows = yield* run(['--step', 'lint', '--output', capture, '--findings'])
  const diagnostics = rows.stdout.split('\n').filter(line => line !== '')
  yield* fs.makeDirectory(path.join(state, 'base-status'))
  yield* fs.writeFileString(path.join(state, 'base-status', `${ancestor}.json`), JSON.stringify({ sha: ancestor, diagnostics }))

  return { state, diagnostics }
})

describe('static-diff base chain', () => {
  it.effect(
    'reads the nearest ancestor record when the tip has none, and names that sha',
    () =>
      Effect.gen(function* () {
        const { state, diagnostics } = yield* withRecord
        assert.isAbove(diagnostics.length, 0)
        const answer = yield* run(['--step', 'lint', '--output', capture, '--base', `${tip},${ancestor}`, '--state', state])
        assert.strictEqual(answer.code, 0, answer.stdout)
        assert.include(answer.stdout, `record of ${ancestor.slice(0, 12)}, 1 commit below the base`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.effect(
    'stays unknown when no sha of the chain has a record',
    () =>
      Effect.gen(function* () {
        const { state } = yield* withRecord
        const answer = yield* run(['--step', 'lint', '--output', capture, '--base', tip, '--state', state])
        assert.strictEqual(answer.code, 3, answer.stdout)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
