import { assert, describe, it } from '@effect/vitest'
import { BoardViews } from '../src/board-view.ts'
import type { Column, Item } from '../src/contracts.ts'

/** The board's view model (plugins/backlog/README.md L1–L8, D2): what a link names, and what the board then draws. */

const columns: ReadonlyArray<Column> = [
  { id: 'todo', name: 'Todo', category: 'todo' },
  { id: 'doing', name: 'Doing', category: 'doing' },
  { id: 'done', name: 'Done', category: 'done' },
]

const person = { id: 'ana', kind: 'human' }

const item = (fields: { id: string; title: string } & Partial<Item>): Item => ({
  body: '',
  status: 'todo',
  priority: 'none',
  tags: [],
  assignee: null,
  parent: null,
  project: null,
  attention: 'none',
  attentionNote: null,
  links: [],
  claim: null,
  external: null,
  budgetMicros: null,
  estimate: null,
  dueOn: null,
  rank: 0,
  revision: 0,
  createdBy: person,
  createdAt: 1,
  updatedAt: 1,
  ...fields,
})

const items: ReadonlyArray<Item> = [
  item({ id: 'aaaa', title: 'Login bug', priority: 'urgent', tags: ['web', 'bug'], assignee: person, estimate: 3, rank: 2 }),
  item({ id: 'bbbb', title: 'Docs', status: 'doing', priority: 'low', estimate: 1, rank: 1 }),
  item({ id: 'cccc', title: 'Child', parent: 'aaaa', status: 'done', tags: ['web'], rank: 3 }),
  item({ id: 'dddd', title: 'Second child', parent: 'aaaa', attention: 'needs-input', rank: 4, dueOn: '2026-12-01' }),
]

const titles = (groups: ReturnType<typeof BoardViews.groups>) => groups.map(group => `${group.key}:${group.items.map(each => each.id).join(',')}`)

