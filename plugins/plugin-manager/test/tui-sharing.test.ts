import { assert, describe, it } from '@effect/vitest'
import type { Schema } from 'effect'
import screen from '../src/tui/sharing.ts'

/**
 * The terminal's `/sharing` screen (multiplayer M42): the solo / shared indicator as its first row, the first Share on a
 * solo home, and back to solo on a shared one, or the list of what still holds it shared.
 */

const solo = {
  on: false,
  reason: 'solo',
  summary: 'Solo: only you use this installation',
  adds: [{ id: 'web-auth', name: 'Web auth', description: 'Sign-in links' }],
  mode: 'solo',
  profile: 'minimal',
  holds: [],
}
const team = {
  on: true,
  reason: 'setting',
  summary: 'Shared: the team profile is on for this installation',
  adds: [],
  mode: 'team',
  profile: 'team',
  holds: [],
}
const held = {
  ...team,
  mode: 'shared',
  profile: null,
  reason: 'data',
  detail: 'members_orgs',
  summary: 'Shared: people data is stored here (members_orgs)',
  holds: [
    { kind: 'data', id: 'members_orgs', label: '1 organization' },
    { kind: 'token', id: 'bob', label: 'bob signs in with a server token' },
  ],
}

const keysFor = (output: Schema.Json) => {
  const rows = screen.rows(output)
  return rows.map(row => [
    row.key,
    screen.actions
      .filter(action => action.appliesTo?.(row) ?? true)
      .map(action => action.key)
      .join(''),
  ])
}

describe('the sharing TUI screen', () => {
  it('reads solo first, then offers Share and Share with a team', () => {
    const rows = screen.rows(solo)
    assert.strictEqual(rows[0]?.label, '○ Solo')
    // M61: the solo set has a name, said beside the sentence; a team home's profile is its mode, so it adds nothing.
    assert.strictEqual(rows[0]?.detail, 'Solo: only you use this installation · profile minimal')
    assert.strictEqual(screen.rows(team)[0]?.detail, 'Shared: the team profile is on for this installation')
    const { profile: _profile, ...older } = solo
    assert.strictEqual(screen.rows(older)[0]?.detail, 'Solo: only you use this installation', 'a server older than M61')
    assert.deepStrictEqual(keysFor(solo), [
      ['state', ''],
      ['share', 's'],
      ['team', 't'],
    ])
    const share = screen.actions.find(action => action.key === 's')
    const withTeam = screen.actions.find(action => action.key === 't')
    assert.deepStrictEqual([share?.operation, share?.input(rows[1]!), share?.confirm], ['sharing.start', {}, true])
    assert.deepStrictEqual([withTeam?.operation, withTeam?.input(rows[2]!), withTeam?.after], ['sharing.start', { team: true }, 'reload'])
  })

  it('reads team on a team home and offers back to solo, which keeps threads, runs and accounts', () => {
    const rows = screen.rows(team)
    assert.strictEqual(rows[0]?.label, '● Team')
    assert.deepStrictEqual(keysFor(team), [
      ['state', ''],
      ['solo', 'o'],
    ])
    assert.include(rows[1]?.detail ?? '', 'Threads, runs and accounts stay')
    const stop = screen.actions.find(action => action.key === 'o')
    assert.deepStrictEqual([stop?.operation, stop?.input(rows[1]!), stop?.confirm], ['sharing.stop', {}, true])
  })

  it('lists what holds a shared home shared and offers no back to solo', () => {
    const rows = screen.rows(held)
    assert.strictEqual(rows[0]?.label, '● Shared')
    assert.deepStrictEqual(
      rows.map(row => [row.key, row.label, row.section]),
      [
        ['state', '● Shared', 'this installation'],
        ['team', 'Turn on the team profile', 'this installation'],
        ['hold:data:members_orgs', '1 organization', 'still shared'],
        ['hold:token:bob', 'bob signs in with a server token', 'still shared'],
      ],
    )
    assert.deepStrictEqual(
      keysFor(held).map(([, keys]) => keys),
      ['', 't', '', ''],
      'a held home can still take the team profile, never back to solo',
    )
  })

  // M55: the two sets Settings › Sharing lists, read from `sharing.status`, each plugin under its own section and the
  // person's own switch said where it overrides the set. A row of a set offers no key: it says, it does not switch.
  it('lists what solo leaves off and what team turns on, with the person’s own switches, after the offers', () => {
    const sets = [
      {
        profile: 'solo',
        plugins: [
          { id: 'members', name: 'Members' },
          { id: 'comments', name: 'Comments', yours: 'on' },
        ],
      },
      {
        profile: 'team',
        plugins: [
          { id: 'members', name: 'Members' },
          { id: 'presence', name: 'Presence', yours: 'off' },
        ],
      },
    ]
    const rows = screen.rows({ ...solo, sets } as never)
    assert.deepStrictEqual(
      rows.map(row => [row.key, row.label, row.detail, row.section]),
      [
        ['state', '○ Solo', 'Solo: only you use this installation · profile minimal', 'this installation'],
        ['share', 'Share', 'Sign-in links, presence and comments for the people you invite', 'this installation'],
        ['team', 'Share with a team', 'The team profile: members, invitations, comments, presence and multiplayer', 'this installation'],
        ['set:solo:members', 'Members', 'solo leaves it off', 'solo (minimal) leaves off'],
        ['set:solo:comments', 'Comments', 'stays on: you switched it on', 'solo (minimal) leaves off'],
        ['set:team:members', 'Members', 'team turns it on', 'team turns on'],
        ['set:team:presence', 'Presence', 'stays off: you switched it off', 'team turns on'],
      ],
    )
    assert.deepStrictEqual(
      keysFor({ ...solo, sets }).map(([, keys]) => keys),
      ['', 's', 't', '', '', '', ''],
      'a set row offers no key',
    )
    assert.deepStrictEqual(
      screen.rows({ ...team, sets } as never).map(row => row.key),
      ['state', 'solo', 'set:solo:members', 'set:solo:comments', 'set:team:members', 'set:team:presence'],
      'a team home lists the sets too',
    )
  })

  it('shows only where the host serves sharing.status', () => {
    assert.isTrue(screen.when?.({ channel: 'local', selected: null, tools: null }))
    assert.isFalse(screen.when?.({ channel: 'remote', selected: null, tools: [{ operation: 'threads.list' }] }))
    assert.isTrue(screen.when?.({ channel: 'remote', selected: null, tools: [{ operation: 'sharing.status' }] }))
  })
})
