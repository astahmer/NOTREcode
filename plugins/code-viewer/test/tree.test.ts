import { assert, describe, it } from '@effect/vitest'
import { treeOrder, treeRows } from '../src/tree.ts'

/** The file tree beside the code: folders first, single-folder chains as one row, folded folders hide their rows. */

const paths = ['src/ui/viewer.ts', 'src/ui/cm.ts', 'src/plugin.ts', 'README.md', 'deep/a/b/c.ts', 'deep/a/b/d.ts']

describe('file tree', () => {
  it('draws folders first, compacts single-folder chains and counts files', () => {
    assert.deepStrictEqual(
      treeRows(paths).map(row => `${'  '.repeat(row.depth)}${row.kind === 'dir' ? `${row.name}/ ${row.count}` : row.name}`),
      ['deep/a/b/ 2', '  c.ts', '  d.ts', 'src/ 3', '  ui/ 2', '    cm.ts', '    viewer.ts', '  plugin.ts', 'README.md'],
    )
  })

  it('hides what is under a folded folder but keeps its row', () => {
    const rows = treeRows(paths, ['src'])
    assert.deepStrictEqual(
      rows.map(row => row.path),
      ['deep/a/b', 'deep/a/b/c.ts', 'deep/a/b/d.ts', 'src', 'README.md'],
    )
  })

  it('orders files the way the tree reads them', () => {
    assert.deepStrictEqual(treeOrder(paths), ['deep/a/b/c.ts', 'deep/a/b/d.ts', 'src/ui/cm.ts', 'src/ui/viewer.ts', 'src/plugin.ts', 'README.md'])
  })
})