describe('board view', () => {
  it('a plain board writes no parameter, and a link with every option reads back the same view', () => {
    assert.deepStrictEqual(Object.values(BoardViews.toParams(BoardViews.defaultView)).join(''), '', 'the default view keeps a clean address')
    const view = {
      ...BoardViews.defaultView,
      layout: 'list' as const,
      group: 'label' as const,
      order: 'due' as const,
      desc: true,
      props: ['id' as const],
      empty: true,
      subs: false,
      attention: true,
      labels: ['web'],
      project: '/work/app, old',
      search: 'bug',
    }
    assert.deepStrictEqual(BoardViews.fromParams(BoardViews.toParams(view)), view)
    assert.deepStrictEqual(
      BoardViews.fromParams({ layout: 'gantt', group: 'team' }),
      BoardViews.defaultView,
      'an unknown value opens the default, so an old link still opens',
    )
    assert.deepStrictEqual(
      BoardViews.fromParams(BoardViews.toParams({ ...BoardViews.defaultView, props: [] })).props,
      [],
      'hiding every property survives the round trip',
    )
  })

  it('a status board keeps every column in board order, manual order inside, and sums the estimates', () => {
    const groups = BoardViews.groups(BoardViews.defaultView, columns, items)
    assert.deepStrictEqual(titles(groups), ['todo:aaaa,dddd', 'doing:bbbb', 'done:cccc'])
    assert.strictEqual(groups[0]?.estimate, 3)
    const list = BoardViews.groups(
      { ...BoardViews.defaultView, layout: 'list' },
      columns,
      items.filter(each => each.status !== 'doing'),
    )
    assert.deepStrictEqual(titles(list), ['todo:aaaa,dddd', 'done:cccc'], 'a list drops an empty group unless empty is on')
  })

  it('groups by priority, assignee, label and parent, with the "No …" group last; a two-label item sits in both', () => {
    assert.deepStrictEqual(titles(BoardViews.groups({ ...BoardViews.defaultView, group: 'priority' }, columns, items)), [
      'urgent:aaaa',
      'low:bbbb',
      'none:cccc,dddd',
    ])
    assert.deepStrictEqual(titles(BoardViews.groups({ ...BoardViews.defaultView, group: 'assignee' }, columns, items)), ['ana:aaaa', '__none:bbbb,cccc,dddd'])
    assert.deepStrictEqual(titles(BoardViews.groups({ ...BoardViews.defaultView, group: 'label' }, columns, items)), [
      'bug:aaaa',
      'web:aaaa,cccc',
      '__none:bbbb,dddd',
    ])
    const parents = BoardViews.groups({ ...BoardViews.defaultView, group: 'parent' }, columns, items)
    assert.deepStrictEqual(titles(parents), ['aaaa:cccc,dddd', '__none:bbbb,aaaa'])
    assert.strictEqual(parents[0]?.title, 'b:aaaa Login bug')
  })

  it('filters by attention, sub-items, priority, label and search; orders by due, priority or reversed', () => {
    const ids = (view: typeof BoardViews.defaultView) => BoardViews.groups({ ...view, group: 'none' }, columns, items)[0]?.items.map(each => each.id) ?? []
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, attention: true }), ['dddd'])
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, subs: false }), ['bbbb', 'aaaa'])
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, priorities: ['urgent', 'low'] }), ['bbbb', 'aaaa'])
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, labels: ['web'] }), ['aaaa', 'cccc'])
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, search: 'CHILD' }), ['cccc', 'dddd'])
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, search: 'b:bbbb' }), ['bbbb'])
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, order: 'due' }), ['dddd', 'aaaa', 'bbbb', 'cccc'], 'a due day first, then by priority')
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, order: 'priority', desc: true }).at(-1), 'aaaa', 'reversed priority ends on the urgent item')
    assert.deepStrictEqual(ids({ ...BoardViews.defaultView, desc: true }), ['bbbb', 'aaaa', 'cccc', 'dddd'], 'manual order has no reverse')
  })

  it('filters by one project, or by the items of none, and offers each project the items are in once', () => {
    const board = [
      item({ id: 'aaaa', title: 'App', project: '/work/app', rank: 1 }),
      item({ id: 'bbbb', title: 'Lib', project: '/work/lib', rank: 2 }),
      item({ id: 'cccc', title: 'App too', project: '/work/app', rank: 3 }),
      item({ id: 'dddd', title: 'Loose', rank: 4 }),
    ]
    const ids = (project: string) =>
      BoardViews.groups({ ...BoardViews.defaultView, group: 'none', project }, columns, board)[0]?.items.map(each => each.id) ?? []
    assert.deepStrictEqual(ids(''), ['aaaa', 'bbbb', 'cccc', 'dddd'])
    assert.deepStrictEqual(ids('/work/app'), ['aaaa', 'cccc'])
    assert.deepStrictEqual(ids(BoardViews.noProject), ['dddd'])
    assert.deepStrictEqual(ids('/work/gone'), [], 'a link to a project the board does not know shows none of its items')
    assert.deepStrictEqual(BoardViews.projects(board), ['/work/app', '/work/lib'])
  })

  it('a drop writes what the target group means', () => {
    const login = items[0]
    assert.isDefined(login)
    assert.deepStrictEqual(BoardViews.dropWrite({ group: 'status', item: login, from: 'todo', to: 'doing' }), { _tag: 'Move', status: 'doing' })
    assert.deepStrictEqual(BoardViews.dropWrite({ group: 'priority', item: login, from: 'urgent', to: 'low' }), { _tag: 'Priority', priority: 'low' })
    assert.deepStrictEqual(BoardViews.dropWrite({ group: 'assignee', item: login, from: 'ana', to: '__none' }), { _tag: 'Assignee', assignee: null })
    assert.deepStrictEqual(BoardViews.dropWrite({ group: 'label', item: login, from: 'web', to: 'ops' }), { _tag: 'Labels', tags: ['bug', 'ops'] })
    assert.deepStrictEqual(BoardViews.dropWrite({ group: 'label', item: login, from: 'web', to: '__none' }), { _tag: 'Labels', tags: ['bug'] })
    assert.deepStrictEqual(
      BoardViews.dropWrite({ group: 'parent', item: login, from: '__none', to: 'aaaa' }),
      { _tag: 'Nothing' },
      'an item is never its own parent',
    )
    assert.deepStrictEqual(BoardViews.dropWrite({ group: 'status', item: login, from: 'todo', to: 'todo' }), { _tag: 'Nothing' })
  })

  it('the caret moves within a column, across columns to the nearest row, and through a list as one list', () => {
    const groups = BoardViews.groups(BoardViews.defaultView, columns, items)
    assert.strictEqual(BoardViews.neighbourIn(groups, 'aaaa', 'down'), 'dddd')
    assert.strictEqual(BoardViews.neighbourIn(groups, 'aaaa', 'up'), undefined, 'the top of a column is a boundary')
    assert.strictEqual(BoardViews.neighbourIn(groups, 'dddd', 'right'), 'bbbb', 'the next column clamps to its last row')
    assert.strictEqual(BoardViews.neighbourIn(groups, 'bbbb', 'left'), 'aaaa')
    assert.strictEqual(BoardViews.neighbourIn(groups, 'gone', 'down'), 'aaaa', 'no caret yet: the first item')
    assert.strictEqual(BoardViews.neighbourInList(groups, 'dddd', 'down'), 'bbbb')
  })

  it('a parent reads its children progress; the manual anchor is the card above the drop', () => {
    assert.deepStrictEqual(BoardViews.subProgress(columns, items, 'aaaa'), { done: 1, total: 2 })
    const todo = BoardViews.groups(BoardViews.defaultView, columns, items)[0]
    assert.isDefined(todo)
    assert.strictEqual(BoardViews.anchorBefore(todo, 0, ['bbbb']), null, 'the top of a column is the top of the order')
    assert.strictEqual(BoardViews.anchorBefore(todo, 2, ['bbbb']), 'dddd')
    assert.strictEqual(BoardViews.anchorBefore(todo, 1, ['aaaa']), null, 'the dragged card is not its own anchor')
  })

  it('the feed reads like a chat history: oldest first, newest beside the composer, one heading per day', () => {
    const noon = new Date(2026, 11, 5, 12).getTime()
    const day = 24 * 60 * 60 * 1000
    const feed = BoardViews.feed(
      [
        item({ id: 'aaaa', title: 'a', updatedAt: noon - 3 * day }),
        item({ id: 'bbbb', title: 'b', updatedAt: noon - 60_000 }),
        item({ id: 'cccc', title: 'c', updatedAt: noon - day }),
        item({ id: 'dddd', title: 'd', updatedAt: noon - 30 * day }),
      ],
      noon,
    )
    assert.deepStrictEqual(
      feed.map(section => `${section.title}:${section.items.map(each => each.id).join(',')}`),
      ['Thursday, Nov 5:dddd', 'Wednesday, Dec 2:aaaa', 'Yesterday:cccc', 'Today:bbbb'],
    )
  })

  it('a collapsed group is marked and keeps its items for its count; the others are untouched', () => {
    const groups = BoardViews.groups(BoardViews.defaultView, columns, items, ['doing'])
    assert.deepStrictEqual(
      groups.map(group => [group.key, group.collapsed, group.items.length]),
      [
        ['todo', false, 2],
        ['doing', true, 1],
        ['done', false, 1],
      ],
    )
  })
})
