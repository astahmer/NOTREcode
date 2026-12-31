import { describe, expect, it } from '@effect/vitest'
import type { Thread } from '../src/contracts.ts'
import { Option } from 'effect'
import { ThreadRow } from '../src/ui/thread-list-helpers.ts'

const by = (id: string, installation: string | null): Thread['createdBy'] => ({ id, kind: 'human', installation })

/** Who reads the list: their participant, and this installation's did once the page learned it. */
const reader = (participant?: string, installation?: string) => ({
  participant: Option.fromNullishOr(participant),
  installation: Option.fromNullishOr(installation),
})

const threadBy = (id: string, installation: string | null): Thread => ({
  id: `thread-${id}`,
  title: id,
  project: null,
  createdBy: by(id, installation),
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

describe('thread row creator label', () => {
  it('names who started a thread when that is not the viewer, and nothing for the viewer itself', () => {
    const mine = threadBy('owner', null)
    const remote = threadBy('mac', null)
    const foreignInstall = threadBy('other-install', 'abc')
    expect(Option.isNone(ThreadRow.creator(mine, reader('owner'))), 'my own thread carries no label').toBe(true)
    expect(Option.getOrThrow(ThreadRow.creator(remote, reader('owner'))), 'someone else is named').toBe('mac')
    expect(Option.getOrThrow(ThreadRow.creator(foreignInstall, reader('owner'))), 'another installation is named').toBe('other-install')
    // A page that does not know who it is (the dev transport) labels only a thread from another installation.
    expect(Option.isNone(ThreadRow.creator(remote, reader())), 'no viewer: a bare participant is not enough').toBe(true)
    expect(Option.getOrThrow(ThreadRow.creator(foreignInstall, reader()))).toBe('other-install')
  })
})

it('a root project keeps a visible label', () => {
  expect(ThreadRow.projectGroups([{ ...threadBy('root', null), project: '/' }], [])[0]?.label).toBe('/')
})

it('orders Needs you first by newest activity, like recent, between the list’s groups', () => {
  const old = { ...threadBy('old', null), updatedAt: 1, createdAt: 1 }
  const fresh = { ...threadBy('fresh', null), updatedAt: 2, createdAt: 2 }
  expect(ThreadRow.orderThreads([old, fresh], 'needs-you').map(thread => thread.id)).toEqual(['thread-fresh', 'thread-old'])
  expect(ThreadRow.orderActive([old, fresh], 'needs-you').map(thread => thread.id)).toEqual(['thread-fresh', 'thread-old'])
})

describe('who started a row, for Started by (multiplayer M77)', () => {
  const started = (id: string, createdBy: Thread['createdBy'], updatedAt: number): Thread => ({
    ...threadBy(id, null),
    id,
    createdBy,
    updatedAt,
    createdAt: updatedAt,
  })
  const josselin = by('josselin', null)
  const anthony = by('anthony', null)
  const claude: Thread['createdBy'] = { id: 'mcp:claude-code', kind: 'mcp', installation: null }
  const rows = [
    started('claude-new', claude, 9),
    started('anthony-old', anthony, 2),
    started('mine-old', josselin, 1),
    started('anthony-new', anthony, 8),
    started('mine-new', josselin, 7),
  ]
  const naming = ThreadRow.creatorNaming({ reader: reader('josselin'), names: { anthony: 'Anthony', 'mcp:claude-code': 'Claude Code' } })

  it('keys a shared row’s creator as its owner names them: the owner’s own person is the owner’s', () => {
    const shared = { ...started('x', by('alice', null), 1), id: 'notre://z6MkPeer/thread/x' }
    expect(ThreadRow.creatorKey(shared)).toBe('alice@did:key:z6MkPeer')
    expect(ThreadRow.creatorKey({ ...shared, createdBy: by('bob', 'did:key:z6MkOther') })).toBe('bob@did:key:z6MkOther')
    expect(ThreadRow.creatorKey(started('y', josselin, 1))).toBe('josselin')
    expect(ThreadRow.creatorKey({ ...started('z', josselin, 1), id: 'server:build-box/z' }), 'the owner’s own machine names them as this one does').toBe(
      'josselin',
    )
  })

  it('names Me first, then people by name, then agents and clients, and the id when no name is known', () => {
    expect(naming(rows[4]!)).toEqual({ key: 'josselin', label: 'Me', rank: '0' })
    expect(naming(rows[1]!).label).toBe('Anthony')
    expect(naming(rows[0]!).label).toBe('Claude Code')
    expect(ThreadRow.creatorNaming({ reader: reader(), names: {} })(rows[0]!).label, 'a client’s id reads without its prefix').toBe('claude-code')
  })

  it('orders by who started it: Me first, then the others by name, newest first within each', () => {
    expect(ThreadRow.orderThreads(rows, 'creator', naming).map(thread => thread.id)).toEqual([
      'mine-new',
      'mine-old',
      'anthony-new',
      'anthony-old',
      'claude-new',
    ])
    expect(ThreadRow.orderActive(rows, 'creator', naming).map(thread => thread.id)).toEqual([
      'mine-new',
      'mine-old',
      'anthony-new',
      'anthony-old',
      'claude-new',
    ])
  })

  it('groups the rows under who started them, Me first, each group folding by its own key', () => {
    const groups = ThreadRow.creatorGroups(rows, ['by:anthony'], 'recent', naming)
    expect(groups.map(group => [group.key, group.label, group.collapsed, group.threads.map(thread => thread.id)])).toEqual([
      ['by:josselin', 'Me', false, ['mine-new', 'mine-old']],
      ['by:anthony', 'Anthony', true, ['anthony-new', 'anthony-old']],
      ['by:mcp:claude-code', 'Claude Code', false, ['claude-new']],
    ])
  })

  it('keeps a row Started by keeps: Me as the reader, and every row with none picked', () => {
    expect(ThreadRow.startedByKeeps(rows[4]!, '', reader('josselin'))).toBe(true)
    expect(ThreadRow.startedByKeeps(rows[4]!, '@me', reader('josselin'))).toBe(true)
    expect(ThreadRow.startedByKeeps(rows[1]!, '@me', reader('josselin'))).toBe(false)
    expect(ThreadRow.startedByKeeps(rows[0]!, '@me|mcp:claude-code', reader('josselin'))).toBe(true)
    expect(ThreadRow.startedByKeeps(rows[4]!, '@me', reader())).toBe(false)
  })

  // A thread our own person started on a peer: its owner names them by our did, and this page reads them as its own.
  describe('a shared row our own person started', () => {
    const self = 'did:key:z6MkSelf'
    const ours = { ...started('ours', by('josselin', self), 5), id: 'notre://z6MkPeer/thread/ours' }

    it('keys them as this installation’s once the page knows its did, and as the peer’s person before', () => {
      expect(ThreadRow.creatorKey(ours, Option.some(self))).toBe('josselin')
      expect(ThreadRow.creatorKey(ours)).toBe(`josselin@${self}`)
      expect(ThreadRow.creatorKey({ ...ours, createdBy: by('alice', null) }, Option.some(self)), 'the owner’s own person stays theirs').toBe(
        'alice@did:key:z6MkPeer',
      )
    })

    it('reads them as Me: their label, their group, their place in the creator order and Started by', () => {
      const me = reader('josselin', self)
      expect(Option.isNone(ThreadRow.creator(ours, me)), 'no name beside the reader’s own title').toBe(true)
      expect(ThreadRow.mine(ours, me)).toBe(true)
      expect(ThreadRow.mine(ours, reader('josselin')), 'before the page knows its did, a peer’s josselin is not the reader').toBe(false)
      expect(ThreadRow.mine({ ...ours, createdBy: by('josselin', 'did:key:z6MkOther') }, me), 'a namesake elsewhere is not the reader').toBe(false)
      const naming = ThreadRow.creatorNaming({ reader: me, names: {} })
      expect(naming(ours)).toEqual({ key: 'josselin', label: 'Me', rank: '0' })
      expect(ThreadRow.creatorGroups([ours, rows[4]!, rows[1]!], [], 'recent', naming).map(group => [group.key, group.threads.map(row => row.id)])).toEqual([
        ['by:josselin', ['mine-new', ours.id]],
        ['by:anthony', ['anthony-old']],
      ])
      expect(ThreadRow.orderThreads([rows[1]!, ours], 'creator', naming).map(row => row.id)).toEqual([ours.id, 'anthony-old'])
      expect(ThreadRow.startedByKeeps(ours, '@me', me)).toBe(true)
      expect(ThreadRow.startedByKeeps(ours, 'josselin', me)).toBe(true)
      expect(ThreadRow.startedByKeeps(ours, '@me', reader('josselin')), 'a did the page does not know is not its own').toBe(false)
    })
  })
})

describe('ThreadRow.wantsWords', () => {
  it('says what a waiting run wants in words, never the raw tool id', () => {
    expect(ThreadRow.wantsWords('fs.edit', 'theme.ts')).toBe('Wants to edit theme.ts')
    expect(ThreadRow.wantsWords('shell.run', '')).toBe('Wants to run')
    expect(ThreadRow.wantsWords('web.fetchPage', '')).toBe('Wants to fetch page')
    expect(ThreadRow.wantsWords('mcp:github:create_issue', '')).toBe('Wants to create issue')
  })
})
