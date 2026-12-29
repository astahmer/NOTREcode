import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { FileTreeInput } from '../../../src/ui/pull-request-file-tree/file-tree.ts'
import {
  initialFileTreeState,
  fileTreeNearestVisibleKeyOf,
  fileTreeRowsFor,
  fileTreeShownIn,
  foldedAllFileTreeFolders,
  forgottenFileTreeState,
  normalizedFileTree,
  sameFileTreeFiles,
  toggledFileTreeFolder,
} from '../../../src/ui/pull-request-file-tree/file-tree-state.ts'

const file = (path: string): FileTreeInput => ({ path, previousPath: null, status: 'modified' })
const files = [file('README.md'), file('src/top.ts'), file('src/a/one.ts'), file('src/a/two.ts'), file('lib/three.ts')]

describe('file tree state', () => {
  it('folds by path, opens by default, and folds or opens every folder', () => {
    const closed = toggledFileTreeFolder(initialFileTreeState, 'src/a', false, 'folder:src/a')
    expect(fileTreeRowsFor(files, closed.folds).map(row => row.key)).toEqual([
      'file:README.md',
      'folder:src',
      'file:src/top.ts',
      'folder:src/a',
      'folder:lib',
      'file:lib/three.ts',
    ])
    const allClosed = foldedAllFileTreeFolders(closed, false, ['src', 'src/a', 'lib'], 'folder:src')
    expect(fileTreeRowsFor(files, allClosed.folds).map(row => row.key)).toEqual(['file:README.md', 'folder:src', 'folder:lib'])
    const allOpened = foldedAllFileTreeFolders(allClosed, true, ['src', 'src/a', 'lib'], 'folder:src')
    expect(fileTreeRowsFor(files, allOpened.folds).map(row => row.key)).toContain('file:src/a/one.ts')
  })

  it('finds the nearest visible folder when a row is hidden under a closed folder', () => {
    const previousRows = fileTreeRowsFor(files, {})
    const rows = fileTreeRowsFor(files, { 'src/a': false })
    expect(fileTreeNearestVisibleKeyOf(rows, 'file:src/a/two.ts')).toBe('folder:src/a')
    expect(fileTreeNearestVisibleKeyOf(rows, 'file:src/a/two.ts', previousRows)).toBe('folder:src/a')
    const topClosed = fileTreeRowsFor(files, { src: false })
    expect(fileTreeNearestVisibleKeyOf(topClosed, 'file:src/a/two.ts')).toBe('folder:src')
    expect(fileTreeNearestVisibleKeyOf(topClosed, null)).toBe('file:README.md')
  })

  it('moves a removed file to the next surviving row before the previous one in the old list', () => {
    const list = [file('a.ts'), file('b.ts'), file('c.ts'), file('d.ts')]
    const previousRows = fileTreeRowsFor(list, {})
    const withoutB = fileTreeRowsFor([file('a.ts'), file('c.ts'), file('d.ts')], {})
    expect(fileTreeNearestVisibleKeyOf(withoutB, 'file:b.ts', previousRows)).toBe('file:c.ts')
    const withoutLast = fileTreeRowsFor([file('a.ts'), file('b.ts'), file('c.ts')], {})
    expect(fileTreeNearestVisibleKeyOf(withoutLast, 'file:d.ts', previousRows)).toBe('file:c.ts')
  })

  it('moves the active key to a visible row and keeps a focused row in sight after the list changes', () => {
    const focused = { ...initialFileTreeState, activeKey: 'file:src/a/two.ts', focused: true }
    const normalized = normalizedFileTree(focused, [file('README.md'), file('src/b/other.ts')])
    expect(normalized.state.activeKey).toBe('file:README.md')
    expect(normalized.focusKey).toBe('file:README.md')
    const near = normalizedFileTree(focused, [file('README.md'), file('src/top.ts'), file('src/a/one.ts'), file('lib/three.ts')], { files, folds: {} })
    expect(near.state.activeKey).toBe('folder:lib')
    expect(near.focusKey).toBe('folder:lib')
    const unfocused = normalizedFileTree({ ...focused, focused: false }, [file('README.md')])
    expect(unfocused.focusKey).toBeNull()
    expect(normalizedFileTree(focused, files).state).toBe(focused)
    expect(normalizedFileTree({ ...focused, chosenPath: 'src/a/gone.ts' }, files).state.chosenPath).toBeNull()
    expect(
      sameFileTreeFiles(
        files,
        files.map(each => ({ ...each })),
      ),
    ).toBe(true)
    expect(sameFileTreeFiles(files, files.slice(1))).toBe(false)
  })

  it('forgets folds, choice and drawer on another pull request while keeping the layout width', () => {
    const state = {
      ...initialFileTreeState,
      folds: { src: false },
      activeKey: 'folder:src',
      chosenPath: 'src/a/one.ts',
      drawerOpen: true,
      compact: true,
      focused: true,
    }
    expect(forgottenFileTreeState(state)).toEqual({ ...initialFileTreeState, compact: true })
  })

  it('uses the remembered setting on a wide pane and the drawer only on a compact one', () => {
    expect(fileTreeShownIn(initialFileTreeState, { showFileTree: false })).toBe(false)
    expect(fileTreeShownIn(initialFileTreeState, { showFileTree: true })).toBe(true)
    expect(fileTreeShownIn({ ...initialFileTreeState, compact: true }, { showFileTree: true })).toBe(false)
    expect(fileTreeShownIn({ ...initialFileTreeState, compact: true, drawerOpen: true }, { showFileTree: false })).toBe(true)
  })
})
