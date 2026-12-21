import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { workspacesCreate } from '../src/contracts.ts'
import { vcsGraphPlugin } from '../src/index.ts'
import { vcsResolveSource, vcsSnapshot, vcsSnapshotRelease } from '../src/vcs-source-contracts.ts'
import { asThread, executable, initGitRepo, initRepo, initRepoAt, services, workspaceKernel } from './harness.ts'

/** The harness's child environment (not exported there): an identity for jj and git, no user config. */
const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local', JJ_CONFIG: '/dev/null' }
const gitEnvironment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

/** The VCS graph alone, its snapshot cache in a scratch folder: no thread records, nothing under the real home. */
const sourceKernel = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const cache = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-cache-' }), 'vcs-snapshots')
  const kernel = yield* makeKernelWithBus([
    vcsGraphPlugin({ command: yield* executable('jj'), git: { command: yield* executable('git') }, environment: gitEnvironment, snapshotDirectory: cache }),
  ])

  return { kernel, cache }
})

const paths = (files: ReadonlyArray<{ readonly path: string; readonly status: string }>) => files.map(file => `${file.status} ${file.path}`).sort()

/**
 * The code viewer's sources (research/code-viewer-2026-12-20.md, slice 1) against repositories the installed `jj` and
 * `git` make in a temporary folder: each source resolves to pinned sides and the files between them, the fork point keeps
 * what the base gained since out of a range, and a snapshot is the live checkout or a read-only export of the commit.
 */
