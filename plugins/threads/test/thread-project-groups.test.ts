import { assert, describe, it } from '@effect/vitest'
import type { Thread } from '@notrecode/threads/contracts'
import type { ThreadSort } from '../src/thread-sort.ts'
import { ThreadRow } from '../src/ui/thread-list-helpers.ts'

const thread = (id: string, project: string | null, updatedAt: number): Thread => ({
  id,
  title: id,
  project,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

describe('thread list project groups', () => {
  it('groups threads by project, the last updated project first and the projectless last', () => {
    const groups = ThreadRow.projectGroups(
      [thread('a', '/work/harness', 5), thread('b', null, 9), thread('c', '/work/alpha', 7), thread('d', '/work/harness', 3)],
      [],
    )
    assert.deepStrictEqual(
      groups.map(group => group.key),
      ['/work/alpha', '/work/harness', ''],
    )
    assert.deepStrictEqual(
      groups.find(group => group.key === '/work/harness')?.threads.map(item => item.id),
      ['a', 'd'],
      'a group keeps newest first',
    )
    assert.strictEqual(groups[2]?.label, 'No project')
  })

  it('puts the project with the latest activity first on Newest, last on Oldest, and in name order by title', () => {
    const threads = [
      thread('a', '/work/alpha', 2),
      thread('b', '/work/zeta', 9),
      thread('c', '/work/mid', 5),
      thread('d', '/work/alpha', 4),
      thread('e', null, 99),
    ]
    const known = ['/work/fresh']
    const keys = (sort: 'recent' | 'oldest' | 'title') => ThreadRow.projectGroups(threads, [], sort, known).map(group => group.key)
    assert.deepStrictEqual(keys('recent'), ['/work/zeta', '/work/mid', '/work/alpha', '/work/fresh', ''])
    assert.deepStrictEqual(keys('oldest'), ['/work/alpha', '/work/mid', '/work/zeta', '/work/fresh', ''])
    assert.deepStrictEqual(keys('title'), ['/work/alpha', '/work/mid', '/work/zeta', '/work/fresh', ''])
  })

  it('a known project with no thread yet keeps its own empty group', () => {
    const groups = ThreadRow.projectGroups([thread('a', '/work/harness', 5)], [], 'recent', ['/work/new-app', '/work/harness'])
    assert.deepStrictEqual(
      groups.map(group => [group.key, group.threads.length]),
      [
        ['/work/harness', 1],
        ['/work/new-app', 0],
      ],
    )
  })

  it('leads with pinned projects, puts archived ones after the active ones, and keeps the projectless last', () => {
    const groups = ThreadRow.projectGroups(
      [thread('a', '/work/beta', 5), thread('b', null, 9)],
      [],
      'recent',
      ['/work/alpha', '/work/beta', '/work/gamma'],
      undefined,
      undefined,
      ['/work/gamma'],
      ['/work/alpha'],
    )
    assert.deepStrictEqual(
      groups.map(group => group.key),
      ['/work/gamma', '/work/beta', '/work/alpha', ''],
    )
  })

  it('heads two folders of the same name with the parent that tells them apart', () => {
    const groups = ThreadRow.projectGroups(
      [thread('a', '/home/me/a/project', 5), thread('b', '/home/me/b/project', 4), thread('c', '/home/me/dev/harness', 3)],
      [],
    )
    assert.deepStrictEqual(
      groups.map(group => [group.key, group.label]),
      [
        ['/home/me/a/project', 'a/project'],
        ['/home/me/b/project', 'b/project'],
        ['/home/me/dev/harness', 'harness'],
      ],
      'only the namesakes grow a parent',
    )
  })

  describe('the order of the projects follows the sort', () => {
    const threads = [thread('a', '/work/alpha', 5), thread('b', '/work/beta', 9), thread('c', '/work/gamma', 7), thread('d', null, 99)]
    const keys = (sort: ThreadSort, standing?: Parameters<typeof ThreadRow.projectGroups>[5]) =>
      ThreadRow.projectGroups(threads, [], sort, [], undefined, standing).map(group => group.key.replace('/work/', ''))
    const standing = { usedAt: {}, works: () => false, needsYou: () => false }

    it('the last updated first, the reverse, and by name either way', () => {
      assert.deepStrictEqual(keys('recent'), ['beta', 'gamma', 'alpha', ''])
      assert.deepStrictEqual(keys('oldest'), ['alpha', 'gamma', 'beta', ''])
      assert.deepStrictEqual(keys('title'), ['alpha', 'beta', 'gamma', ''])
      assert.deepStrictEqual(keys('title-desc'), ['gamma', 'beta', 'alpha', ''])
    })

    it('a project whose newest thread is not loaded stands where its last use puts it', () => {
      assert.deepStrictEqual(keys('recent', { ...standing, usedAt: { '/work/alpha': 20 } }), ['alpha', 'beta', 'gamma', ''])
    })

    it('two projects at work lead and keep their places whichever wrote last', () => {
      const started = (id: string, project: string, createdAt: number, updatedAt: number) => ({ ...thread(id, project, updatedAt), createdAt })
      const order = (first: number, second: number) =>
        ThreadRow.projectGroups(
          [started('a', '/work/alpha', 1, first), started('b', '/work/beta', 2, second), started('c', '/work/gamma', 3, 100)],
          [],
          'recent',
          [],
          undefined,
          { ...standing, works: each => each.id !== 'c' },
        ).map(group => group.key)
      assert.deepStrictEqual(order(10, 20), ['/work/beta', '/work/alpha', '/work/gamma'])
      assert.deepStrictEqual(order(20, 10), order(10, 20), 'a message moves neither')
    })

    it('Needs you first puts the project of a thread that waits on the person first', () => {
      const waits = { ...standing, needsYou: (each: Thread) => each.id === 'a' }
      assert.deepStrictEqual(keys('needs-you', waits), ['alpha', 'beta', 'gamma', ''])
      assert.deepStrictEqual(keys('recent', waits), ['beta', 'gamma', 'alpha', ''])
    })
  })

  it('collapses a group without touching the others', () => {
    const threads = [thread('a', '/work/harness', 5), thread('b', null, 9)]
    const groups = ThreadRow.projectGroups(threads, [''])
    assert.deepStrictEqual(
      groups.map(group => group.collapsed),
      [false, true],
    )
    assert.strictEqual(ThreadRow.projectLabel('/work/harness'), 'harness', 'a group is named by its folder')
  })

  it('names the archived toast and normalises a typed title', () => {
    assert.strictEqual(ThreadRow.archiveToast('Fix the sidebar'), 'Archived “Fix the sidebar”')
    assert.strictEqual(ThreadRow.archiveToast('Fix the sidebar', ['1 automation turned off']), 'Archived “Fix the sidebar” · 1 automation turned off')
    assert.strictEqual(ThreadRow.renameTitle('  Release notes  '), 'Release notes')
    assert.isNull(ThreadRow.renameTitle('   '), 'an empty title cancels the rename')
    assert.strictEqual(ThreadRow.renameTitle('x'.repeat(250))?.length, 200)
  })
})
