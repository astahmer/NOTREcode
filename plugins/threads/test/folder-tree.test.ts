import { assert, describe, it } from '@effect/vitest'
import type { Thread } from '@notrecode/threads/contracts'
import { type FolderPlacement, FolderRules, type ThreadFolder } from '../src/folder-rules.ts'
import { FolderTree } from '../src/ui/folder-tree.ts'

const thread = (id: string): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'owner', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const folder = (id: string, parent: string | null = null): ThreadFolder => ({ id, name: id, parent, path: id, threads: 0 })

const placed = (entry: string, into: string, archived = false): FolderPlacement => ({ thread: entry, folder: into, archived })

// work › client › old, and home beside it.
const folders = FolderRules.inTreeOrder([folder('work'), folder('client', 'work'), folder('old', 'client'), folder('home')])
const placements = [placed('a', 'work'), placed('b', 'client'), placed('c', 'old')]

const drawn = (collapsed: ReadonlyArray<string> = [], carrying = false, threads = ['a', 'b', 'c', 'loose']) =>
  FolderTree.groups({ folders, placements, threads: threads.map(thread), collapsed, carrying, order: each => each })

describe('the thread list grouped by folder', () => {
  it('draws every folder in tree order, empty ones too, and the rest under No folder', () => {
    assert.deepStrictEqual(
      drawn().map(group => [group.label, group.depth, group.threads.map(each => each.id)]),
      [
        ['home', 0, []],
        ['work', 0, ['a']],
        ['client', 1, ['b']],
        ['old', 2, ['c']],
        ['No folder', 0, ['loose']],
      ],
    )
  })

  it('folds a folder with everything inside it, and its header counts all of it', () => {
    const [home, work, rest] = drawn([FolderTree.keyOf('work')])
    assert.deepStrictEqual([home?.label, work?.label, rest?.label], ['home', 'work', 'No folder'])
    assert.strictEqual(work?.held, 3)
    // A project of that name folds nothing here.
    assert.strictEqual(drawn(['work']).length, 5)
  })

  it('draws No folder only while it holds a thread, or while something is carried', () => {
    assert.notInclude(
      drawn([], false, ['a']).map(group => group.label),
      'No folder',
    )
    assert.include(
      drawn([], true, ['a']).map(group => group.label),
      'No folder',
    )
  })

  it('counts places from the bottom of a phone with every folder still above what is inside it', () => {
    const groups = drawn()
    const places = FolderTree.fromBottom(groups)
    assert.deepStrictEqual(
      groups
        .map((group, at) => ({ label: group.label, at: places[at] ?? -1 }))
        .toSorted((left, right) => right.at - left.at)
        .map(each => each.label),
      ['No folder', 'work', 'client', 'old', 'home'],
    )
  })

  it('keeps a thread of a folder that is gone under No folder', () => {
    const groups = FolderTree.groups({ folders: [], placements, threads: [thread('a')], collapsed: [], order: each => each })
    assert.deepStrictEqual(
      groups.map(group => [group.label, group.threads.length]),
      [['No folder', 1]],
    )
  })

  it('takes a thread or a folder anywhere but where it is, and never a folder into itself', () => {
    const input = { folders, placements }
    const take = (carried: string, to: string | null) => FolderTree.takes(input, { _tag: 'Folder', folder: carried }, to)
    assert.deepStrictEqual(
      [take('client', 'work'), take('client', 'client'), take('client', 'old'), take('client', 'home'), take('client', null), take('work', null)],
      [false, false, false, true, true, false],
    )
    const put = (to: string | null) => FolderTree.takes(input, { _tag: 'Thread', thread: 'a' }, to)
    assert.deepStrictEqual([put('work'), put('client'), put(null), put('gone')], [false, true, true, false])
    assert.isFalse(FolderTree.takes(input, { _tag: 'Thread', thread: 'loose' }, null))
  })

  it('offers in the menu what a drop would take', () => {
    const labels = FolderTree.destinations({ folders, placements }, { _tag: 'Folder', folder: 'client' }).map(each => each.folder)
    assert.deepStrictEqual(labels, ['home', null])
  })

  it('asks for the threads its folders hold, but not archived ones', () => {
    assert.deepStrictEqual(FolderTree.placedThreads([placed('a', 'work'), placed('z', 'work', true)]), ['a'])
  })
})