describe('vcs sources', () => {
  it.live(
    'jj: a revision against its parent, a range and a change set from their fork point, a file without a base',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const { kernel } = yield* sourceKernel
        const ids = (revision: string) =>
          jj.text(['log', '--no-graph', '-r', revision, '-T', 'change_id ++ " " ++ commit_id'], { cwd: root }).pipe(Effect.map(line => line.split(' ')))

        yield* fs.makeDirectory(path.join(root, 'src'))
        yield* fs.writeFileString(path.join(root, 'src', 'a.ts'), 'export const a = 1\n')
        yield* jj.text(['describe', '-m', 'f1'], { cwd: root })
        const [f1Change = '', f1Commit = ''] = yield* ids('@')
        yield* jj.text(['new', '-m', 'f2'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'src', 'a.ts'), 'export const a = 2\nexport const b = 3\n')
        yield* fs.writeFileString(path.join(root, 'b.ts'), 'b\n')
        const [f2Change = ''] = yield* ids('@')
        // main moves on after the feature forked: none of it may show in the range or the change set.
        yield* jj.text(['new', 'main', '-m', 'm1'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'main.txt'), 'main\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['edit', f2Change], { cwd: root })
        const [, f2Commit = ''] = yield* ids('@')
        const [, baseCommit = ''] = yield* ids('main-')

        const revision = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: f2Change } })
        assert.strictEqual(revision.vcs, 'jj')
        assert.deepStrictEqual([revision.base?.changeId, revision.base?.commitId, revision.head.commitId], [f1Change, f1Commit, f2Commit])
        assert.strictEqual(revision.head.author, 'Notrecode Test <test@notrecode.local>')
        assert.deepStrictEqual(paths(revision.files), ['added b.ts', 'modified src/a.ts'])
        const edited = revision.files.find(file => file.path === 'src/a.ts')
        assert.deepStrictEqual([edited?.additions, edited?.deletions, edited?.binary, edited?.oldPath], [2, 1, false, null])
        assert.deepStrictEqual([revision.origin, revision.trusted, revision.pullRequest, revision.truncated], ['local', true, null, false])

        const range = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Range', root, from: 'main', to: f2Change } })
        assert.strictEqual(range.base?.commitId, baseCommit)
        assert.deepStrictEqual(paths(range.files), ['added b.ts', 'added src/a.ts'])

        const changeSet = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'ChangeSet', thread: 't1', root } })
        assert.strictEqual(changeSet.base?.commitId, baseCommit)
        assert.strictEqual(changeSet.head.commitId, f2Commit)
        assert.deepStrictEqual(paths(changeSet.files), ['added b.ts', 'added src/a.ts'])

        const file = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'File', root, revision: f1Change, path: 'src/a.ts' } })
        assert.isNull(file.base)
        assert.strictEqual(file.head.commitId, f1Commit)
        assert.deepStrictEqual(file.files, [{ path: 'src/a.ts', status: 'modified', oldPath: null, additions: null, deletions: null, binary: false }])
        const missing = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'File', root, revision: f1Change, path: 'b.ts' } }).pipe(Effect.exit)
        assert.include(JSON.stringify(missing), 'VcsPathNotFound')

        // The first revision's parent is jj's virtual root, which holds nothing: no base.
        const first = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: baseCommit } })
        assert.isNull(first.base)
        assert.deepStrictEqual(paths(first.files), ['added README.md'])

        const unknown = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: 'nosuchbookmark' } }).pipe(Effect.exit)
        assert.include(JSON.stringify(unknown), 'VcsRevisionNotFound')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: a revision, a range and a change set from the merge base, a file without a base; uncommitted changes are no source',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-source-' })
        const { root, git } = yield* initGitRepo(path.join(scratch, 'repo'))
        const { kernel } = yield* sourceKernel
        const commit = (message: string) =>
          Effect.gen(function* () {
            yield* git.text(['add', '-A'], { cwd: root })
            yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message], { cwd: root })
            return yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
          })
        const baseCommit = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })

        yield* git.text(['checkout', '-b', 'feature'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'a.ts'), 'export const a = 1\n')
        const f1 = yield* commit('f1')
        yield* fs.writeFileString(path.join(root, 'a.ts'), 'export const a = 2\n')
        yield* fs.writeFileString(path.join(root, 'b.ts'), 'b\n')
        const f2 = yield* commit('f2')
        yield* git.text(['checkout', 'main'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'main.txt'), 'main\n')
        yield* commit('m1')
        yield* git.text(['checkout', 'feature'], { cwd: root })

        const revision = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: 'HEAD' } })
        assert.strictEqual(revision.vcs, 'git')
        assert.deepStrictEqual([revision.base?.commitId, revision.base?.label, revision.head.commitId, revision.head.changeId], [f1, 'HEAD^', f2, f2])
        assert.deepStrictEqual(paths(revision.files), ['added b.ts', 'modified a.ts'])

        const range = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Range', root, from: 'main', to: 'feature' } })
        assert.strictEqual(range.base?.commitId, baseCommit)
        assert.deepStrictEqual(paths(range.files), ['added a.ts', 'added b.ts'])

        const changeSet = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'ChangeSet', thread: 't1', root } })
        assert.deepStrictEqual([changeSet.base?.commitId, changeSet.base?.label, changeSet.head.commitId], [baseCommit, 'main', f2])
        assert.deepStrictEqual(paths(changeSet.files), ['added a.ts', 'added b.ts'])

        yield* git.text(['mv', 'b.ts', 'c.ts'], { cwd: root })
        const renamed = yield* commit('rename')
        const rename = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: renamed } })
        assert.deepStrictEqual(
          rename.files.map(file => [file.status, file.oldPath, file.path]),
          [['renamed', 'b.ts', 'c.ts']],
        )

        const file = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'File', root, revision: f1, path: 'a.ts' }, limit: 1 })
        assert.isNull(file.base)
        assert.deepStrictEqual(paths(file.files), ['modified a.ts'])

        const first = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: baseCommit } })
        assert.isNull(first.base)

        const uncommitted = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: '@' } }).pipe(Effect.exit)
        assert.include(JSON.stringify(uncommitted), 'VcsUnsupported')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'a multi-repo change set is read one repository at a time: without a root it names the repositories',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-multi-' })
        const project = path.join(scratch, 'workspace')
        yield* initRepoAt(path.join(project, 'api'))
        yield* initRepoAt(path.join(project, 'web'))
        const kernel = yield* workspaceKernel()
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project }).pipe(withInvocation(asThread('t1')))
        const api = path.join(workspace.path, 'api')
        yield* fs.writeFileString(path.join(api, 'api.txt'), 'api\n')

        const refused = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'ChangeSet', thread: 't1' } }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(refused))
        const failure = JSON.stringify(refused)
        assert.include(failure, 'VcsSourceMultiRepo')
        assert.include(failure, api)
        assert.include(failure, path.join(workspace.path, 'web'))

        const one = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'ChangeSet', thread: 't1', root: api } })
        assert.deepStrictEqual(paths(one.files), ['added api.txt'])
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: a commit only fetched pull-request refs hold is untrusted by revision, by range and on its base side, until a branch holds it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-fork-' })
        const { root, git } = yield* initGitRepo(path.join(scratch, 'repo'))
        const { kernel } = yield* sourceKernel
        const commit = (message: string) =>
          Effect.gen(function* () {
            yield* git.text(['add', '-A'], { cwd: root })
            yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message], { cwd: root })
            return yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
          })
        const local = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
        // What `vcs.pullRequest.refs` leaves behind for a fork: two commits held only by `refs/pr/1/head`.
        yield* git.text(['checkout', '-b', 'fork'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'evil.ts'), 'export const evil = 1\n')
        yield* commit('fork 1')
        yield* fs.writeFileString(path.join(root, 'evil.ts'), 'export const evil = 2\n')
        const forkHead = yield* commit('fork 2')
        yield* git.text(['update-ref', 'refs/pr/1/head', forkHead], { cwd: root })
        yield* git.text(['checkout', 'main'], { cwd: root })
        yield* git.text(['branch', '-D', 'fork'], { cwd: root })

        const byRevision = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: 'refs/pr/1/head' } })
        assert.deepStrictEqual([byRevision.origin, byRevision.trusted], ['local', false])
        const bySha = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Range', root, from: local, to: forkHead } })
        assert.isFalse(bySha.trusted)
        const asFile = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'File', root, revision: forkHead, path: 'evil.ts' } })
        assert.isFalse(asFile.trusted)
        const head = yield* kernel.invoke(vcsSnapshot, { source: { _tag: 'Revision', root, revision: forkHead }, side: 'head' })
        assert.isFalse(head.trusted)
        // The base of a fork's head is the fork's first commit: the base side is no way around the gate.
        const base = yield* kernel.invoke(vcsSnapshot, { source: { _tag: 'Revision', root, revision: forkHead }, side: 'base' })
        assert.isFalse(base.trusted)
        // Local work stays trusted: main's own commit, and the fork's head once a local branch holds it.
        const mine = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: local } })
        assert.isTrue(mine.trusted)
        yield* git.text(['branch', 'adopted', forkHead], { cwd: root })
        const adopted = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', root, revision: forkHead } })
        assert.isTrue(adopted.trusted)
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'without a forge plugin, a pull request source names the plugin to enable',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const { kernel } = yield* sourceKernel
        const refused = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'PullRequest', root, number: 7 } }).pipe(Effect.exit)
        const failure = JSON.stringify(refused)
        assert.include(failure, 'PullRequestProviderMissing')
        assert.include(failure, 'notre plugins enable workstream-github')
      }).pipe(Effect.provide(services)),
    60_000,
  )
})

