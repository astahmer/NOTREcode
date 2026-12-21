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

describe('lander rebase-resolve', () => {
  it.effect('takes main for a budget file and a lone lockfile, merges plans Markdown, and leaves an unhandled path and its lockfile conflicts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-rebase-' })
      const repo = path.join(import.meta.dirname, '..', '..', '..')
      const classify = path.join(repo, 'tooling', 'land-line', 'classify.ts')
      const mergeTool = path.join(repo, 'tooling', 'land-line', 'merge-tool.ts')
      const git = (...args: ReadonlyArray<string>) => run({ args: ['git', ...args], cwd: work })
      const write = (file: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(work, file)), { recursive: true })
          yield* fs.writeFileString(path.join(work, file), text)
        })
      const commit = (files: Record<string, string>, message: string) =>
        Effect.gen(function* () {
          yield* Effect.forEach(Object.entries(files), ([file, text]) => write(file, text))
          yield* git('add', '-A')
          yield* git('commit', '-qm', message)
        })
      const lander = () =>
        run({
          args: ['node', path.join(repo, 'plugins', 'integration-queue', 'src', 'lander-main.ts'), 'rebase-resolve', classify, mergeTool, budget],
          cwd: work,
        })
      const unmerged = () => git('diff', '--name-only', '--diff-filter=U').pipe(Effect.map(result => result.stdout.trim()))

      yield* git('init', '-q', '-b', 'main')
      yield* commit(
        { [budget]: 'export const cap = 1\n', 'plans/notes.md': '# Notes\n\n- one\n', 'src/x.ts': 'export const x = 1\n', 'pnpm-lock.yaml': 'effect: 4.1.7\n' },
        'base',
      )
      yield* git('checkout', '-q', '-b', 'line')
      yield* commit({ [budget]: 'export const cap = 3\n', 'plans/notes.md': '# Notes\n\n- one\n- from the line\n' }, 'line')
      yield* git('checkout', '-q', 'main')
      yield* commit({ [budget]: 'export const cap = 2\n', 'plans/notes.md': '# Notes\n\n- one\n- from main\n', 'pnpm-lock.yaml': 'effect: 4.1.8\n' }, 'main')
      yield* git('checkout', '-q', 'line')
      assert.notStrictEqual((yield* git('rebase', '-q', 'main')).code, 0)

      assert.deepStrictEqual(yield* lander(), { stdout: 'BUDGETS=1\n', code: 0 })
      assert.strictEqual(yield* unmerged(), '')
      assert.strictEqual(yield* fs.readFileString(path.join(work, budget)), 'export const cap = 2\n')
      const notes = yield* fs.readFileString(path.join(work, 'plans/notes.md'))
      assert.include(notes, '- from main')
      assert.include(notes, '- from the line')
      yield* git('rebase', '--abort')

      yield* git('checkout', '-q', '-b', 'deps', 'main~1')
      yield* commit({ 'pnpm-lock.yaml': 'effect: 4.2.1\n' }, 'line deps')
      assert.notStrictEqual((yield* git('rebase', '-q', 'main')).code, 0)
      assert.deepStrictEqual(yield* lander(), { stdout: 'LOCKFILE=1\n', code: 0 })
      assert.strictEqual(yield* unmerged(), '')
      assert.strictEqual(yield* fs.readFileString(path.join(work, 'pnpm-lock.yaml')), 'effect: 4.1.8\n')
      yield* git('rebase', '--abort')

      yield* git('checkout', '-q', '-b', 'code', 'main~1')
      yield* commit({ 'src/x.ts': 'export const x = 3\n', 'pnpm-lock.yaml': 'effect: 4.2.1\n' }, 'line code')
      yield* git('checkout', '-q', 'main')
      yield* commit({ 'src/x.ts': 'export const x = 2\n' }, 'main code')
      yield* git('checkout', '-q', 'code')
      assert.notStrictEqual((yield* git('rebase', '-q', 'main')).code, 0)
      assert.deepStrictEqual(yield* lander(), { stdout: '', code: 1 })
      assert.strictEqual(yield* unmerged(), 'pnpm-lock.yaml\nsrc/x.ts')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
