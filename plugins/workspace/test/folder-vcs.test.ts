import { assert, describe, it } from '@effect/vitest'
import { FolderStatusParse } from '../src/folder-vcs.ts'

/** What `folder.status` reads from git's and jj's own words, before any program runs. */
describe('a project folder’s changes as git and jj print them', () => {
  it('reads git’s branch, upstream, distance and every kind of file, a rename with its old path', () => {
    const output = [
      '# branch.oid 0123456789abcdef',
      '# branch.head feature',
      '# branch.upstream origin/feature',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb src/a b.ts',
      '1 A. N... 000000 100644 100644 000 ccc added.ts',
      '1 .D N... 100644 100644 000000 ddd ddd gone.ts',
      '2 R. N... 100644 100644 100644 eee eee R100 new.ts',
      'old.ts',
      'u UU N... 100644 100644 100644 100644 fff ggg hhh both.ts',
      '? notes.md',
      '',
    ].join('\u0000')
    assert.deepStrictEqual(FolderStatusParse.git(output), {
      branch: 'feature',
      upstream: 'origin/feature',
      ahead: 2,
      behind: 1,
      files: [
        { path: 'src/a b.ts', change: 'modified', from: null },
        { path: 'added.ts', change: 'added', from: null },
        { path: 'gone.ts', change: 'deleted', from: null },
        { path: 'new.ts', change: 'renamed', from: 'old.ts' },
        { path: 'both.ts', change: 'conflicted', from: null },
        { path: 'notes.md', change: 'untracked', from: null },
      ],
    })
  })

  it('reads a detached head as no branch, and no upstream as none', () => {
    assert.deepInclude(FolderStatusParse.git('# branch.oid abc\u0000# branch.head (detached)\u0000'), { branch: null, upstream: null, ahead: 0, behind: 0 })
  })

  it('reads jj’s summary, a rename in braces with its folder', () => {
    assert.deepStrictEqual(FolderStatusParse.jj('M src/a.ts\nA b.ts\nD c.ts\nR {a => c}\nR src/{old => new}/x.ts'), [
      { path: 'src/a.ts', change: 'modified', from: null },
      { path: 'b.ts', change: 'added', from: null },
      { path: 'c.ts', change: 'deleted', from: null },
      { path: 'c', change: 'renamed', from: 'a' },
      { path: 'src/new/x.ts', change: 'renamed', from: 'src/old/x.ts' },
    ])
  })

  it('reads a remote that moved as a fetch first, never as the remote’s fault', () => {
    const git = " ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'origin'"
    assert.deepInclude(FolderStatusParse.pushRefusal(git), { kind: 'moved' })
    assert.match(FolderStatusParse.pushRefusal(git).hint, /git fetch/u)
    assert.deepInclude(FolderStatusParse.pushRefusal(' ! [rejected] main -> main (non-fast-forward)'), { kind: 'moved' })
    assert.deepInclude(FolderStatusParse.pushRefusal('Error: The following references unexpectedly moved on the remote:\n  refs/heads/main'), { kind: 'moved' })
  })

  it('quotes a remote that declined, without its escape codes, and names no fetch', () => {
    const output = [
      'remote: \u001b[31mrefusing pushes while the release is frozen\u001b[0m\r',
      'To /srv/origin.git',
      ' ! [remote rejected] dark-mode -> dark-mode (pre-receive hook declined)',
      "error: failed to push some refs to '/srv/origin.git'",
    ].join('\n')
    assert.deepStrictEqual(FolderStatusParse.pushRefusal(output), {
      kind: 'declined',
      message: 'The remote declined the push: refusing pushes while the release is frozen',
      hint: 'Fix what the remote names, then push again: this never forces.',
    })
    // With no words of its own, the reason git or jj gives in parentheses.
    assert.strictEqual(
      FolderStatusParse.pushRefusal(' ! [remote rejected] main -> main (protected branch hook declined)').message,
      'The remote declined the push: protected branch hook declined',
    )
    assert.strictEqual(
      FolderStatusParse.pushRefusal(
        'Warning: The remote rejected the following updates:\n  refs/heads/main (reason: pre-receive hook declined)\nError: Failed to push some bookmarks',
      ).message,
      'The remote declined the push: pre-receive hook declined',
    )
  })

  it('caps a long remote message and keeps any other failure as the first error line', () => {
    const long = FolderStatusParse.pushRefusal(`remote: ${'x'.repeat(1000)}\n ! [remote rejected] main -> main (pre-receive hook declined)`).message
    assert.isAtMost(long.length, 'The remote declined the push: '.length + 300)
    assert.isTrue(long.endsWith('…'))
    assert.deepStrictEqual(FolderStatusParse.pushRefusal("fatal: could not read Username\nerror: failed to push some refs to 'origin'"), {
      kind: 'other',
      message: "The push was refused: error: failed to push some refs to 'origin'",
      hint: 'Read the words above: the remote may need credentials, then push again.',
    })
  })
})
