import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import type { VcsBackend } from '../src/vcs-backend.ts'
import { gitVcsBackend } from '../src/vcs-git.ts'
import { jjVcsBackend } from '../src/vcs-jj.ts'
import { initGitRepo, initRepo } from './harness.ts'

/**
 * The seam's contract, once per VCS: `VcsBackend` is what callers read a workspace through, so both implementations have
 * to answer the same questions about the same change. jj and git legitimately differ in two places only — jj always has
 * a working-copy revision (`@`, empty until a command records an edit) where git has uncommitted changes, and a git
 * change id is its commit id — so the contract asks for the non-empty revisions and a change id that exists.
 */
const contract = (
  backend: VcsBackend,
  repo: { readonly root: string; readonly base: string },
  /** jj tracks every path it is not told to ignore; git lists only the paths it was told to add. */
  options: { readonly tracksEveryPath: boolean },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const cwd = repo.root
    const message = 'feat: the seam records this'

    yield* fs.writeFileString(path.join(cwd, 'README.md'), 'base\nthread change\n')
    yield* fs.writeFileString(path.join(cwd, 'work.txt'), 'thread work\n')

    const status = yield* backend.status({ cwd, base: repo.base })
    assert.include(status, 'README.md', 'status names the modified tracked file')

    const before = yield* backend.revision({ cwd })
    assert.isNotEmpty(before.changeId, 'a working copy has a revision')
    assert.isNotEmpty(before.commitId)

    // A working copy's change against the base, untracked files included: both backends prefix the tracked paths with
    // their status letter, and both show the untracked file as added.
    const changed = (yield* backend.changedFiles({ cwd, base: repo.base })).toSorted((left, right) => left.path.localeCompare(right.path))
    assert.deepStrictEqual(changed, [
      { path: 'README.md', status: 'modified', additions: null, deletions: null },
      { path: 'work.txt', status: 'added', additions: null, deletions: null },
    ])

    const exact = (yield* backend.exactChangedFiles({ cwd }, repo.base)).toSorted((left, right) => left.path.localeCompare(right.path))
    assert.deepStrictEqual(exact, [
      { path: 'README.md', previousPath: null, status: 'modified' },
      { path: 'work.txt', previousPath: null, status: 'added' },
    ])

    const patch = yield* backend.diff({ cwd, base: repo.base })
    assert.include(patch, 'thread work', 'the patch carries the untracked file too')

    const tracked = yield* backend.trackedFiles({ project: cwd })
    assert.isTrue(tracked.tracked.has('README.md'), 'a tracked path is listed')
    assert.strictEqual(tracked.tracked.has('work.txt'), options.tracksEveryPath)

    const snapshot = yield* backend.snapshot({ cwd, message })
    assert.isNotEmpty(snapshot.changeId, 'a snapshot has a revision to land')
    assert.strictEqual(snapshot.description, message)

    // The callers count what is above the base, and a fresh jj working copy is an empty revision git does not have.
    const above = (yield* backend.log({ cwd, base: repo.base })).revisions.filter(revision => !revision.empty)
    assert.deepStrictEqual(
      above.map(revision => revision.description),
      [message],
    )
    assert.deepInclude(
      above[0]?.stats,
      options.tracksEveryPath ? { files: 2, additions: 2, deletions: 0 } : { files: 2, additions: 3, deletions: 1 },
      'each revision carries its diff stats',
    )
    assert.include(yield* backend.revisionDiff({ cwd }, above[0]?.changeId ?? ''), 'thread work', 'one revision is diffed against its parent')
    assert.include(yield* backend.diff({ cwd, base: repo.base }), 'thread work', 'the change is still diffed after the snapshot')
    assert.isFalse(yield* backend.reachedBase({ cwd, base: repo.base }), 'work the base does not hold has not reached it')

    const after = yield* backend.revision({ cwd })
    assert.isNotEmpty(after.changeId)
    assert.notStrictEqual(after.changeId, before.changeId, 'a snapshot moves the working copy to a new revision')
  })

