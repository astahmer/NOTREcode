import { assert, describe, it } from '@effect/vitest'
import type { MenuItem } from '@notrecode/runtime-contracts/ui'
import { menuEntries } from '../src/menu-items.ts'

/** What a context menu lists of the plugins' entries: filled from what it is open on, in group, rank and id order. */

const item = (over: Partial<MenuItem>): MenuItem => ({
  _tag: 'MenuItem',
  plugin: 'backlog',
  id: 'add-message',
  menu: 'message',
  title: 'Add to backlog',
  command: 'page.backlog.add',
  input: { title: '{title}', body: '{text}' },
  ...over,
})

describe('menuEntries', () => {
  it('fills the templates from the facts and keeps only the entries of the menu asked for', () => {
    const entries = menuEntries({
      items: [item({}), item({ id: 'other', menu: 'file', input: { path: '{path}' } })],
      menu: 'message',
      facts: { threadId: 't1', messageId: 'm1', text: 'Fix the login', title: 'Fix the login' },
    })
    assert.deepStrictEqual(entries, [
      {
        value: 'plugin:backlog/add-message',
        label: 'Add to backlog',
        icon: undefined,
        group: 'plugin',
        command: 'page.backlog.add',
        input: { title: 'Fix the login', body: 'Fix the login' },
      },
    ])
  })

  it('leaves out an entry whose template names a fact empty right now: a tab that is not a thread', () => {
    const tab = item({ menu: 'tab', input: { threadId: '{threadId}' } })
    assert.deepStrictEqual(menuEntries({ items: [tab], menu: 'tab', facts: { panel: 'p1', threadId: '' } }), [])
    assert.strictEqual(menuEntries({ items: [tab], menu: 'tab', facts: { panel: 'p1', threadId: 't1' } }).length, 1)
  })

  it('keeps a number fact a number where the template names it alone, and words where it sits in text', () => {
    const fork = item({ id: 'fork', input: { threadId: '{threadId}', atSeq: '{seq}', label: 'at {seq}' } })
    const [entry] = menuEntries({ items: [fork], menu: 'message', facts: { threadId: 't1', seq: 12 } })
    assert.deepStrictEqual(entry?.input, { threadId: 't1', atSeq: 12, label: 'at 12' })
  })

  it('sorts by group, then rank, then id', () => {
    const entries = menuEntries({
      items: [
        item({ id: 'z', input: {} }),
        item({ id: 'b', input: {}, group: 'copy' }),
        item({ id: 'a', input: {}, group: 'copy', rank: 5 }),
        item({ id: 'o', input: {}, group: 'open' }),
      ],
      menu: 'message',
      facts: {},
    })
    assert.deepStrictEqual(
      entries.map(entry => entry.value),
      ['plugin:backlog/o', 'plugin:backlog/b', 'plugin:backlog/a', 'plugin:backlog/z'],
    )
  })
})
