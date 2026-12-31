import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path } from 'effect'
import {
  rewriteRefusal,
  vcsAbandon,
  vcsAbandonSet,
  vcsBookmarkSet,
  vcsDescribe,
  vcsDescribeSet,
  vcsDuplicate,
  vcsEdit,
  vcsNew,
  vcsRebase,
  vcsRevert,
  vcsTagSet,
  vcsDiff,
  vcsFetch,
  vcsLog,
  vcsPush,
  vcsShow,
  vcsUndo,
  type VcsRevision,
} from '../src/vcs-contracts.ts'
import { executable, initGitRepo, initRepo, services, testGit, workspaceKernel } from './harness.ts'

/**
 * `vcs.log`, `vcs.show` and the History panel's writes against real repositories: a jj repository with a fork, a merge
 * and a second workspace, and a git repository with a branch, a merge, a tag, a remote branch and a second worktree.
 * Every repository is made in a temporary folder by the installed `jj` and `git`, so the parsing is checked against what
 * the CLIs print today, not against a recorded string.
 */

const byDescription = (revisions: ReadonlyArray<VcsRevision>, description: string): VcsRevision => {
  const found = revisions.find(revision => revision.description === description)
  assert.isDefined(found, `a revision described ${description}`)
  // SAFETY: the assertion above fails the test when it is undefined.
  return found as VcsRevision
}

/** Every revision is listed above its listed parents: the order a graph draws top to bottom. */
const assertTopological = (revisions: ReadonlyArray<VcsRevision>) => {
  const row = new Map(revisions.map((revision, index) => [revision.commitId, index]))
  for (const [index, revision] of revisions.entries()) {
    for (const parent of revision.parents) {
      const parentRow = row.get(parent)
      if (parentRow !== undefined) assert.isAbove(parentRow, index, `${revision.description} is above its parent`)
    }
  }
}

