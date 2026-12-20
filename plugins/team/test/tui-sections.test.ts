import { assert, describe, it } from '@effect/vitest'
import { ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { TeamFeed, TeamView } from '../src/contracts.ts'
import teamScreen from '../src/tui/team.ts'

/**
 * The team space in the TUI: an installation in several teams lists them by number and shows one of them (M39, D105), the
 * one this person picked, with its roster and feed sections named after it so the frame says which team they are.
 * `/team` keeps its two sections, byte for byte, when the installation is in one team (the frames in
 * `plugins/team/test/screen-team.test.ts` are that case).
 */

const threadOf = (owner: string, id: string) => `notre://${owner}/thread/${id}`

const view = (options: { readonly team: string; readonly name: string }): typeof TeamView.Type => ({
  signed: {
    roster: {
      team: `notre://z6Mkowner/team/${options.team}`,
      name: options.name,
      repoKey: 'github.com/acme/app',
      version: 2,
      members: [
        {
          installation: `did:key:z6Mk${options.team}admin`,
          url: 'https://owner.example:7777',
          participant: options.name,
          name: options.name,
          role: 'admin',
          joinedAt: 0,
        },
        {
          installation: `did:key:z6Mk${options.team}member`,
          url: 'https://member.example:7777',
          participant: `${options.name}Member`,
          name: options.name === 'Alpha' ? 'Ada' : 'Grace',
          role: 'member',
          joinedAt: 1,
        },
      ],
      issuedAt: 0,
    },
    signature: 'sig',
  },
  verified: true,
  own: false,
  project: null,
})

const feedRow = (options: { readonly team: string; readonly name: string }): (typeof TeamFeed.Type)['rows'][number] => ({
  team: `notre://z6Mkowner/team/${options.team}`,
  thread: threadOf('z6Mkowner', `t-${options.team}`),
  title: `${options.name} thread`,
  project: 'github.com/acme/app',
  owner: options.name === 'Alpha' ? 'Ada' : 'Grace',
  level: 'team',
  updatedAt: 2,
  run: null,
  watchers: 0,
  attended: false,
})

const feed = (rows: ReadonlyArray<(typeof TeamFeed.Type)['rows'][number]>): typeof TeamFeed.Type => ({
  rows,
  problems: [
    { member: 'did:key:z6Mkgrace', url: 'https://grace.example:7777', problem: 'peers.ask answered unreachable', hint: 'Ask Grace to reopen the app.' },
  ],
  accepted: 0,
})

/** The screen's rows, from the JSON its two operations answer: the same boundary the TUI hands the spec. */
const rowsOf = (teams: ReadonlyArray<typeof TeamView.Type>, feedOutput: typeof TeamFeed.Type) =>
  teamScreen.rows(Schema.encodeSync(Schema.Array(TeamView))(teams), Schema.encodeSync(TeamFeed)(feedOutput))

describe('the team screen sections', () => {
  it('/team in several teams lists them by number, and shows one team: the picked one, else the first (M39, D105)', () => {
    const alpha = view({ team: 't1', name: 'Alpha' })
    const beta = view({ team: 't2', name: 'Beta' })
    const both = feed([feedRow({ team: 't2', name: 'Beta' }), feedRow({ team: 't1', name: 'Alpha' })])
    const first = rowsOf([alpha, beta], both)

    // A number and a name per team, so `/team 2` and `/team beta` say which; the shown one is marked.
    assert.deepStrictEqual(ScreenSpecs.sections(first), ['teams', 'Alpha · roster', 'Alpha · feed', 'unanswered'])
    assert.deepStrictEqual(
      first.filter(row => row.section === 'teams').map(row => row.label),
      ['▸ 1 Alpha', '  2 Beta'],
    )
    // Only the shown team's people and threads: Beta's Grace and Beta's thread wait for Beta to be picked.
    assert.isUndefined(first.find(row => row.label.includes('Grace')))
    assert.deepStrictEqual(
      first.filter(row => row.key.startsWith('thread:')).map(row => row.label),
      ['Alpha thread'],
    )

    const picked = rowsOf([alpha, { ...beta, picked: true }], both)
    assert.deepStrictEqual(ScreenSpecs.sections(picked), ['teams', 'Beta · roster', 'Beta · feed', 'unanswered'])
    assert.deepStrictEqual(
      picked.filter(row => row.section === 'teams').map(row => row.label),
      ['  1 Alpha', '▸ 2 Beta'],
    )
    assert.strictEqual(picked.find(row => row.label.includes('Grace'))?.section, 'Beta · roster')
  })

  it('Enter on a team row picks it with team.pick and reads the screen again; /team <name|number> runs the same pick', () => {
    const rows = rowsOf([view({ team: 't1', name: 'Alpha' }), view({ team: 't2', name: 'Beta' })], feed([]))
    const beta = rows.find(row => row.label.endsWith('2 Beta'))
    if (beta === undefined) return assert.fail('a row per team')
    const action = teamScreen.actions.find(entry => entry.key === 'return')
    assert.strictEqual(action?.operation, 'team.pick')
    assert.strictEqual(action?.after, 'reload')
    assert.isTrue(action?.appliesTo?.(beta))
    assert.deepStrictEqual(action?.input(beta), { team: 'notre://z6Mkowner/team/t2' })
    // A member row is not a team: Enter there does nothing it did not do before.
    const member = rows.find(row => row.key.startsWith('member:'))
    if (member === undefined) return assert.fail('the shown team has members')
    assert.isFalse(action?.appliesTo?.(member))
    assert.deepStrictEqual(teamScreen.argument?.input('beta'), { team: 'beta' })
    assert.strictEqual(teamScreen.argument?.operation, 'team.pick')
  })

  it('/team keeps the roster and feed sections of an installation in one team', () => {
    const alpha = view({ team: 't1', name: 'Alpha' })
    const rows = rowsOf([alpha], feed([feedRow({ team: 't1', name: 'Alpha' })]))

    assert.deepStrictEqual(ScreenSpecs.sections(rows), ['roster', 'feed'])
  })
})
