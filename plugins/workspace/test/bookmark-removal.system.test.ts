import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { forgetBookmarks } from '../src/bookmark-removal.ts'
import { initRepo, testGit } from './harness.ts'

/** A colocated repository with three bookmarks on one commit, their git copies packed. */
const fixture = Effect.gen(function* () {
  const { root, jj } = yield* initRepo
  const git = yield* testGit
  yield* jj.text(['bookmark', 'create', 'one', 'two', 'one-more', '-r', 'main'], { cwd: root })
  yield* git.text(['pack-refs', '--all'], { cwd: root })
  const runner = (args: ReadonlyArray<string>) => jj.text(args, { cwd: root })
  /** Read with git alone: an ordinary jj command would clear the copies itself. */
  const copies = Effect.map(git.text(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: root }), text => text.trim().split('\n').toSorted())
  const listed = (template: string) =>
    Effect.map(jj.text(['bookmark', 'list', '-T', template], { cwd: root, ignoreWorkingCopy: true }), text => text.trim().split('\n').toSorted())
  const local = listed('if(present && !remote, name ++ "\\n")')
  /** Also what jj still remembers of a git copy, until its next ordinary command reads git again. */
  const names = listed('name ++ "\\n"')

  return { root, jj, git, runner, copies, local, names }
})

describe('removing bookmarks', () => {
  it.live('the git copies are gone before any other jj command runs, and no other name is touched', () =>
    Effect.gen(function* () {
      const { root, jj, runner, copies, local, names } = yield* fixture
      assert.deepStrictEqual(yield* copies, ['main', 'one', 'one-more', 'two'])
      yield* forgetBookmarks({ cwd: root, names: ['one', 'two'], jj: runner })
      assert.deepStrictEqual(yield* copies, ['main', 'one-more'])
      assert.deepStrictEqual(yield* local, ['main', 'one-more'])
      yield* jj.text(['status'], { cwd: root })
      assert.deepStrictEqual(yield* names, ['main', 'one-more'], 'the next jj command brings no name back')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a name made again at another commit while jj forgets it keeps its git copy', () =>
    Effect.gen(function* () {
      const { root, jj, git, runner, copies } = yield* fixture
      const other = yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: root })
      yield* forgetBookmarks({
        cwd: root,
        names: ['one'],
        jj: args =>
          Effect.tap(runner(args), () =>
            args.includes('forget') ? Effect.orDie(git.text(['update-ref', 'refs/heads/one', other], { cwd: root })) : Effect.void,
          ),
      })
      assert.deepStrictEqual(yield* copies, ['main', 'one', 'one-more', 'two'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a removal jj refuses fails with the error of its caller and leaves every copy', () =>
    Effect.gen(function* () {
      const { root, copies } = yield* fixture
      const failed = yield* Effect.flip(
        forgetBookmarks({ cwd: root, names: ['one'], jj: args => (args.includes('forget') ? Effect.fail('refused') : Effect.succeed(`${root}/.git`)) }),
      )
      assert.strictEqual(failed, 'refused')
      assert.deepStrictEqual(yield* copies, ['main', 'one', 'one-more', 'two'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