describe('vcs history', () => {
  it.live(
    'jj: revisions, bookmarks, workspace @, empty flags and the lanes of a fork and its merge',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // main ← a (feat-a) and main ← b, merged; a fresh working copy on the merge; a second workspace on main.
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'a\n')
        yield* jj.text(['describe', '-m', 'a'], { cwd: root })
        yield* jj.text(['bookmark', 'create', 'feat-a', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'b'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'b.txt'), 'b\n')
        yield* jj.text(['new', 'feat-a', '@', '-m', 'merge', '--config', 'user.name="ada@example.test"'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const second = `${root}-second`
        yield* Effect.addFinalizer(() => fs.remove(second, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'second', '-r', 'main', second], { cwd: root })

        const log = yield* kernel.invoke(vcsLog, { root })
        // The root is the one jj names: the canonical path (macOS's temporary folders sit behind /private).
        const canonical = yield* fs.realPath(root)
        assert.strictEqual(log.vcs, 'jj')
        assert.strictEqual(log.root, canonical)
        assert.isFalse(log.truncated)
        assertTopological(log.revisions)

        const main = byDescription(log.revisions, 'base')
        const a = byDescription(log.revisions, 'a')
        const b = byDescription(log.revisions, 'b')
        const merge = byDescription(log.revisions, 'merge')
        const workingCopy = log.revisions.find(revision => revision.workingCopy)
        const secondHead = log.revisions.find(revision => revision.workspaces.some(workspace => workspace.name === 'second'))
        assert.isDefined(workingCopy)
        assert.isDefined(secondHead)

        // `jj git init` colocates the repository, so every bookmark also has its git ref as a `@git` remote, as DSH shows.
        assert.deepStrictEqual(main.bookmarks, [
          { name: 'main', remote: null },
          { name: 'main', remote: 'git' },
        ])
        assert.deepStrictEqual(a.bookmarks, [
          { name: 'feat-a', remote: null },
          { name: 'feat-a', remote: 'git' },
        ])
        assert.deepStrictEqual(workingCopy?.workspaces, [{ name: 'default', label: 'default', thread: null }])
        assert.deepStrictEqual(workingCopy?.parents, [merge.commitId])
        assert.deepStrictEqual(secondHead?.parents, [main.commitId])
        assert.isFalse(secondHead?.workingCopy)
        // A fresh working copy and a merge with no change of its own are empty; a revision that added a file is not.
        assert.isTrue(workingCopy?.empty)
        assert.isTrue(merge.empty)
        assert.isFalse(a.empty)
        assert.isFalse(b.empty)
        assert.strictEqual(a.author, 'Notrecode Test')
        // A name that is an email address never leaves the server.
        assert.strictEqual(byDescription(log.revisions, 'merge').author, '')
        assert.isAbove(a.timestamp, 0)
        assert.notStrictEqual(a.changeId, a.commitId)
        assert.isTrue(a.changeId.startsWith(a.shortId))

        // The trunk stays straight in lane 0; the fork's two sides take two lanes, and the merge leaves towards both.
        assert.strictEqual(main.graph.lane, 0)
        assert.strictEqual(main.graph.color, 0)
        assert.notStrictEqual(a.graph.lane, b.graph.lane)
        assert.strictEqual(merge.parents.length, 2)
        assert.sameMembers(
          merge.graph.outgoing.map(link => link.to),
          [a.graph.lane, b.graph.lane],
        )
        assert.isTrue(log.revisions.every(revision => revision.graph.laneCount > revision.graph.lane))
        // jj's virtual root commit is left out of the view, so the oldest revision's parent is outside the log: a stub,
        // never a lane into nothing.
        assert.strictEqual(log.revisions.at(-1)?.commitId, main.commitId)
        assert.isTrue(main.graph.outgoing[0]?.terminal)
        assert.isFalse(log.revisions.some(revision => /^0+$/.test(revision.commitId)))

        assert.deepStrictEqual(
          log.landmarks.map(landmark => [landmark.id, landmark.label, landmark.changeId]),
          [
            ['current', 'Current', workingCopy?.changeId ?? null],
            ['trunk-remote', 'main@origin', null],
            ['trunk', 'main', main.changeId],
            ['default', 'Default', workingCopy?.changeId ?? null],
          ],
        )

        const limited = yield* kernel.invoke(vcsLog, { root, limit: 2 })
        assert.strictEqual(limited.revisions.length, 2)
        assert.isTrue(limited.truncated)

        // Owner round 8: hiding empty revisions drops the merge and the second workspace's fresh head, keeps the current
        // one, and lays the lanes out over what is shown.
        const filled = yield* kernel.invoke(vcsLog, { root, hideEmpty: true })
        assert.sameMembers(
          filled.revisions.map(revision => revision.description),
          ['', 'a', 'b', 'base'],
        )
        assert.isTrue(filled.revisions.find(revision => revision.workingCopy)?.empty)
        assert.isTrue(filled.revisions.every(revision => revision.graph.laneCount > revision.graph.lane))

        const onlyA = yield* kernel.invoke(vcsLog, { root, revset: 'feat-a' })
        assert.deepStrictEqual(
          onlyA.revisions.map(revision => revision.description),
          ['a'],
        )
        assert.isTrue(onlyA.revisions[0]?.graph.outgoing[0]?.terminal)

        const shown = yield* kernel.invoke(vcsShow, { root, revision: a.changeId })
        assert.strictEqual(shown.commitId, a.commitId)
        assert.strictEqual(shown.description.trim(), 'a')
        assert.deepStrictEqual(shown.files, [{ path: 'a.txt', status: 'added', additions: 1, deletions: 0 }])
        // Inline code shaped like a revision (a thread id prefix) asks too: no such revision is not-found, not a failed command.
        const missing = yield* kernel.invoke(vcsShow, { root, revision: 'abcdef12' }).pipe(Effect.flip)
        assert.strictEqual(missing._tag, 'VcsRevisionNotFound')
        // DSH's lazy patch: one file's diff, read when a person opens it.
        const patched = yield* kernel.invoke(vcsDiff, { root, revision: a.changeId, path: 'a.txt' })
        assert.include(patched.patch, '+++ b/a.txt')
        assert.include(patched.patch, '+a')
        assert.isFalse(patched.truncated)

        // A folder inside the repository finds it too.
        yield* fs.makeDirectory(path.join(root, 'nested', 'deeper'), { recursive: true })
        const nested = yield* kernel.invoke(vcsLog, { root: path.join(root, 'nested', 'deeper'), limit: 1 })
        assert.strictEqual(nested.root, canonical)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: the menu and drop writes describe, start, duplicate, rebase, bookmark, tag and abandon revisions; git refuses them',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'a\n')
        yield* jj.text(['describe', '-m', 'a'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'b'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'b.txt'), 'b\n')
        // Every revision but jj's root: a head no bookmark names is outside the default view.
        const read = () => kernel.invoke(vcsLog, { root, revset: '~root()' })
        const a = byDescription((yield* read()).revisions, 'a')
        const b = byDescription((yield* read()).revisions, 'b')

        yield* kernel.invoke(vcsDescribe, { root, revision: a.changeId, message: 'a, described' })
        assert.strictEqual(byDescription((yield* read()).revisions, 'a, described').changeId, a.changeId)

        // Rebase moves b (with its descendants) onto a.
        yield* kernel.invoke(vcsRebase, { root, revision: b.changeId, onto: a.changeId })
        const rebased = yield* read()
        assert.deepStrictEqual(byDescription(rebased.revisions, 'b').parents, [byDescription(rebased.revisions, 'a, described').commitId])

        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: b.changeId })
        yield* kernel.invoke(vcsTagSet, { root, name: 'v1', revision: a.changeId })
        const marked = yield* read()
        assert.deepInclude(byDescription(marked.revisions, 'b').bookmarks, { name: 'feature', remote: null })
        assert.include(byDescription(marked.revisions, 'a, described').tags, 'v1')
        // A bookmark moves backwards too, as a drop onto an older revision asks.
        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: a.changeId })
        assert.deepInclude(byDescription((yield* read()).revisions, 'a, described').bookmarks, { name: 'feature', remote: null })

        yield* kernel.invoke(vcsDuplicate, { root, revision: b.changeId })
        assert.strictEqual((yield* read()).revisions.filter(revision => revision.description === 'b').length, 2)
        yield* kernel.invoke(vcsNew, { root, revision: a.changeId })
        const started = (yield* read()).revisions.find(revision => revision.workingCopy)
        assert.deepStrictEqual(started?.parents, [byDescription((yield* read()).revisions, 'a, described').commitId])
        yield* kernel.invoke(vcsEdit, { root, revision: b.changeId })
        assert.strictEqual((yield* read()).revisions.find(revision => revision.workingCopy)?.changeId, b.changeId)
        yield* kernel.invoke(vcsRevert, { root, revision: b.changeId })
        assert.isDefined((yield* read()).revisions.find(revision => revision.description.startsWith('Revert')))

        // A tag makes a revision immutable in jj: abandoning it is refused with jj's reason; a plain copy goes.
        const protectedOne = yield* kernel.invoke(vcsAbandon, { root, revision: a.changeId, confirm: true }).pipe(Effect.exit)
        assert.include(JSON.stringify(protectedOne), 'jj protects it')
        const copy = (yield* read()).revisions.find(revision => revision.description === 'b' && revision.changeId !== b.changeId)
        assert.isDefined(copy)
        yield* kernel.invoke(vcsAbandon, { root, revision: copy?.changeId ?? '', confirm: true })
        assert.strictEqual((yield* read()).revisions.filter(revision => revision.description === 'b').length, 1)

        const gitRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-' })
        yield* initGitRepo(gitRoot)
        const refused = yield* kernel.invoke(vcsEdit, { root: gitRoot, revision: 'HEAD' }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'VcsUnsupported')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'vcs.abandon.set: the revisions that may go leave in one press, and the trunk’s and another workspace’s stay, untouched',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // main ← one ← two ← three, and a second workspace whose working copy sits on `two`.
        yield* fs.writeFileString(path.join(root, 'one.txt'), 'one\n')
        yield* jj.text(['describe', '-m', 'one'], { cwd: root })
        yield* jj.text(['new', '-m', 'two'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'two.txt'), 'two\n')
        const twoChange = (yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'change_id'], { cwd: root })).trim()
        yield* jj.text(['new', '-m', 'three'], { cwd: root })
        const threeChange = (yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'change_id'], { cwd: root })).trim()
        const second = `${root}-second`
        yield* Effect.addFinalizer(() => fs.remove(second, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'second', '-r', twoChange, second], { cwd: root })
        // Its working copy sits on `two`, so that revision belongs to a workspace that is not the one looking.
        yield* jj.text(['edit', twoChange], { cwd: second })
        // Two more revisions above the trunk, each on its own bookmark so the view lists them beside `two`: one leaves
        // with `one`, the other proves that a stale id costs only its own answer. The checkout stays on top of `three`.
        for (const name of ['four', 'five']) {
          yield* jj.text(['new', 'main', '-m', name], { cwd: root })
          yield* fs.writeFileString(path.join(root, `${name}.txt`), `${name}\n`)
          yield* jj.text(['describe', '-m', name], { cwd: root })
          yield* jj.text(['bookmark', 'create', name, '-r', '@'], { cwd: root })
        }
        yield* jj.text(['new', threeChange], { cwd: root })

        const log = yield* kernel.invoke(vcsLog, { root })
        const main = byDescription(log.revisions, 'base')
        const one = byDescription(log.revisions, 'one')
        const two = byDescription(log.revisions, 'two')
        const three = byDescription(log.revisions, 'three')
        const four = byDescription(log.revisions, 'four')
        assert.isTrue(two.workspaces.some(workspace => workspace.name === 'second'))
        // One guard, in one place: what the row, the bar and the operation refuse. A revision the trunk holds is
        // immutable (the panel's system test proves that one, on a repository with a remote trunk); this one is held.
        assert.strictEqual(rewriteRefusal(two), 'it is held by workspace second')
        assert.strictEqual(rewriteRefusal(three), '')
        assert.strictEqual(rewriteRefusal(one), '')
        assert.strictEqual(rewriteRefusal(four), '')

        // Two that may go leave in one press, and the one a workspace holds stays with the reason.
        const answer = yield* kernel.invoke(vcsAbandonSet, {
          root,
          revisions: [one.changeId, two.changeId, four.changeId],
          confirm: true,
        })
        assert.deepStrictEqual(answer.abandoned, [one.changeId, four.changeId])
        assert.deepStrictEqual(
          answer.failed.map(each => each.revision),
          [two.changeId],
        )
        assert.match(answer.failed[0]?.message ?? '', /held by workspace second/u)

        // A refused revision is not touched: the second workspace keeps its working copy. Its commit id moves with the
        // parent jj gave it once `one` left, which is what a descendant's rewrite means; the revision is the same one.
        const after = yield* kernel.invoke(vcsLog, { root })
        assert.strictEqual(byDescription(after.revisions, 'base').commitId, main.commitId)
        assert.strictEqual(byDescription(after.revisions, 'two').changeId, two.changeId)
        assert.deepStrictEqual(
          byDescription(after.revisions, 'two').workspaces.map(workspace => workspace.name),
          ['second'],
        )
        // The ones that may go left, and everything above them moved onto their parents.
        assert.isUndefined(after.revisions.find(revision => revision.description === 'one'))
        assert.isUndefined(after.revisions.find(revision => revision.description === 'four'))
        assert.deepStrictEqual(byDescription(after.revisions, 'two').parents, [main.commitId])

        // One `jj abandon` for the press, so ONE `vcs.undo` brings both of them back — the whole point of one command.
        yield* kernel.invoke(vcsUndo, { root })
        const restored = yield* kernel.invoke(vcsLog, { root })
        assert.strictEqual(byDescription(restored.revisions, 'one').changeId, one.changeId)
        assert.strictEqual(byDescription(restored.revisions, 'four').changeId, four.changeId)
        assert.deepStrictEqual(
          byDescription(restored.revisions, 'two').workspaces.map(workspace => workspace.name),
          ['second'],
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'vcs.abandon.set: a stale id costs only its own answer, one revision counted twice leaves once, and the single abandon refuses what a workspace holds',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        yield* fs.writeFileString(path.join(root, 'free.txt'), 'free\n')
        yield* jj.text(['describe', '-m', 'free'], { cwd: root })
        yield* jj.text(['new', '-m', 'held'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'held.txt'), 'held\n')
        yield* jj.text(['describe', '-m', 'held'], { cwd: root })
        const heldChange = (yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'change_id'], { cwd: root })).trim()
        // This checkout moves off it, so the revision belongs to the second workspace alone.
        yield* jj.text(['new'], { cwd: root })
        const second = `${root}-second`
        yield* Effect.addFinalizer(() => fs.remove(second, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'second', '-r', heldChange, second], { cwd: root })
        yield* jj.text(['edit', heldChange], { cwd: second })

        const log = yield* kernel.invoke(vcsLog, { root })
        const free = byDescription(log.revisions, 'free')
        const held = byDescription(log.revisions, 'held')
        assert.strictEqual(rewriteRefusal(held), 'it is held by workspace second')

        // A full commit id no repository holds: a short one could be a prefix of a real change id, and jj resolves it.
        const nowhere = 'ffffffffffffffffffffffffffffffffffffffff'
        const answer = yield* kernel.invoke(vcsAbandonSet, { root, revisions: [free.changeId, nowhere, free.changeId], confirm: true })
        assert.deepStrictEqual(answer.abandoned, [free.changeId])
        assert.deepStrictEqual(
          answer.failed.map(each => each.revision),
          [nowhere],
        )
        assert.match(answer.failed[0]?.message ?? '', /not in this repository any more/u)
        const after = yield* kernel.invoke(vcsLog, { root })
        assert.isUndefined(after.revisions.find(revision => revision.description === 'free'))

        // The one-revision operation answers the same guard in the same words, and writes nothing.
        const refused = yield* kernel.invoke(vcsAbandon, { root, revision: held.changeId, confirm: true }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'it is held by workspace second')
        assert.strictEqual(byDescription((yield* kernel.invoke(vcsLog, { root })).revisions, 'held').changeId, held.changeId)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'vcs.describe.set: one press gives the revisions that may be rewritten one description, the held one keeps its own, and one undo brings them back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // main ← one ← two ← held, and a second workspace whose working copy sits on `held`.
        for (const name of ['one', 'two', 'held']) {
          yield* fs.writeFileString(path.join(root, `${name}.txt`), `${name}\n`)
          yield* jj.text(['describe', '-m', name], { cwd: root })
          yield* jj.text(['new'], { cwd: root })
        }
        const log = yield* kernel.invoke(vcsLog, { root })
        const one = byDescription(log.revisions, 'one')
        const two = byDescription(log.revisions, 'two')
        const held = byDescription(log.revisions, 'held')
        const second = `${root}-second`
        yield* Effect.addFinalizer(() => fs.remove(second, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'second', '-r', held.changeId, second], { cwd: root })
        yield* jj.text(['edit', held.changeId], { cwd: second })

        const nowhere = 'ffffffffffffffffffffffffffffffffffffffff'
        const answer = yield* kernel.invoke(vcsDescribeSet, {
          root,
          revisions: [one.changeId, held.changeId, two.changeId, nowhere, one.changeId],
          message: 'wip: split later',
        })
        assert.deepStrictEqual(answer.described, [one.changeId, two.changeId])
        assert.deepStrictEqual(
          answer.failed.map(each => each.revision),
          [held.changeId, nowhere],
        )
        assert.match(answer.failed[0]?.message ?? '', /kept its description: it is held by workspace second/u)

        const after = (yield* kernel.invoke(vcsLog, { root })).revisions
        const descriptionOf = (changeId: string) => after.find(revision => revision.changeId === changeId)?.description
        assert.strictEqual(descriptionOf(one.changeId), 'wip: split later')
        assert.strictEqual(descriptionOf(two.changeId), 'wip: split later')
        assert.strictEqual(descriptionOf(held.changeId), 'held')

        // One `jj describe` for the press, so ONE `vcs.undo` brings both earlier descriptions back.
        yield* kernel.invoke(vcsUndo, { root })
        const restored = (yield* kernel.invoke(vcsLog, { root })).revisions
        assert.strictEqual(restored.find(revision => revision.changeId === one.changeId)?.description, 'one')
        assert.strictEqual(restored.find(revision => revision.changeId === two.changeId)?.description, 'two')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'vcs.abandon: takes the revision a bookmark or `@` names, and refuses a reference that names several',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // A bookmark names one revision, and `RevisionRef` promises bookmarks as well as ids.
        yield* fs.writeFileString(path.join(root, 'by-bookmark.txt'), 'x\n')
        yield* jj.text(['describe', '-m', 'by bookmark'], { cwd: root })
        yield* jj.text(['bookmark', 'create', 'pick-me', '-r', '@'], { cwd: root })
        yield* jj.text(['new', '-m', 'above'], { cwd: root })
        const picked = byDescription((yield* kernel.invoke(vcsLog, { root })).revisions, 'by bookmark')
        const working = (yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.workingCopy)
        assert.isDefined(working)

        // A reference that names two revisions is refused in words, and moves nothing: never silently the first one.
        const refused = yield* kernel.invoke(vcsAbandon, { root, revision: '@ | @-', confirm: true }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'names 2 revisions')
        assert.isDefined((yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.changeId === working?.changeId))

        // `@` names this checkout's own revision, and the bookmark names the one it points at.
        yield* kernel.invoke(vcsAbandon, { root, revision: 'pick-me', confirm: true })
        assert.isUndefined(
          (yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.changeId === picked.changeId),
          'the bookmark named that revision and it left',
        )
        yield* kernel.invoke(vcsAbandon, { root, revision: '@', confirm: true })
        assert.isUndefined(
          (yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.changeId === working?.changeId),
          '`@` named the working copy and it left',
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'vcs.abandon: the working copy leaves with a file no jj command has seen, alone and in a set of two, and one undo brings it back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // A second revision that may leave with it.
        yield* fs.writeFileString(path.join(root, 'sibling.txt'), 'sibling\n')
        yield* jj.text(['describe', '-m', 'sibling'], { cwd: root })
        yield* jj.text(['new', '-m', 'the draft holder'], { cwd: root })
        const before = yield* kernel.invoke(vcsLog, { root })
        const holder = before.revisions.find(revision => revision.workingCopy)
        const sibling = byDescription(before.revisions, 'sibling')
        assert.isDefined(holder)
        // The edit is on disk and no jj command has recorded it: `jj abandon` snapshots first, which gives the working
        // copy a new commit id, so the commit id read above belongs to a revision jj no longer shows.
        yield* fs.writeFileString(path.join(root, 'draft.txt'), 'draft\n')
        yield* kernel.invoke(vcsAbandon, { root, revision: holder?.changeId ?? '', confirm: true })
        assert.isUndefined(
          (yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.changeId === holder?.changeId),
          'the working copy revision left',
        )
        assert.isFalse(yield* fs.exists(path.join(root, 'draft.txt')), 'its file left with it')
        yield* kernel.invoke(vcsUndo, { root })
        const restored = yield* kernel.invoke(vcsLog, { root })
        assert.isDefined(
          restored.revisions.find(revision => revision.changeId === holder?.changeId),
          'one undo brings it back',
        )
        assert.strictEqual(yield* fs.readFileString(path.join(root, 'draft.txt')), 'draft\n', 'with the file it held')

        // The same in one press over two revisions: both leave, one `vcs.undo` brings both back.
        yield* fs.writeFileString(path.join(root, 'draft-two.txt'), 'two\n')
        const answer = yield* kernel.invoke(vcsAbandonSet, {
          root,
          revisions: [holder?.changeId ?? '', sibling.changeId],
          confirm: true,
        })
        assert.deepStrictEqual([...answer.abandoned].sort(), [holder?.changeId ?? '', sibling.changeId].sort())
        assert.deepStrictEqual(answer.failed, [])
        const gone = yield* kernel.invoke(vcsLog, { root })
        assert.isUndefined(
          gone.revisions.find(revision => revision.changeId === holder?.changeId),
          'the working copy left',
        )
        assert.isUndefined(
          gone.revisions.find(revision => revision.changeId === sibling.changeId),
          'the sibling left',
        )
        assert.isFalse(yield* fs.exists(path.join(root, 'draft-two.txt')), 'the working copy took its file')
        yield* kernel.invoke(vcsUndo, { root })
        const both = yield* kernel.invoke(vcsLog, { root })
        assert.isDefined(
          both.revisions.find(revision => revision.changeId === holder?.changeId),
          'one undo brings both back',
        )
        assert.isDefined(
          both.revisions.find(revision => revision.changeId === sibling.changeId),
          'one undo brings both back',
        )
        assert.strictEqual(yield* fs.readFileString(path.join(root, 'draft-two.txt')), 'two\n', 'with the file it held')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: push and fetch against a remote, then undo the last operation',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const git = yield* testGit
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-remote-' })
        yield* git.text(['init', '--bare', '-b', 'main', remote], { cwd: remote })
        yield* jj.text(['git', 'remote', 'add', 'origin', remote], { cwd: root })

        const pushed = yield* kernel.invoke(vcsPush, { root, bookmark: 'main', confirm: true })
        assert.include(pushed.output, 'main')
        assert.strictEqual(yield* git.text(['log', '-1', '--format=%s', 'main'], { cwd: remote }), 'base')

        const fetched = yield* kernel.invoke(vcsFetch, { root })
        assert.strictEqual(fetched.vcs, 'jj')
        const log = yield* kernel.invoke(vcsLog, { root })
        const main = byDescription(log.revisions, 'base')
        assert.sameDeepMembers(
          [...main.bookmarks],
          [
            { name: 'main', remote: null },
            { name: 'main', remote: 'git' },
            { name: 'main', remote: 'origin' },
          ],
        )
        assert.strictEqual(log.landmarks.find(landmark => landmark.id === 'trunk-remote')?.changeId, main.changeId)

        // Undo the description below: the log reads it back as it was.
        yield* jj.text(['describe', '-m', 'described'], { cwd: root })
        assert.isDefined((yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.description === 'described'))
        const undone = yield* kernel.invoke(vcsUndo, { root })
        assert.include(undone.output, 'Undid operation')
        assert.isUndefined((yield* kernel.invoke(vcsLog, { root })).revisions.find(revision => revision.description === 'described'))

        // A repository that is not one: the one next step names the root to pass.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-not-a-repo-' })
        const refused = yield* kernel.invoke(vcsLog, { root: path.join(outside) }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'VcsRepositoryNotFound')
        assert.include(JSON.stringify(refused), '--root <path>')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: push and fetch against a remote',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const git = yield* testGit
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-remote-' })
        const { root } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-remote-' })
        yield* git.text(['init', '--bare', '-b', 'main', remote], { cwd: remote })
        yield* git.text(['remote', 'add', 'origin', remote], { cwd: root })

        const pushed = yield* kernel.invoke(vcsPush, { root, bookmark: 'main', confirm: true })
        assert.strictEqual(pushed.vcs, 'git')
        const localMain = yield* git.text(['rev-parse', 'main'], { cwd: root })
        assert.strictEqual(yield* git.text(['rev-parse', 'main'], { cwd: remote }), localMain)

        const clone = path.join(parent, 'clone')
        yield* git.text(['clone', remote, clone], { cwd: parent })
        yield* fs.writeFileString(path.join(clone, 'next.txt'), 'next\n')
        yield* git.text(['add', '-A'], { cwd: clone })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'next'], { cwd: clone })
        yield* git.text(['push', 'origin', 'main'], { cwd: clone })
        const next = yield* git.text(['rev-parse', 'main'], { cwd: clone })
        assert.notStrictEqual(next, localMain)
        const before = yield* git.text(['rev-parse', 'refs/remotes/origin/main'], { cwd: root })
        assert.strictEqual(before, localMain)

        const fetched = yield* kernel.invoke(vcsFetch, { root })
        assert.strictEqual(fetched.vcs, 'git')
        assert.strictEqual(yield* git.text(['rev-parse', 'refs/remotes/origin/main'], { cwd: root }), next)

        const named = yield* kernel.invoke(vcsFetch, { root, remote: 'origin' })
        assert.strictEqual(named.vcs, 'git')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: branches, remote branches, tags, worktrees, empty commits and the lanes of a merge; undo refuses',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-history-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const commit = (message: string) => git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-m', message], { cwd: root })
        yield* git.text(['tag', 'v1'], { cwd: root })
        yield* git.text(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root })
        yield* git.text(['checkout', '-b', 'feature'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'feature.txt'), 'feature\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* commit('feature work')
        yield* git.text(['checkout', 'main'], { cwd: root })
        yield* commit('main empty')
        yield* git.text(['-c', 'commit.gpgsign=false', 'merge', '--no-ff', '--no-edit', '-m', 'merge feature', 'feature'], { cwd: root })
        yield* git.text(['worktree', 'add', '-b', 'side', path.join(parent, 'side-tree'), 'v1'], { cwd: root })

        const log = yield* kernel.invoke(vcsLog, { root })
        assert.strictEqual(log.vcs, 'git')
        assertTopological(log.revisions)
        const base = byDescription(log.revisions, 'base')
        const feature = byDescription(log.revisions, 'feature work')
        const empty = byDescription(log.revisions, 'main empty')
        const merge = byDescription(log.revisions, 'merge feature')

        assert.sameDeepMembers(
          [...base.bookmarks],
          [
            { name: 'side', remote: null },
            { name: 'main', remote: 'origin' },
          ],
        )
        assert.deepStrictEqual(base.tags, ['v1'])
        assert.deepStrictEqual(base.workspaces, [{ name: 'side-tree', label: 'side-tree', thread: null }])
        assert.deepStrictEqual(merge.bookmarks, [{ name: 'main', remote: null }])
        assert.deepStrictEqual(merge.workspaces, [{ name: 'app', label: 'app', thread: null }])
        assert.isTrue(merge.workingCopy)
        assert.isFalse(base.workingCopy)
        assert.deepStrictEqual(feature.bookmarks, [{ name: 'feature', remote: null }])
        assert.isTrue(empty.empty)
        assert.isFalse(feature.empty)
        assert.strictEqual(merge.changeId, merge.commitId)

        assert.strictEqual(merge.graph.lane, 0)
        assert.strictEqual(merge.graph.outgoing.length, 2)
        assert.notStrictEqual(feature.graph.lane, empty.graph.lane)

        assert.deepStrictEqual(
          log.landmarks.map(landmark => [landmark.id, landmark.label, landmark.changeId]),
          [
            ['current', 'Current', merge.changeId],
            ['trunk-remote', 'main@origin', base.changeId],
            ['trunk', 'main', merge.changeId],
            ['default', 'Default', merge.changeId],
          ],
        )

        const range = yield* kernel.invoke(vcsLog, { root, revset: 'main..feature' })
        assert.deepStrictEqual(
          range.revisions.map(revision => revision.description),
          [],
        )
        const featureOnly = yield* kernel.invoke(vcsLog, { root, revset: 'v1..feature' })
        assert.deepStrictEqual(
          featureOnly.revisions.map(revision => revision.description),
          ['feature work'],
        )

        const shown = yield* kernel.invoke(vcsShow, { root, revision: feature.commitId })
        assert.strictEqual(shown.description, 'feature work')
        const missing = yield* kernel.invoke(vcsShow, { root, revision: 'abcdef12' }).pipe(Effect.flip)
        assert.strictEqual(missing._tag, 'VcsRevisionNotFound')
        assert.deepStrictEqual(shown.files, [{ path: 'feature.txt', status: 'added', additions: 1, deletions: 0 }])
        assert.include((yield* kernel.invoke(vcsDiff, { root, revision: feature.commitId })).patch, '+++ b/feature.txt')

        const refused = yield* kernel.invoke(vcsUndo, { root }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        assert.include(JSON.stringify(refused), 'VcsUnsupported')
        assert.include(JSON.stringify(refused), 'git reflog')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: uncommitted changes are the top row @ with their files and patches; branch, tag and revert write, jj-only rewrites refuse',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-graph-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'one\ntwo\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'add a'], { cwd: root })

        // A clean tree: HEAD is the working copy and no `@` row is listed.
        const clean = yield* kernel.invoke(vcsLog, { root })
        assert.isUndefined(clean.revisions.find(revision => revision.changeId === '@'))
        assert.strictEqual(byDescription(clean.revisions, 'add a').workingCopy, true)

        // Staged, unstaged and untracked changes: one `@` row on top of HEAD, the working copy. `hideLanded: false` keeps the
        // trunk's ancestors in the list, which this case reads below (the next test reads the default view without them).
        yield* fs.writeFileString(path.join(root, 'a.txt'), 'one\nTWO\nthree\n')
        yield* fs.writeFileString(path.join(root, 'staged.txt'), 'staged\n')
        yield* git.text(['add', 'staged.txt'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'new.txt'), 'new\n')
        const dirty = yield* kernel.invoke(vcsLog, { root, hideLanded: false, limit: 2 })
        const head = byDescription(dirty.revisions, 'add a')
        const uncommitted = dirty.revisions[0]
        assert.strictEqual(uncommitted?.changeId, '@')
        assert.strictEqual(uncommitted?.description, 'Uncommitted changes')
        assert.deepStrictEqual(uncommitted?.parents, [head.commitId])
        assert.isTrue(uncommitted?.workingCopy)
        assert.isFalse(head.workingCopy)
        // The row comes on top of the limit: two commits still listed.
        assert.strictEqual(dirty.revisions.length, 3)
        assert.strictEqual(dirty.landmarks.find(landmark => landmark.id === 'current')?.changeId, '@')
        assertTopological(dirty.revisions)

        const shown = yield* kernel.invoke(vcsShow, { root, revision: '@' })
        assert.sameDeepMembers(
          [...shown.files],
          [
            { path: 'a.txt', status: 'modified', additions: 2, deletions: 1 },
            { path: 'staged.txt', status: 'added', additions: 1, deletions: 0 },
            { path: 'new.txt', status: 'added', additions: 1, deletions: 0 },
          ],
        )
        const untrackedPatch = yield* kernel.invoke(vcsDiff, { root, revision: '@', path: 'new.txt' })
        assert.include(untrackedPatch.patch, '+new')
        assert.notInclude(untrackedPatch.patch, 'a.txt')
        assert.include((yield* kernel.invoke(vcsDiff, { root, revision: '@', path: 'a.txt' })).patch, '+TWO')

        // Branch and tag: created, then moved backwards; a ref on `@` is refused with the next step.
        const base = byDescription(dirty.revisions, 'base')
        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: head.commitId })
        yield* kernel.invoke(vcsTagSet, { root, name: 'v1', revision: head.commitId })
        const marked = yield* kernel.invoke(vcsLog, { root })
        assert.deepInclude(byDescription(marked.revisions, 'add a').bookmarks, { name: 'feature', remote: null })
        assert.include(byDescription(marked.revisions, 'add a').tags, 'v1')
        yield* kernel.invoke(vcsBookmarkSet, { root, name: 'feature', revision: base.commitId })
        yield* kernel.invoke(vcsTagSet, { root, name: 'v1', revision: base.commitId })
        const moved = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.deepInclude(byDescription(moved.revisions, 'base').bookmarks, { name: 'feature', remote: null })
        assert.include(byDescription(moved.revisions, 'base').tags, 'v1')
        const onUncommitted = yield* kernel.invoke(vcsBookmarkSet, { root, name: 'nope', revision: '@' }).pipe(Effect.exit)
        assert.include(JSON.stringify(onUncommitted), 'git commit')

        // Revert needs a clean tree: commit the rest, then revert that commit as a new one on HEAD.
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--author', 'ada@example.test <ada@example.test>', '-m', 'more'], { cwd: root })
        const more = byDescription((yield* kernel.invoke(vcsLog, { root })).revisions, 'more')
        // A name that is an email address never leaves the server.
        assert.strictEqual(more.author, '')
        assert.notStrictEqual(byDescription(dirty.revisions, 'add a').author, '')
        yield* kernel.invoke(vcsRevert, { root, revision: more.commitId })
        const reverted = yield* kernel.invoke(vcsLog, { root, limit: 1 })
        assert.match(reverted.revisions[0]?.description ?? '', /^Revert "more"/)
        assert.isUndefined(reverted.revisions.find(revision => revision.changeId === '@'))

        for (const refused of [
          kernel.invoke(vcsRebase, { root, revision: head.commitId, onto: base.commitId }),
          kernel.invoke(vcsAbandon, { root, revision: head.commitId, confirm: true }),
          kernel.invoke(vcsDescribe, { root, revision: head.commitId, message: 'x' }),
        ]) {
          const exit = yield* Effect.exit(refused)
          assert.isTrue(Exit.isFailure(exit))
          assert.include(JSON.stringify(exit), 'VcsUnsupported')
        }
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: the revisions the trunk already holds are hidden by default, and `hideLanded: false` lists them again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        // base (main) ← mid, main moves onto it, and the working copy sits on top: base is land last shipped.
        yield* jj.text(['new', 'main', '-m', 'mid'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'mid.txt'), 'mid\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', '-m', 'top'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'top.txt'), 'top\n')

        const hidden = yield* kernel.invoke(vcsLog, { root })
        assert.deepStrictEqual(
          hidden.revisions.map(revision => revision.description),
          ['top', 'mid'],
        )
        // The trunk's own head stays, so the side branches have a line to join; the base it already holds is gone.
        assert.strictEqual(hidden.revisions.at(-1)?.description, 'mid')
        assert.strictEqual(hidden.landmarks.find(landmark => landmark.id === 'trunk')?.changeId, hidden.revisions.at(-1)?.changeId)
        assert.strictEqual(hidden.landmarks.find(landmark => landmark.id === 'current')?.changeId, hidden.revisions[0]?.changeId)
        assert.include(hidden.revset, 'bookmarks("main")')
        // The panel says what it left out: base, the one revision Show landed adds.
        assert.strictEqual(hidden.landedHidden, 1)

        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.deepStrictEqual(
          shown.revisions.map(revision => revision.description),
          ['top', 'mid', 'base'],
        )
        assert.strictEqual(shown.landedHidden, 0)
        // A revset a caller names is the view, whatever `hideLanded` says.
        const named = yield* kernel.invoke(vcsLog, { root, revset: '::main ~ root()' })
        assert.deepStrictEqual(
          named.revisions.map(revision => revision.description),
          ['mid', 'base'],
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    "jj: the workspaces of one repository share one read of the trunk's titles",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const scratch = yield* fs.makeTempDirectoryScoped()
        const calls = path.join(scratch, 'calls')
        const wrapper = path.join(scratch, 'jj-wrapper')
        yield* fs.writeFileString(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\nexec "${yield* executable('jj')}" "$@"\n`)
        yield* fs.chmod(wrapper, 0o755)
        const second = `${root}-second`
        yield* Effect.addFinalizer(() => fs.remove(second, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'second', '-r', 'main', second], { cwd: root })
        const kernel = yield* workspaceKernel({ command: wrapper })

        yield* kernel.invoke(vcsLog, { root })
        yield* kernel.invoke(vcsLog, { root: second })

        // Each workspace root kept its own copy of the same titles: on serve, 1.35 MB per workspace the panel opened.
        const trunkReads = (yield* fs.readFileString(calls)).split('\n').filter(line => line.includes('commit_id ++ "\\t" ++ description.first_line()'))
        assert.lengthOf(trunkReads, 1)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: work the trunk landed under new commit ids is hidden by default, unless unlanded work is stacked on it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        // alone and under, each on its own bookmark; stacked (never landed) on under; an idle workspace parked on alone.
        yield* jj.text(['new', 'main', '-m', 'alone'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'alone.txt'), 'alone\n')
        yield* jj.text(['bookmark', 'create', 'alone', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'under'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'under.txt'), 'under\n')
        yield* jj.text(['new', '-m', 'stacked'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'stacked.txt'), 'stacked\n')
        yield* jj.text(['bookmark', 'create', 'stack', '-r', '@'], { cwd: root })
        const idle = `${root}-idle`
        yield* Effect.addFinalizer(() => fs.remove(idle, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'idle', '-r', 'alone', idle], { cwd: root })
        // The land queue lands copies: the same descriptions on main under new commit ids, then main edits alone.txt again.
        yield* jj.text(['new', 'main', '-m', 'alone'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'alone.txt'), 'alone\n')
        yield* jj.text(['new', '-m', 'under'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'under.txt'), 'under\n')
        yield* jj.text(['new', '-m', 'later'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'alone.txt'), 'alone, edited later\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })
        const alone = yield* commitOf('alone')
        const under = yield* commitOf('stack-')
        const stacked = yield* commitOf('stack')
        const idleHead = yield* commitOf('idle@')
        const trunkHead = yield* commitOf('main')
        const current = yield* commitOf('@')

        const hidden = yield* kernel.invoke(vcsLog, { root })
        const hiddenIds = hidden.revisions.map(revision => revision.commitId)
        // The landed copy and the empty workspace parked on it leave; under stays, because stacked builds on it.
        assert.sameMembers(hiddenIds, [current, stacked, under, trunkHead])
        assertTopological(hidden.revisions)
        // base and main's own alone and under copies (the trunk's ancestors), plus alone and the idle workspace's head.
        assert.strictEqual(hidden.landedHidden, 5)
        // The copies leave after the read, which reads on until `limit` revisions are left to list.
        const limited = yield* kernel.invoke(vcsLog, { root, limit: 3 })
        assert.lengthOf(limited.revisions, 3)
        assert.isTrue(limited.truncated)
        assert.includeMembers(
          hiddenIds,
          limited.revisions.map(revision => revision.commitId),
        )

        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        const shownIds = shown.revisions.map(revision => revision.commitId)
        assert.includeMembers(shownIds, [current, stacked, under, trunkHead, alone, idleHead])
        assert.strictEqual(shown.landedHidden, 0)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: work whose title the trunk holds with a different change stays listed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        yield* jj.text(['new', 'main', '-m', 'same title'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'work\n')
        yield* jj.text(['bookmark', 'create', 'work', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main', '-m', 'same title'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'another change\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })
        const work = yield* commitOf('work')

        const view = yield* kernel.invoke(vcsLog, { root })
        assert.include(
          view.revisions.map(revision => revision.commitId),
          work,
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    "jj: another workspace's empty described working copy stays listed when the trunk holds an empty commit with its title",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        yield* jj.text(['new', 'main', '-m', 'wip'], { cwd: root })
        yield* jj.text(['new', '-m', 'later'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'later.txt'), 'later\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        const agent = `${root}-agent`
        yield* Effect.addFinalizer(() => fs.remove(agent, { recursive: true, force: true }).pipe(Effect.ignore))
        yield* jj.text(['workspace', 'add', '--name', 'agent', '-r', 'main', agent], { cwd: root })
        yield* jj.text(['describe', '-m', 'wip', '-r', 'agent@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })
        const agentHead = yield* commitOf('agent@')

        const view = yield* kernel.invoke(vcsLog, { root })
        assert.include(
          view.revisions.map(revision => revision.commitId),
          agentHead,
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj: a landed copy that folded regenerated paths and a copy-only edit is hidden, while a different source edit stays',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* workspaceKernel()
        const commitOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), id => id.trim())
        const write = (file: string, text: string) =>
          Effect.gen(function* () {
            const full = path.join(root, file)
            yield* fs.makeDirectory(path.dirname(full), { recursive: true })
            yield* fs.writeFileString(full, text)
          })

        // Candidate work only edits src/app.ts; the copy on main also folds a regenerated page and a VISION edit.
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'one\n')
        yield* jj.text(['bookmark', 'create', 'work', '-r', '@'], { cwd: root })
        const work = yield* commitOf('work')
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'one\n')
        yield* write('docs/reference/commands.md', 'generated copy\n')
        yield* write('VISION.md', 'vision copy\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })

        // A second candidate edits a source path differently from the copy that shares its title: it stays to land.
        yield* jj.text(['new', 'main', '-m', 'fix: other change'], { cwd: root })
        yield* write('src/app.ts', 'two\n')
        yield* jj.text(['bookmark', 'create', 'other', '-r', '@'], { cwd: root })
        const other = yield* commitOf('other')
        yield* jj.text(['new', 'main', '-m', 'fix: other change'], { cwd: root })
        yield* write('src/app.ts', 'three\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const hidden = yield* kernel.invoke(vcsLog, { root })
        const hiddenIds = hidden.revisions.map(revision => revision.commitId)
        assert.notInclude(hiddenIds, work)
        assert.include(hiddenIds, other)
        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.include(
          shown.revisions.map(revision => revision.commitId),
          work,
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: the commits the remote trunk already holds are hidden by default, and `hideLanded: false` lists them again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-landed-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const commit = (message: string) => git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-m', message], { cwd: root })
        // base ← mid, the remote trunk sits on mid, and top lands locally on top of it: base is shipped.
        yield* commit('mid')
        yield* git.text(['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: root })
        yield* commit('top')

        const hidden = yield* kernel.invoke(vcsLog, { root })
        assert.deepStrictEqual(
          hidden.revisions.map(revision => revision.description),
          ['top', 'mid'],
        )
        assert.include(hidden.revset, '--not refs/remotes/origin/main^@')
        assert.strictEqual(hidden.landedHidden, 1)
        assert.strictEqual(hidden.landmarks.find(landmark => landmark.id === 'trunk-remote')?.changeId, hidden.revisions.at(-1)?.changeId)

        const shown = yield* kernel.invoke(vcsLog, { root, hideLanded: false })
        assert.deepStrictEqual(
          shown.revisions.map(revision => revision.description),
          ['top', 'mid', 'base'],
        )
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: origin/main wins over a newer origin/master for the remote trunk',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-trunk-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const base = (yield* git.text(['rev-parse', 'HEAD'], { cwd: root })).trim()
        const commit = (message: string, date: string) =>
          git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '--allow-empty', '-m', message], {
            cwd: root,
            environment: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
          })
        yield* commit('main', '2026-01-01T00:00:00Z')
        const mainCommit = (yield* git.text(['rev-parse', 'HEAD'], { cwd: root })).trim()
        yield* git.text(['update-ref', 'refs/remotes/origin/main', mainCommit], { cwd: root })
        yield* git.text(['switch', '--detach', base], { cwd: root })
        yield* commit('master', '2026-01-02T00:00:00Z')
        yield* git.text(['update-ref', 'refs/remotes/origin/master', 'HEAD'], { cwd: root })

        const log = yield* kernel.invoke(vcsLog, { root })
        const remote = log.landmarks.find(landmark => landmark.id === 'trunk-remote')
        assert.strictEqual(remote?.label, 'main@origin')
        assert.strictEqual(remote?.changeId, mainCommit)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'jj backend off: a colocated checkout reads through git',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* workspaceKernel({ vcsJj: false })
        const log = yield* kernel.invoke(vcsLog, { root })
        assert.strictEqual(log.vcs, 'git')
        assert.isDefined(log.revisions.find(revision => revision.description === 'base'))
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
