import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { LineUndoes } from '../undone.ts'

/** A real repository: git's own rows are what the notice reads. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-line-undoes-' })
  const git = Effect.fn('git')(function* (...args: ReadonlyArray<string>) {
    const child = yield* ChildProcess.make('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd: root,
      stdin: 'ignore',
    })
    const text = yield* Stream.mkString(Stream.decodeText(child.stdout))
    assert.strictEqual(Number(yield* child.exitCode), 0, `git ${args.join(' ')}`)

    return text.trim()
  })
  const commit = Effect.fn('commit')(function* (subject: string, files: Readonly<Record<string, string | undefined>>) {
    for (const [file, text] of Object.entries(files))
      yield* text === undefined ? fs.remove(path.join(root, file)) : fs.writeFileString(path.join(root, file), text)
    yield* git('add', '-A')
    yield* git('commit', '-q', '-m', subject)

    return yield* git('rev-parse', 'HEAD')
  })
  const notices = Effect.fn('notices')(function* (main: string, tree: string) {
    const tipSeconds = Number(yield* git('log', '-1', '--format=%ct', main))
    const diff = yield* git(...LineUndoes.diffArgs({ main, tree }))
    const log = yield* git(...LineUndoes.logArgs({ main, tipSeconds }))

    return LineUndoes.notices(LineUndoes.of({ diff, log }))
  })
  yield* git('init', '-q', '-b', 'main')

  return { git, commit, notices }
})

const run = <A, E, R>(body: Effect.Effect<A, E, R>) => body.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('what a line undoes', () => {
  it.live('an old tree on a new parent names every file it reverts, with the commit, and every file it deletes', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        const old = yield* repo.commit('first', { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' })
        const main = yield* repo.commit('feat: landed since', { 'a.txt': 'a2\n', 'b.txt': 'b2\n', 'é new.txt': 'new\n' })
        // The old tree, with the line's own edit to c.txt.
        yield* repo.git('checkout', '-q', old)
        const line = yield* repo.commit('fix: mine', { 'c.txt': 'mine\n' })
        assert.deepStrictEqual(yield* repo.notices(main, `${line}^{tree}`), [
          'notice: the line deletes 1 file: é new.txt',
          'notice: the line undoes "feat: landed since" in 2 files: a.txt, b.txt',
        ])
      }),
    ),
  )

  it.live('names every commit undone when a file goes back over several', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        yield* repo.commit('first', { 'a.txt': 'a\n' })
        yield* repo.commit('second', { 'a.txt': 'b\n' })
        const main = yield* repo.commit('third', { 'a.txt': 'c\n' })
        const line = yield* repo.commit('back', { 'a.txt': 'a\n' })
        assert.deepStrictEqual(yield* repo.notices(main, `${line}^{tree}`), ['notice: the line undoes "third", "second" in 1 file: a.txt'])
      }),
    ),
  )

  it.live('says nothing of a line that edits and adds files', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        yield* repo.commit('first', { 'a.txt': 'a\n' })
        const main = yield* repo.commit('second', { 'a.txt': 'b\n' })
        const line = yield* repo.commit('mine', { 'a.txt': 'b\nmine\n', 'd.txt': 'd\n' })
        assert.deepStrictEqual(yield* repo.notices(main, `${line}^{tree}`), [])
      }),
    ),
  )
})
