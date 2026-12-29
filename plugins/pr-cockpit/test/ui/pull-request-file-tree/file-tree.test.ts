import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { makePullRequestFile } from '../../support/pull-request-fixtures.ts'
import { fileTreeFileTitleOf, fileTreeFolderPathsOf, fileTreeOf, fileTreeRowsOf, fileTreeStatusOf } from '../../../src/ui/pull-request-file-tree/file-tree.ts'

const file = (path: string, overrides: Parameters<typeof makePullRequestFile>[0] = {}) => makePullRequestFile({ path, ...overrides })

describe('pull request file tree', () => {
  it('joins folders whose only child is another folder', () => {
    const nodes = fileTreeOf([file('README.md'), file('src/ui/design/button.ts'), file('src/ui/design/input.ts')])
    expect(nodes.map(node => [node.kind, node.name, node.depth, node.path])).toEqual([
      ['file', 'README.md', 0, 'README.md'],
      ['folder', 'src/ui/design', 0, 'src/ui/design'],
    ])
    const folder = nodes[1]
    expect(folder?.kind === 'folder' ? folder.children.map(child => [child.kind, child.name, child.depth, child.path]) : null).toEqual([
      ['file', 'button.ts', 1, 'src/ui/design/button.ts'],
      ['file', 'input.ts', 1, 'src/ui/design/input.ts'],
    ])
    expect(fileTreeFolderPathsOf(nodes)).toEqual(['src/ui/design'])
  })

  it('keeps folders and files in the order of the diff, a folder where its first file comes', () => {
    const nodes = fileTreeOf([file('src/z.ts'), file('README.md'), file('src/a.ts'), file('lib/b.ts'), file('lib/a.ts')])
    expect(nodes.map(node => [node.kind, node.name])).toEqual([
      ['folder', 'src'],
      ['file', 'README.md'],
      ['folder', 'lib'],
    ])
    expect(nodes[0]?.kind === 'folder' ? nodes[0].children.map(child => child.name) : []).toEqual(['z.ts', 'a.ts'])
    expect(nodes[2]?.kind === 'folder' ? nodes[2].children.map(child => child.name) : []).toEqual(['b.ts', 'a.ts'])
  })

  it('shows one file at the root', () => {
    const rows = fileTreeRowsOf(fileTreeOf([file('NOTES')]))
    expect(rows.map(row => [row.kind, row.name, row.path, row.depth, row.parentKey])).toEqual([['file', 'NOTES', 'NOTES', 0, null]])
  })

  it('shows both a file and a folder with the same path and folds only the folder children', () => {
    const nodes = fileTreeOf([file('src/foo'), file('src/foo/bar.ts')])
    const rows = fileTreeRowsOf(nodes)
    expect(rows.map(row => [row.kind, row.name, row.path, row.depth])).toEqual([
      ['folder', 'src', 'src', 0],
      ['file', 'foo', 'src/foo', 1],
      ['folder', 'foo', 'src/foo', 1],
      ['file', 'bar.ts', 'src/foo/bar.ts', 2],
    ])
    expect(fileTreeRowsOf(nodes, new Set(['src/foo'])).map(row => [row.kind, row.path])).toEqual([
      ['folder', 'src'],
      ['file', 'src/foo'],
      ['folder', 'src/foo'],
    ])
    const reversed = fileTreeOf([file('src/foo/bar.ts'), file('src/foo')])
    expect(fileTreeRowsOf(reversed).map(row => [row.kind, row.path])).toEqual([
      ['folder', 'src'],
      ['folder', 'src/foo'],
      ['file', 'src/foo/bar.ts'],
      ['file', 'src/foo'],
    ])
  })

  it('keeps a renamed file’s old path in its title and its status letter and words', () => {
    const renamed = file('src/new-name.ts', { previousPath: 'src/old-name.ts', status: 'renamed' })
    const rows = fileTreeRowsOf(fileTreeOf([renamed]))
    const fileRow = rows.find(row => row.kind === 'file')
    expect(fileRow?.kind === 'file' ? fileRow.file.previousPath : null).toBe('src/old-name.ts')
    expect(fileTreeFileTitleOf(renamed)).toBe('src/old-name.ts → src/new-name.ts')
    expect(fileTreeFileTitleOf(file('src/same.ts'))).toBe('src/same.ts')
    expect(fileTreeStatusOf('added')).toEqual({ letter: 'A', word: 'Added' })
    expect(fileTreeStatusOf('removed')).toEqual({ letter: 'D', word: 'Removed' })
    expect(fileTreeStatusOf('renamed')).toEqual({ letter: 'R', word: 'Renamed' })
    expect(fileTreeStatusOf('copied')).toEqual({ letter: 'C', word: 'Copied' })
    expect(fileTreeStatusOf('modified')).toBeNull()
    expect(fileTreeStatusOf('unchanged')).toBeNull()
  })

  it('indents deep paths, joining only the chains with a single folder child', () => {
    const nodes = fileTreeOf([file('src/a/b/c/leaf.ts'), file('src/other.ts')])
    expect(nodes.map(node => [node.kind, node.name, node.depth])).toEqual([['folder', 'src', 0]])
    expect(nodes[0]?.kind === 'folder' ? nodes[0].children.map(child => [child.kind, child.name, child.depth, child.path]) : []).toEqual([
      ['folder', 'a/b/c', 1, 'src/a/b/c'],
      ['file', 'other.ts', 1, 'src/other.ts'],
    ])
    const leaf = nodes[0]?.kind === 'folder' ? nodes[0].children[0] : undefined
    expect(leaf?.kind === 'folder' ? leaf.children.map(child => [child.name, child.depth]) : []).toEqual([['leaf.ts', 2]])
  })

  it('folds and opens folders by path, defaulting open', () => {
    const nodes = fileTreeOf([file('src/a/one.ts'), file('src/a/two.ts'), file('lib/three.ts')])
    expect(fileTreeFolderPathsOf(nodes)).toEqual(['src/a', 'lib'])
    expect(fileTreeRowsOf(nodes).map(row => [row.kind, row.name, row.depth])).toEqual([
      ['folder', 'src/a', 0],
      ['file', 'one.ts', 1],
      ['file', 'two.ts', 1],
      ['folder', 'lib', 0],
      ['file', 'three.ts', 1],
    ])
    expect(fileTreeRowsOf(nodes, new Set(['src/a'])).map(row => row.name)).toEqual(['src/a', 'lib', 'three.ts'])
    expect(fileTreeRowsOf(nodes, new Set(['lib'])).map(row => row.name)).toEqual(['src/a', 'one.ts', 'two.ts', 'lib'])
  })
})
