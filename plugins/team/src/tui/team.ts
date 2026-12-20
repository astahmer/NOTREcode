import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { TeamFeed, TeamView, teamFeed, teamList, teamPick } from '../contracts.ts'
import { Schema } from 'effect'

/**
 * The team space in the TUI (`plans/04-federation-multiplayer.md`, chunk F): `team.list` gives the roster of every team this
 * installation is in and `team.feed` the threads of every teammate it may see (never a private one, never a transcript).
 * Two readings, two sections, and Enter on a feed row opens that thread. An installation in several teams lists them first,
 * numbered, and shows one: the one this person picked with Enter there or with `/team <number|name>` (M39, D105). The `/team` name is on a local install from the first frame (it runs the same plugins as `notre team`, so the
 * screen says how to turn the built-in on), and on a remote connection only while it exposes `team.feed`, so a remote
 * shows no dead screen.
 *
 * Answering a join request and asking a teammate for steering are the owner's operations (`plans/04-federation-multiplayer.md`,
 * T7 and T10, neither built yet): the screen carried keys on `team.decide` and `team.steer.ask` before any plugin served
 * them, so they are gone until those operations exist, and the feed's `requests` field is not read either.
 */

const RowKey = Schema.Struct({ thread: Schema.String })

/** The thread a feed row names, or null on a roster, problem or empty row: only a thread row opens. */
const openOf = (row: ScreenRow): string | null => (row.key.startsWith('thread:') ? ScreenSpecs.decode(RowKey, row.data).thread : null)

/**
 * The team the screen shows when the installation is in several (M39, D105): the one this person picked last (`team.list`
 * marks it), else the first. One team at a time, as in the web panel, so the frame is that team's people and threads.
 */
const shownOf = (teams: ReadonlyArray<typeof TeamView.Type>) => teams.find(team => team.picked === true) ?? teams[0]

/**
 * The sections a row lands in. With several teams the roster and feed are named after the shown team, so the frame says
 * which one it is; one team keeps the two flat sections.
 */
const sectionsOf = (teams: ReadonlyArray<typeof TeamView.Type>, shown: typeof TeamView.Type | undefined) => {
  const grouped = teams.length > 1 && shown !== undefined
  const name = shown?.signed.roster.name ?? ''
  return {
    grouped,
    roster: grouped ? `${name} · roster` : 'roster',
    feed: grouped ? `${name} · feed` : 'feed',
    // A problem carries no team, so it gets one trailing section rather than a guess at which team failed.
    problems: grouped ? 'unanswered' : 'feed',
  }
}

const TeamRowKey = Schema.Struct({ team: Schema.String })

/**
 * One row per team, numbered as `/team <number>` and `team.pick` count them, the shown one marked: Enter on a row picks
 * it, so the next frame, the next `/team` and the web panel open on it.
 */
const teamRows = (teams: ReadonlyArray<typeof TeamView.Type>, shown: typeof TeamView.Type | undefined): ReadonlyArray<ScreenRow> =>
  teams.length < 2
    ? []
    : teams.map((team, index) => ({
        key: `team:${team.signed.roster.team}`,
        label: `${team === shown ? '▸' : ' '} ${index + 1} ${team.signed.roster.name}`,
        detail: `${team.signed.roster.repoKey} · ${team.signed.roster.members.length} members${team === shown ? ' · shown' : ''}`,
        section: 'teams',
        data: { team: team.signed.roster.team },
      }))

/** One row per member of the shown team: who it is, its role, and where the team's repository lives. */
const rosterRows = (team: typeof TeamView.Type | undefined, sections: ReturnType<typeof sectionsOf>): ReadonlyArray<ScreenRow> =>
  team === undefined
    ? []
    : team.signed.roster.members.map(member => ({
        key: `member:${team.signed.roster.team}:${member.installation}`,
        label: `${member.role === 'admin' ? '★' : '·'} ${member.name}`,
        detail: `${member.role} · ${team.signed.roster.repoKey} · ${member.url}`,
        section: sections.roster,
        data: {},
      }))

/** One row per visible thread of the shown team, then one per teammate that did not answer: a feed never hides a problem. */
const feedRows = (feed: typeof TeamFeed.Type, team: typeof TeamView.Type | undefined, sections: ReturnType<typeof sectionsOf>): ReadonlyArray<ScreenRow> => [
  ...feed.rows
    .filter(row => !sections.grouped || row.team === team?.signed.roster.team)
    .map(row => ({
      key: `thread:${row.thread}`,
      label: row.title,
      detail: `${row.owner} · ${row.level} · ${row.run === null ? 'idle' : row.run.status}`,
      section: sections.feed,
      data: { thread: row.thread },
    })),
  ...feed.problems.map(problem => ({
    key: `problem:${problem.member}`,
    label: `! ${problem.member} did not answer`,
    detail: `${problem.problem} — ${problem.hint}`,
    section: sections.problems,
    data: {},
  })),
]

const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const teams = ScreenSpecs.decode(Schema.Array(TeamView), output)
  const shown = shownOf(teams)
  const sections = sectionsOf(teams, shown)
  const listed = [
    ...teamRows(teams, shown),
    ...rosterRows(shown, sections),
    ...(also === undefined ? [] : feedRows(ScreenSpecs.decode(TeamFeed, also), shown, sections)),
  ]
  if (listed.length > 0) return listed
  // No team: one row says the one command that makes one, instead of an empty screen.
  return [{ key: 'empty', label: 'No team yet', detail: 'notre team create <project>', section: 'roster', data: {} }]
}

/** The teams on this installation, their rosters, and the threads of every teammate this one may see. */
const teamScreen: ScreenSpec = {
  id: 'team',
  title: 'Team',
  slash: 'team',
  load: { operation: teamList.id, input: () => ({}) },
  // The feed needs a team; with none it is skipped rather than failed, and the roster row says what to do.
  also: { operation: teamFeed.id, input: () => ({}), when: primary => Array.isArray(primary) && primary.length > 0 },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === teamFeed.id),
  // `/team 2` or `/team beta`: the same pick Enter makes on a team row, before the screen reads its rows.
  argument: { operation: teamPick.id, input: argument => ({ team: argument }) },
  rows,
  actions: [
    {
      key: 'return',
      label: 'Show',
      operation: teamPick.id,
      input: row => ({ team: ScreenSpecs.decode(TeamRowKey, row.data).team }),
      confirm: false,
      appliesTo: row => row.key.startsWith('team:'),
      after: 'reload',
    },
  ],
  open: openOf,
}

export default teamScreen
