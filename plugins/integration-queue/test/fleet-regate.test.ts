import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { makeRegateStore, type RegateRecord, RegateScope } from '../src/landing-regate.ts'

/**
 * The scoped re-gate (land-10x R5): a refused line's next gate reruns its red steps and what its fix can reach, and
 * reuses the rest; a requeue that only rebased reruns the red steps alone.
 */
const record = (rerun: ReadonlyArray<string>, failing: ReadonlyArray<string> = []): RegateRecord => ({
  branch: 'l-x',
  tip: 'abcdef0123456789',
  rerun,
  failing,
  at: 0,
})

describe('fleet regate', () => {
  it('reruns only the red steps when the line did not change', () => {
    const plan = RegateScope.plan({ record: record(['lint', 'tests'], ['plugins/a/test/a.test.ts']), fixPaths: [''] })
    assert.strictEqual(plan.mode, 'rebase-only')
    assert.deepStrictEqual(plan.run, ['lint', 'tests'])
    assert.deepStrictEqual(plan.reuse, ['typecheck', 'fmt', 'regen', 'map', 'features', 'system'])
    assert.deepStrictEqual(plan.testFiles, ['plugins/a/test/a.test.ts'])
    assert.deepStrictEqual([plan.lintFiles, plan.fmtFiles], [[], []])
  })

  it('reruns the red steps plus what the fix reaches, and lint and fmt on the changed files alone', () => {
    const plan = RegateScope.plan({ record: record(['tests']), fixPaths: ['plugins/a/src/a.ts', 'plans/work/x.md'] })
    assert.strictEqual(plan.mode, 'scoped')
    assert.deepStrictEqual(plan.run, ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'tests', 'system'])
    assert.deepStrictEqual(plan.lintFiles, ['plugins/a/src/a.ts'])
    assert.deepStrictEqual(plan.fmtFiles, ['plugins/a/src/a.ts', 'plans/work/x.md'])
    assert.deepStrictEqual(plan.scoped, ['lint', 'fmt'])
    const docs = RegateScope.plan({ record: record(['fmt']), fixPaths: ['plans/work/x.md'] })
    assert.deepStrictEqual(docs.run, ['lint', 'fmt'])
    assert.deepStrictEqual(docs.reuse, ['typecheck', 'regen', 'map', 'features', 'tests', 'system'])
    assert.deepStrictEqual(docs.fmtFiles, [], 'a red fmt runs whole')
    assert.deepStrictEqual(docs.lintFiles, [], 'a plan file is no oxlint input')
  })

  it('runs everything when the fix moves the toolchain or the refusal names a step it does not know', () => {
    assert.strictEqual(RegateScope.plan({ record: record(['lint']), fixPaths: ['pnpm-lock.yaml'] }).mode, 'full')
    assert.strictEqual(RegateScope.plan({ record: record(['install']), fixPaths: [] }).mode, 'full')
  })

  it('quotes every value for the shell', () => {
    const text = RegateScope.fullShell("it's gone")
    assert.include(text, `REGATE_WHY='it'\\''s gone'`)
    assert.include(text, "REGATE_RUN='typecheck lint fmt regen map features tests system'")
  })

  it.effect('keeps a record per branch for the TTL only', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000_000)
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-regate-' })
      const store = yield* makeRegateStore({ directory, ttlSeconds: 60 })
      yield* store.write({ branch: 'l/x', tip: 't', rerun: ['lint'], failing: [] })
      assert.deepStrictEqual(
        Option.map(yield* store.read('l/x'), found => found.rerun),
        Option.some(['lint']),
      )
      yield* TestClock.adjust('61 seconds')
      assert.isTrue(Option.isNone(yield* store.read('l/x')))
      yield* store.clear('l/x')
      assert.isTrue(Option.isNone(yield* store.read('l/y')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('plans from a real clone: the fix alone, and nothing but the reds after a rebase', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-regate-git-' })
      const cli = path.join(import.meta.dirname, '..', 'src', 'landing-regate-main.ts')
      const run = (command: string, args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, [...args], {
              cwd: root,
              stdin: 'ignore',
              env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
              extendEnv: true,
            }),
          )
          const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode

          return out.trim()
        }).pipe(Effect.scoped)
      const write = (file: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
          yield* fs.writeFileString(path.join(root, file), text)
        })
      const commit = (message: string) => Effect.andThen(run('git', ['add', '-A']), run('git', ['commit', '-qm', message]))
      const plan = Effect.map(run('node', [cli, 'plan', '--dir', 'regate', '--branch', 'l-x', '--main', 'main']), text =>
        Object.fromEntries(text.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 2, -1)])),
      )

      yield* run('git', ['init', '-q', '-b', 'main'])
      yield* write('plugins/a/src/a.ts', 'export const a = 1\n')
      yield* write('plans/p.md', '# p\n')
      yield* commit('main')
      yield* run('git', ['checkout', '-qb', 'line'])
      yield* write('plugins/a/src/b.ts', 'export const b = 1\n')
      yield* commit('line')
      const refused = yield* run('git', ['rev-parse', 'HEAD'])
      yield* run('node', [cli, 'record', '--dir', 'regate', '--branch', 'l-x', '--tip', refused, '--rerun', 'fmt'])

      // main moves on a file the line never touched, then the line is staged again unchanged: only fmt reruns.
      yield* run('git', ['checkout', '-q', 'main'])
      yield* write('plugins/a/src/a.ts', 'export const a = 2\n')
      yield* commit('main moved')
      yield* run('git', ['checkout', '-qB', 'staged', 'main'])
      yield* run('git', ['cherry-pick', refused])
      const rebased = yield* plan
      assert.strictEqual(rebased['REGATE_MODE'], 'rebase-only')
      assert.strictEqual(rebased['REGATE_RUN'], 'fmt')

      // A fix to one plan file: lint and fmt rerun, fmt whole (it was red), the code steps are reused.
      yield* write('plans/p.md', '# p fixed\n')
      yield* commit('fix')
      const fixed = yield* plan
      assert.strictEqual(fixed['REGATE_MODE'], 'scoped')
      assert.strictEqual(fixed['REGATE_RUN'], 'lint fmt')
      assert.strictEqual(fixed['REGATE_REUSE'], 'typecheck regen map features tests system')

      const unknown = yield* Effect.map(run('node', [cli, 'plan', '--dir', 'regate', '--branch', 'l-other', '--main', 'main']), text => text.split('\n')[0])
      assert.strictEqual(unknown, "REGATE_MODE='full'")

      // The files a refusal saw fail, for any later batch of the line: one per line, nothing for a branch never refused.
      yield* run('node', [cli, 'record', '--dir', 'regate', '--branch', 'l-y', '--tip', refused, '--rerun', 'tests', '--failing', 'a.test.ts,b.system.test.ts'])
      assert.strictEqual(yield* run('node', [cli, 'failing', '--dir', 'regate', '--branch', 'l-y']), 'a.test.ts\nb.system.test.ts')
      assert.strictEqual(yield* run('node', [cli, 'failing', '--dir', 'regate', '--branch', 'l-other']), '')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
