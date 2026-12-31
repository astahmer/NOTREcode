import { assert, describe, it } from '@effect/vitest'
import type { CodeSource } from '@notrecode/workspace/vcs-source-contracts'
import { Option } from 'effect'
import { viewerLink } from '../src/link.ts'
import { decodeSourceText, describeSource, encodeSource } from '../src/source-param.ts'

/** The viewer's `source` link parameter: every source kind survives a round trip, and a bad text reads as none. */

const sources: ReadonlyArray<CodeSource> = [
  { _tag: 'ChangeSet', thread: 't1' },
  { _tag: 'ChangeSet', thread: 't1', root: '/home/me/repo' },
  { _tag: 'Revision', revision: 'main' },
  { _tag: 'Revision', revision: 'abc123', root: '/r', thread: 't2' },
  { _tag: 'Range', from: 'main', to: '@' },
  { _tag: 'Range', from: 'trunk()', to: 'a.b..c', root: '/r' },
  { _tag: 'PullRequest', number: 42 },
  { _tag: 'PullRequest', number: 7, remote: 'upstream', thread: 't3' },
  { _tag: 'File', revision: 'main', path: 'src/a:b;c%d.ts' },
]

describe('source link parameter', () => {
  it('reads back every source it writes', () => {
    for (const source of sources) assert.deepStrictEqual(Option.getOrNull(decodeSourceText(encodeSource(source))), source)
  })

  it('writes the short forms a person can type', () => {
    assert.strictEqual(encodeSource({ _tag: 'ChangeSet', thread: 't1' }), 'changeset:t1')
    assert.strictEqual(encodeSource({ _tag: 'Range', from: 'main', to: '@' }), 'range:main..@')
    assert.strictEqual(encodeSource({ _tag: 'PullRequest', number: 12, remote: 'origin' }), 'pr:12;remote=origin')
    assert.strictEqual(encodeSource({ _tag: 'File', revision: 'main', path: 'src/a.ts' }), 'file:main:src/a.ts')
  })

  it('reads nothing from a text that names no source', () => {
    for (const text of ['', 'main', 'nope:x', 'pr:abc', 'range:onlyone', 'file:main', 'rev:-x', 'rev:main;root', 'changeset:']) {
      assert.isTrue(Option.isNone(decodeSourceText(text)), text)
    }
  })

  it('keeps a stray percent sign as typed', () => {
    assert.deepStrictEqual(Option.getOrNull(decodeSourceText('rev:50%off')), { _tag: 'Revision', revision: '50%off' })
  })

  it('names each source for a title, a change set by its thread title and Changes when none answered', () => {
    const titled: ReadonlyArray<CodeSource> = [
      { _tag: 'ChangeSet', thread: 't1' },
      { _tag: 'Range', from: 'main', to: '@' },
      { _tag: 'PullRequest', number: 12 },
      { _tag: 'File', revision: 'main', path: 'src/a.ts' },
    ]
    assert.deepStrictEqual(
      titled.map(source => describeSource(source)),
      ['Changes', 'main..@', 'Pull request #12', 'src/a.ts @ main'],
    )
    assert.strictEqual(describeSource({ _tag: 'ChangeSet', thread: 't1' }, 'Fix the login redirect'), 'Fix the login redirect')
    assert.strictEqual(describeSource({ _tag: 'ChangeSet', thread: 't1' }, '   '), 'Changes')
  })

  it('links a location to the viewer view with its parameters', () => {
    const link = viewerLink({ source: { _tag: 'ChangeSet', thread: 't1' }, path: 'src/a.ts', side: 'base', line: 3 })
    const search = new URLSearchParams(link.slice(link.indexOf('?')))
    assert.strictEqual(search.get('view'), 'viewer')
    assert.strictEqual(search.get('p.code-viewer.source'), 'changeset:t1')
    assert.strictEqual(search.get('p.code-viewer.path'), 'src/a.ts')
    assert.strictEqual(search.get('p.code-viewer.side'), 'base')
    assert.strictEqual(search.get('p.code-viewer.line'), '3')
  })
})
