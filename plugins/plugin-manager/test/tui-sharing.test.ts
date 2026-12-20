import { assert, describe, it } from '@effect/vitest'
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
  profile: null,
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

const keysFor = (output: unknown) => {
  const rows = screen.rows(output as never)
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
    assert.strictEqual(rows[0]?.detail, 'Solo: only you use this installation')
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

  it('shows only where the host serves sharing.status', () => {
    assert.isTrue(screen.when?.({ channel: 'local', selected: null, tools: null }))
    assert.isFalse(screen.when?.({ channel: 'remote', selected: null, tools: [{ operation: 'threads.list' }] }))
    assert.isTrue(screen.when?.({ channel: 'remote', selected: null, tools: [{ operation: 'sharing.status' }] }))
  })
})
