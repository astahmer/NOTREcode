import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { makeGit } from '../src/git.ts'
import { SnapshotCache, snapshotStore } from '../src/vcs-snapshot.ts'
import { SourceDiff } from '../src/vcs-source.ts'
import { vcsPullRequestList, vcsPullRequestRefs } from '../src/vcs-source-contracts.ts'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { vcsGraphPlugin } from '../src/index.ts'

const { dependencyLinksOf, isCommitId, lockfilesOf, parseLsTree, partialReasonOf, readOnlyMode, snapshotLedgerId, withOwner, withoutOwner } = SnapshotCache
const { authorOf, defaultSnapshotOwner, jjForkPoint, parseNameStatus, parseNumstat, sourceFilesOf } = SourceDiff

const commit = 'a'.repeat(40)

/**
 * The code viewer's sources (research/code-viewer-2026-12-20.md, slice 1): what git's plumbing prints is read into the
 * files a source lists, a snapshot's partial reason and owners, and the trusted heads — no repository needed.
 */
describe('vcs sources', () => {
  it('reads git diff -z --name-status: a modification, an addition, a rename and a copy with their old paths', () => {
    const output = ['M', 'src/a.ts', 'A', 'new file.md', 'R087', 'old/b.ts', 'new/b.ts', 'C100', 'c.ts', 'd.ts', 'D', 'gone.txt', ''].join('\u0000')
    assert.deepStrictEqual(parseNameStatus(output), [
      { status: 'modified', oldPath: null, path: 'src/a.ts' },
      { status: 'added', oldPath: null, path: 'new file.md' },
      { status: 'renamed', oldPath: 'old/b.ts', path: 'new/b.ts' },
      { status: 'copied', oldPath: 'c.ts', path: 'd.ts' },
      { status: 'deleted', oldPath: null, path: 'gone.txt' },
    ])
  })

  it('reads git diff -z --numstat: counts per path, a rename under its new path, a binary file without counts', () => {
    const output = ['3\t1\tsrc/a.ts', '2\t0\t', 'old/b.ts', 'new/b.ts', '-\t-\tlogo.png', ''].join('\u0000')
    const counts = parseNumstat(output)
    assert.deepStrictEqual(counts.get('src/a.ts'), { additions: 3, deletions: 1, binary: false })
    assert.deepStrictEqual(counts.get('new/b.ts'), { additions: 2, deletions: 0, binary: false })
    assert.deepStrictEqual(counts.get('logo.png'), { additions: null, deletions: null, binary: true })
  })

  it('lists at most the limit and says the list was cut', () => {
    const changes = parseNameStatus(['M', 'a', 'M', 'b', 'M', 'c', ''].join('\u0000'))
    const counts = parseNumstat(['1\t0\ta', '0\t2\tb', ''].join('\u0000'))
    const listed = sourceFilesOf(changes, counts, 2)
    assert.isTrue(listed.truncated)
    assert.deepStrictEqual(listed.files, [
      { path: 'a', status: 'modified', oldPath: null, additions: 1, deletions: 0, binary: false },
      { path: 'b', status: 'modified', oldPath: null, additions: 0, deletions: 2, binary: false },
    ])
    assert.isFalse(sourceFilesOf(changes, counts, 3).truncated)
  })

  it('maps a range to the fork point revset and an author to Name <email>', () => {
    assert.strictEqual(jjForkPoint('abc', 'def'), 'latest(fork_point(abc | def))')
    assert.strictEqual(authorOf('Ada', 'ada@example.com'), 'Ada <ada@example.com>')
    assert.strictEqual(authorOf('Ada', ''), 'Ada')
    assert.strictEqual(authorOf('', ''), '')
  })

  it('owns a snapshot by the calling thread and participant unless the caller names an owner', () => {
    assert.deepStrictEqual(defaultSnapshotOwner({ scope: { thread: 't-1' }, participant: { id: 'alice', kind: 'human' } }), {
      thread: 't-1',
      by: 'human:alice',
    })
    assert.deepStrictEqual(defaultSnapshotOwner({ scope: {}, participant: { id: 'code-intel', kind: 'service' } }), {
      thread: null,
      by: 'service:code-intel',
    })
    const viewer = { thread: 't-1', by: 'panel:1' }
    const agent = { thread: 't-1', by: 'agent:a' }
    assert.deepStrictEqual(withOwner(withOwner([viewer], viewer), agent), [viewer, agent])
    assert.deepStrictEqual(withoutOwner([viewer, agent], viewer), [agent])
  })

  it('says which lockfiles differ in a person’s words, and nothing when none does', () => {
    assert.isNull(partialReasonOf([]))
    assert.strictEqual(partialReasonOf(['pnpm-lock.yaml']), "pnpm-lock.yaml differs from the workspace's")
    assert.strictEqual(partialReasonOf(['pnpm-lock.yaml', 'Cargo.lock', 'pnpm-lock.yaml']), "Cargo.lock and pnpm-lock.yaml differ from the workspace's")
  })

  it('reads a tree listing into read-only modes, dependency folders to link and lockfiles to compare', () => {
    const entries = parseLsTree(
      [
        `100644 blob ${commit}\tpackage.json`,
        `100644 blob ${'b'.repeat(40)}\tpnpm-lock.yaml`,
        `100755 blob ${commit}\tbin/run`,
        `100644 blob ${commit}\tpackages/ui/package.json`,
        `100644 blob ${commit}\tcrates/core/Cargo.toml`,
        `120000 blob ${commit}\tlink`,
        `160000 commit ${commit}\tvendor/sub`,
        '',
      ].join('\u0000'),
    )
    assert.deepStrictEqual(
      entries.map(entry => readOnlyMode(entry.mode)),
      [0o444, 0o444, 0o555, 0o444, 0o444, null, null],
    )
    assert.deepStrictEqual(dependencyLinksOf(entries), ['crates/core/target', 'node_modules', 'packages/ui/node_modules'])
    assert.deepStrictEqual(
      lockfilesOf(entries).map(entry => [entry.path, entry.object]),
      [['pnpm-lock.yaml', 'b'.repeat(40)]],
    )
  })

  it('accepts only full commit ids as cache names', () => {
    assert.isTrue(isCommitId(commit))
    assert.isTrue(isCommitId('0123456789abcdef'.repeat(4)))
    assert.isFalse(isCommitId('a'.repeat(12)))
    assert.isFalse(isCommitId('../etc'))
    assert.strictEqual(snapshotLedgerId(commit), `owned:scratch/vcs-snapshot/${commit}`)
  })

  it.live('keeps trusted heads and owners under the cache folder, and nowhere else', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cache = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-snapshots-' }), 'vcs-snapshots')
      const git = yield* makeGit({ command: 'git', environment: {} })
      const store = snapshotStore({ fs, path, git }, cache)

      assert.isFalse(yield* store.trusted(commit))
      yield* store.trust(commit, { by: 'alice', at: 1 })
      assert.isTrue(yield* store.trusted(commit))
      assert.isFalse(yield* store.trusted('b'.repeat(40)))
      assert.isTrue(yield* fs.exists(path.join(cache, 'trusted', commit)))

      const viewer = { thread: 't-1', by: 'panel:1' }
      assert.deepStrictEqual(yield* store.owners(commit), [])
      yield* store.writeOwners(commit, [viewer])
      assert.deepStrictEqual(yield* store.owners(commit), [viewer])
      assert.deepStrictEqual(yield* store.ownedCommits, [commit])
      yield* store.writeOwners(commit, [])
      assert.deepStrictEqual(yield* store.ownedCommits, [])
      assert.isFalse(yield* store.exported(commit))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('without a forge plugin, a pull request names the plugin to enable', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([vcsGraphPlugin()])
      const refs = yield* kernel.invoke(vcsPullRequestRefs, { root: '/nowhere', number: 12 }).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(refs))
      const failure = JSON.stringify(refs)
      assert.include(failure, 'PullRequestProviderMissing')
      // Between backticks: the page draws a hint's command as its Enable button.
      assert.include(failure, '`notre plugins enable workstream-github`')

      const list = yield* kernel.invoke(vcsPullRequestList, { root: '/nowhere' }).pipe(Effect.flip)
      assert.strictEqual(list._tag, 'PullRequestProviderMissing')
      if (list._tag === 'PullRequestProviderMissing') assert.include(list.hint, '`notre plugins enable workstream-github`')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
