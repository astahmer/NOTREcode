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
})
