import { describe, expect, it } from '@effect/vitest'
import type { Thread } from '../src/contracts.ts'
import { Option } from 'effect'
import { ThreadRow } from '../src/ui/thread-list-helpers.ts'

const by = (id: string, installation: string | null): Thread['createdBy'] => ({ id, kind: 'human', installation })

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
    expect(Option.isNone(ThreadRow.creator(mine, Option.some('owner'))), 'my own thread carries no label').toBe(true)
    expect(Option.getOrThrow(ThreadRow.creator(remote, Option.some('owner'))), 'someone else is named').toBe('mac')
    expect(Option.getOrThrow(ThreadRow.creator(foreignInstall, Option.some('owner'))), 'another installation is named').toBe('other-install')
    // A page that does not know who it is (the dev transport) labels only a thread from another installation.
    expect(Option.isNone(ThreadRow.creator(remote, Option.none())), 'no viewer: a bare participant is not enough').toBe(true)
    expect(Option.getOrThrow(ThreadRow.creator(foreignInstall, Option.none()))).toBe('other-install')
  })
})

it('a root project keeps a visible label', () => {
  expect(ThreadRow.projectGroups([{ ...threadBy('root', null), project: '/' }], [])[0]?.label).toBe('/')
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
  const naming = ThreadRow.creatorNaming({ viewer: Option.some('josselin'), names: { anthony: 'Anthony', 'mcp:claude-code': 'Claude Code' } })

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
    expect(ThreadRow.creatorNaming({ viewer: Option.none(), names: {} })(rows[0]!).label, 'a client’s id reads without its prefix').toBe('claude-code')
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
    expect(ThreadRow.startedByKeeps(rows[4]!, '', Option.some('josselin'))).toBe(true)
    expect(ThreadRow.startedByKeeps(rows[4]!, '@me', Option.some('josselin'))).toBe(true)
    expect(ThreadRow.startedByKeeps(rows[1]!, '@me', Option.some('josselin'))).toBe(false)
    expect(ThreadRow.startedByKeeps(rows[0]!, '@me|mcp:claude-code', Option.some('josselin'))).toBe(true)
    expect(ThreadRow.startedByKeeps(rows[4]!, '@me', Option.none())).toBe(false)
  })
})