describe('the VCS backend seam', () => {
  it.live(
    'jj answers every backend question about one repository',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        const backend = jjVcsBackend(repo.jj)
        yield* contract(backend, { root: repo.root, base: 'main' }, { tracksEveryPath: true })

        // The base moves on after the workspace left it: its new files are not the workspace's change (the Changes card
        // counted 811 files on a workspace with nothing to land).
        const fs = yield* FileSystem.FileSystem
        // The snapshot's revision: the empty working copy above it is dropped once another revision is edited.
        const work = yield* repo.jj.text(['log', '--no-graph', '-r', '@-', '-T', 'change_id'], { cwd: repo.root })
        yield* repo.jj.text(['new', 'main', '-m', 'feat: the base moves on'], { cwd: repo.root })
        yield* fs.writeFileString(`${repo.root}/base-only.txt`, 'landed elsewhere\n')
        yield* repo.jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: repo.root })
        yield* repo.jj.text(['new', work.trim()], { cwd: repo.root })
        const log = yield* backend.log({ cwd: repo.root, base: 'main' })
        assert.strictEqual(log.behind, 1, 'the base moved one revision past the workspace')
        assert.deepStrictEqual(
          log.revisions.filter(revision => !revision.empty).map(revision => revision.description),
          ['feat: the seam records this'],
          'and that one is not listed as the workspace’s own',
        )
        const changed = yield* backend.changedFiles({ cwd: repo.root, base: 'main' })
        assert.deepStrictEqual(changed.map(file => file.path).toSorted(), ['README.md', 'work.txt'])
        // Nor are they deletions in its diff (the thread card read +8 −1166 against a base that moved on).
        assert.notInclude(yield* backend.diff({ cwd: repo.root, base: 'main' }), 'base-only.txt')
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    60_000,
  )

  it.live(
    'git answers the same questions about the same change',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-seam-git-' })
        const repo = yield* initGitRepo(`${root}/app`)
        // A thread's worktree is on its own branch, so the base branch stays where it was: what `workspaces.create` makes.
        yield* repo.git.text(['checkout', '-b', 'thread-seam'], { cwd: repo.root })
        yield* contract(gitVcsBackend(repo.git), { root: repo.root, base: 'main' }, { tracksEveryPath: false })

        // The base moves on after the branch left it: its new files are not the branch's change.
        yield* repo.git.text(['checkout', 'main'], { cwd: repo.root })
        yield* fs.writeFileString(`${repo.root}/base-only.txt`, 'landed elsewhere\n')
        yield* repo.git.text(['add', '-A'], { cwd: repo.root })
        yield* repo.git.text(['commit', '-m', 'feat: the base moves on'], { cwd: repo.root })
        yield* repo.git.text(['checkout', 'thread-seam'], { cwd: repo.root })
        const log = yield* gitVcsBackend(repo.git).log({ cwd: repo.root, base: 'main' })
        assert.strictEqual(log.behind, 1, 'the base moved one commit past the branch')
        assert.lengthOf(log.revisions, 1)
        const changed = yield* gitVcsBackend(repo.git).changedFiles({ cwd: repo.root, base: 'main' })
        assert.deepStrictEqual(changed.map(file => file.path).toSorted(), ['README.md', 'work.txt'])
        assert.notInclude(yield* gitVcsBackend(repo.git).diff({ cwd: repo.root, base: 'main' }), 'base-only.txt')

        // A squash merge lands the same content on main under another commit: the thread's work reached its base.
        yield* repo.git.text(['checkout', 'main'], { cwd: repo.root })
        yield* fs.writeFileString(`${repo.root}/README.md`, 'base\nthread change\n')
        yield* fs.writeFileString(`${repo.root}/work.txt`, 'thread work\n')
        yield* repo.git.text(['add', '-A'], { cwd: repo.root })
        yield* repo.git.text(['commit', '-m', 'feat: squashed (#1)'], { cwd: repo.root })
        yield* repo.git.text(['checkout', 'thread-seam'], { cwd: repo.root })
        assert.isTrue(yield* gitVcsBackend(repo.git).reachedBase({ cwd: repo.root, base: 'main' }))

        // A pull request that landed through a merge commit counts once, for its own commit, as jj counts it.
        yield* repo.git.text(['checkout', '-b', 'topic', 'main~1'], { cwd: repo.root })
        yield* fs.writeFileString(`${repo.root}/topic.txt`, 'topic\n')
        yield* repo.git.text(['add', '-A'], { cwd: repo.root })
        yield* repo.git.text(['commit', '-m', 'feat: a topic'], { cwd: repo.root })
        yield* repo.git.text(['checkout', 'main'], { cwd: repo.root })
        yield* repo.git.text(['merge', '--no-ff', '-m', 'Merge pull request #2', 'topic'], { cwd: repo.root })
        yield* repo.git.text(['checkout', 'thread-seam'], { cwd: repo.root })
        assert.strictEqual((yield* gitVcsBackend(repo.git).log({ cwd: repo.root, base: 'main' })).behind, 3, 'three commits of work, not the merge')
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    60_000,
  )
})