describe('vcs snapshots', () => {
  it.live(
    'git: a clean HEAD is the live checkout; another commit, or a dirty tree, is a read-only export equal to git show, reused, then released',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-snapshot-' })
        const { root, git } = yield* initGitRepo(path.join(scratch, 'repo'))
        const { kernel, cache } = yield* sourceKernel
        const baseCommit = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
        yield* fs.makeDirectory(path.join(root, 'bin'))
        yield* fs.writeFileString(path.join(root, 'bin', 'run'), '#!/bin/sh\necho run\n')
        yield* fs.chmod(path.join(root, 'bin', 'run'), 0o755)
        yield* fs.writeFileString(path.join(root, 'README.md'), 'changed\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'second'], { cwd: root })
        const headCommit = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
        const source = { _tag: 'Revision' as const, root, revision: 'HEAD' }

        const live = yield* kernel.invoke(vcsSnapshot, { source, side: 'head' })
        assert.deepStrictEqual([live.live, live.path, live.commitId, live.owner, live.partial], [true, root, headCommit, null, false])

        const owner = { thread: 't1', by: 'panel:1' }
        const base = yield* kernel.invoke(vcsSnapshot, { source, side: 'base', owner })
        assert.deepStrictEqual([base.live, base.commitId, base.path], [false, baseCommit, path.join(cache, baseCommit)])
        assert.strictEqual(
          yield* fs.readFileString(path.join(base.path, 'README.md')),
          yield* git.text(['show', `${baseCommit}:README.md`], { cwd: root, untrimmed: true }),
        )
        assert.strictEqual(((yield* fs.stat(path.join(base.path, 'README.md'))).mode & 0o222) === 0, true, 'an exported file is read-only')
        assert.strictEqual(base.owner, `owned:scratch/vcs-snapshot/${baseCommit}`)
        assert.strictEqual((yield* git.text(['status', '--porcelain'], { cwd: root })).trim(), '', 'the repository is untouched')

        const again = yield* kernel.invoke(vcsSnapshot, { source, side: 'base', owner: { thread: 't2', by: 'code-intel' } })
        assert.strictEqual(again.path, base.path)

        // A dirty tree is not the commit: the head is exported too, with its executable bit.
        yield* fs.writeFileString(path.join(root, 'README.md'), 'uncommitted\n')
        const dirty = yield* kernel.invoke(vcsSnapshot, { source, side: 'head', owner })
        assert.isFalse(dirty.live)
        assert.strictEqual(yield* fs.readFileString(path.join(dirty.path, 'README.md')), 'changed\n')
        assert.strictEqual((yield* fs.stat(path.join(dirty.path, 'bin', 'run'))).mode & 0o777, 0o555)

        const kept = yield* kernel.invoke(vcsSnapshotRelease, { commitId: baseCommit, owner })
        assert.deepStrictEqual(kept, { removed: false, path: base.path })
        const removed = yield* kernel.invoke(vcsSnapshotRelease, { commitId: baseCommit, owner: { thread: 't2', by: 'code-intel' } })
        assert.deepStrictEqual(removed, { removed: true, path: base.path })
        assert.isFalse(yield* fs.exists(base.path))
        const unknown = yield* kernel.invoke(vcsSnapshotRelease, { commitId: baseCommit, owner })
        assert.deepStrictEqual(unknown, { removed: false, path: null })
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: the sweep lets go of an owner with no thread once nobody asked for its commit in a day, and keeps a fresh one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-sweep-' })
        const { root, git } = yield* initGitRepo(path.join(scratch, 'repo'))
        const cache = path.join(scratch, 'vcs-snapshots')
        const graph = vcsGraphPlugin({
          command: yield* executable('jj'),
          git: { command: yield* executable('git') },
          environment: gitEnvironment,
          snapshotDirectory: cache,
        })
        const baseCommit = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'README.md'), 'changed\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'second'], { cwd: root })
        const source = { _tag: 'Revision' as const, root, revision: 'HEAD' }
        const owner = { thread: null, by: 'code-intel' }

        // A process that crashed before releasing its threadless hold on the base, two days ago (a whole-second time).
        const first = yield* makeKernelWithBus([graph])
        const stale = yield* first.invoke(vcsSnapshot, { source, side: 'base', owner })
        yield* fs.utimes(path.join(cache, 'owners', `${baseCommit}.json`), 1_000_000_000, 1_000_000_000)

        // The next process's first snapshot call sweeps: the stale base goes, the dirty head it just held stays.
        yield* fs.writeFileString(path.join(root, 'README.md'), 'uncommitted\n')
        const next = yield* makeKernelWithBus([graph])
        const fresh = yield* next.invoke(vcsSnapshot, { source, side: 'head', owner })
        assert.isFalse(yield* fs.exists(stale.path), 'the stale export is removed')
        assert.isFalse(yield* fs.exists(path.join(cache, 'owners', `${baseCommit}.json`)))
        assert.isTrue(yield* fs.exists(fresh.path), 'the export held just now stays')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: dependency folders are linked from the live checkout, and a lockfile that differs makes the snapshot partial',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-partial-' })
        const { root, git } = yield* initGitRepo(path.join(scratch, 'repo'))
        const { kernel } = yield* sourceKernel
        yield* fs.writeFileString(path.join(root, 'package.json'), '{"name":"app"}\n')
        yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
        yield* fs.writeFileString(path.join(root, '.gitignore'), 'node_modules\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'app'], { cwd: root })
        const appCommit = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
        yield* fs.makeDirectory(path.join(root, 'node_modules', 'dep'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
        const source = { _tag: 'Revision' as const, root, revision: appCommit }

        // The same lockfile: linked, not partial.
        yield* fs.writeFileString(path.join(root, 'notes.txt'), 'dirty\n')
        const same = yield* kernel.invoke(vcsSnapshot, { source, side: 'head' })
        assert.isFalse(same.live)
        assert.deepStrictEqual([same.partial, same.partialReason], [false, null])
        assert.strictEqual(yield* fs.readLink(path.join(same.path, 'node_modules')), path.join(root, 'node_modules'))
        assert.strictEqual(yield* fs.readFileString(path.join(same.path, 'node_modules', 'dep', 'index.js')), 'module.exports = 1\n')

        yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\npackages: {}\n')
        const partial = yield* kernel.invoke(vcsSnapshot, { source, side: 'head' })
        assert.strictEqual(partial.path, same.path)
        assert.deepStrictEqual([partial.partial, partial.partialReason], [true, "pnpm-lock.yaml differs from the workspace's"])
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    "jj: the working copy's commit is the live checkout; its parent is an export equal to jj file show; a file source has no base side",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const { kernel } = yield* sourceKernel
        yield* fs.writeFileString(path.join(root, 'README.md'), 'edited\n')

        const live = yield* kernel.invoke(vcsSnapshot, { source: { _tag: 'Revision', root, revision: '@' }, side: 'head' })
        assert.deepStrictEqual([live.live, live.path, live.vcs], [true, root, 'jj'])

        const parent = yield* kernel.invoke(vcsSnapshot, { source: { _tag: 'Revision', root, revision: '@' }, side: 'base' })
        assert.isFalse(parent.live)
        assert.strictEqual(
          yield* fs.readFileString(path.join(parent.path, 'README.md')),
          yield* jj.raw(['file', 'show', '-r', parent.commitId, 'README.md'], { cwd: root }),
        )

        const noBase = yield* kernel.invoke(vcsSnapshot, { source: { _tag: 'File', root, revision: '@', path: 'README.md' }, side: 'base' }).pipe(Effect.exit)
        assert.include(JSON.stringify(noBase), 'VcsSideMissing')
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
