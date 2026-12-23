import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A lander rebase that stops on routine conflicts resolves them exactly as land-line does (one-landing-path P16, the
 * conflict loop of `stage` in land-git.sh): classify.ts names each path's rule, main's side for a size budget and for
 * pnpm-lock.yaml when it is the only conflict (flagged LOCKFILE=1 so the gate rebuilds it), the word-level Markdown merge
 * for plans, and anything unhandled stays a real conflict, with the lockfile beside it.
 */

const budget = 'apps/web/src/bundle-size.ts'

const run = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(input.args[0] ?? 'git', input.args.slice(1), {
        cwd: input.cwd,
        stdin: 'ignore',
        env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_EDITOR: 'true' },
        extendEnv: true,
      }),
    )
    const [stdout, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

    return { stdout, code }
  })

/** A repository on `main` with the four files a line conflicts on, and the commands a case runs in it. */
const conflictRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-rebase-' })
  const repo = path.join(import.meta.dirname, '..', '..', '..')
  const classify = path.join(repo, 'tooling', 'land-line', 'classify.ts')
  const mergeTool = path.join(repo, 'tooling', 'land-line', 'merge-tool.ts')
  const git = (...args: ReadonlyArray<string>) => run({ args: ['git', ...args], cwd: work })
  const commit = (files: Record<string, string>, message: string) =>
    Effect.gen(function* () {
      yield* Effect.forEach(Object.entries(files), ([file, text]) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(work, file)), { recursive: true })
          yield* fs.writeFileString(path.join(work, file), text)
        }),
      )
      yield* git('add', '-A')
      yield* git('commit', '-qm', message)
    })

  yield* git('init', '-q', '-b', 'main')
  yield* commit(
    { [budget]: 'export const cap = 1\n', 'plans/notes.md': '# Notes\n\n- one\n', 'src/x.ts': 'export const x = 1\n', 'pnpm-lock.yaml': 'effect: 4.1.7\n' },
    'base',
  )

  return {
    read: (file: string) => fs.readFileString(path.join(work, file)),
    lander: run({
      args: ['node', path.join(repo, 'plugins', 'integration-queue', 'src', 'lander-main.ts'), 'rebase-resolve', classify, mergeTool, budget],
      cwd: work,
    }),
    unmerged: git('diff', '--name-only', '--diff-filter=U').pipe(Effect.map(result => result.stdout.trim())),
    /** Both sides change the base, and the line's rebase on main stops on the conflict. */
    stopRebase: (sides: { readonly line: Record<string, string>; readonly main: Record<string, string> }) =>
      Effect.gen(function* () {
        yield* git('checkout', '-q', '-b', 'line')
        yield* commit(sides.line, 'line')
        yield* git('checkout', '-q', 'main')
        yield* commit(sides.main, 'main')
        yield* git('checkout', '-q', 'line')
        assert.notStrictEqual((yield* git('rebase', '-q', 'main')).code, 0)
      }),
  }
})

// One case per test: as a single test the three passed 10 s on a loaded host (2026-12-23, load 20).
describe('lander rebase-resolve', () => {
  it.effect('takes main for a budget file and merges plans Markdown', () =>
    Effect.gen(function* () {
      const { lander, read, stopRebase, unmerged } = yield* conflictRepo
      yield* stopRebase({
        line: { [budget]: 'export const cap = 3\n', 'plans/notes.md': '# Notes\n\n- one\n- from the line\n' },
        main: { [budget]: 'export const cap = 2\n', 'plans/notes.md': '# Notes\n\n- one\n- from main\n', 'pnpm-lock.yaml': 'effect: 4.1.8\n' },
      })

      assert.deepStrictEqual(yield* lander, { stdout: 'BUDGETS=1\n', code: 0 })
      assert.strictEqual(yield* unmerged, '')
      assert.strictEqual(yield* read(budget), 'export const cap = 2\n')
      const notes = yield* read('plans/notes.md')
      assert.include(notes, '- from main')
      assert.include(notes, '- from the line')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('takes main for a lone lockfile', () =>
    Effect.gen(function* () {
      const { lander, read, stopRebase, unmerged } = yield* conflictRepo
      yield* stopRebase({ line: { 'pnpm-lock.yaml': 'effect: 4.2.1\n' }, main: { 'pnpm-lock.yaml': 'effect: 4.1.8\n' } })

      assert.deepStrictEqual(yield* lander, { stdout: 'LOCKFILE=1\n', code: 0 })
      assert.strictEqual(yield* unmerged, '')
      assert.strictEqual(yield* read('pnpm-lock.yaml'), 'effect: 4.1.8\n')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves an unhandled path and its lockfile conflicts', () =>
    Effect.gen(function* () {
      const { lander, stopRebase, unmerged } = yield* conflictRepo
      yield* stopRebase({
        line: { 'src/x.ts': 'export const x = 3\n', 'pnpm-lock.yaml': 'effect: 4.2.1\n' },
        main: { 'src/x.ts': 'export const x = 2\n', 'pnpm-lock.yaml': 'effect: 4.1.8\n' },
      })

      assert.deepStrictEqual(yield* lander, { stdout: '', code: 1 })
      assert.strictEqual(yield* unmerged, 'pnpm-lock.yaml\nsrc/x.ts')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
