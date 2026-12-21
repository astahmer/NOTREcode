import { assert, describe, it } from '@effect/vitest'
import type { PathOpener } from '@notrecode/runtime-contracts/ui'
import { pathOpening } from '../src/path-openers.ts'

/** Which opener a linked path runs: extensions claim it, the highest priority wins, the input is filled from the link. */

const opener = (over: Partial<PathOpener>): PathOpener => ({
  _tag: 'PathOpener',
  plugin: 'host-open',
  id: 'editor',
  title: 'Open in editor',
  command: 'page.hostopen.path',
  input: { thread: '{threadId}', path: '{path}', line: '{line}' },
  ...over,
})

describe('pathOpening', () => {
  it('fills the path, the line as a number and the thread', () => {
    assert.deepStrictEqual(pathOpening({ openers: [opener({})], facts: { path: 'src/a.ts', line: 42, threadId: 't1' } }), {
      title: 'Open in editor',
      command: 'page.hostopen.path',
      input: { thread: 't1', path: 'src/a.ts', line: 42 },
    })
  })

  it('leaves out the line a link does not name', () => {
    assert.deepStrictEqual(pathOpening({ openers: [opener({})], facts: { path: 'README.md', line: undefined, threadId: 't1' } })?.input, {
      thread: 't1',
      path: 'README.md',
    })
  })

  it('runs the highest priority opener whose extensions claim the path, and none when no opener claims it', () => {
    const viewer = opener({ plugin: 'viewer', id: 'images', title: 'View image', command: 'page.viewer.image', extensions: ['PNG'], priority: 10 })
    const facts = (path: string) => ({ path, line: undefined, threadId: 't1' })
    assert.strictEqual(pathOpening({ openers: [opener({}), viewer], facts: facts('shots/a.png') })?.title, 'View image')
    assert.strictEqual(pathOpening({ openers: [opener({}), viewer], facts: facts('src/a.ts') })?.title, 'Open in editor')
    assert.isUndefined(pathOpening({ openers: [viewer], facts: facts('src/a.ts') }))
  })

  it('runs an opener only for a link carrying the facts it needs, and fills the templates inside an object input', () => {
    const viewer = opener({
      plugin: 'code-viewer',
      id: 'viewer',
      title: 'Open in viewer',
      command: 'page.codeviewer.open',
      input: { source: { _tag: 'File', thread: '{threadId}', revision: '{revision}', path: '{path}' }, path: '{path}', line: '{line}' },
      needs: ['revision'],
      priority: 2,
    })
    const files = opener({ plugin: 'tools-core', id: 'files', title: 'Open in Files', command: 'page.files.open', priority: 1 })
    assert.strictEqual(pathOpening({ openers: [files, viewer], facts: { path: 'src/a.ts', line: 3, threadId: 't1' } })?.title, 'Open in Files')
    assert.deepStrictEqual(pathOpening({ openers: [files, viewer], facts: { path: 'src/a.ts', line: 3, threadId: '', revision: 'abc123' } }), {
      title: 'Open in viewer',
      command: 'page.codeviewer.open',
      input: { source: { _tag: 'File', revision: 'abc123', path: 'src/a.ts' }, path: 'src/a.ts', line: 3 },
    })
  })
})
