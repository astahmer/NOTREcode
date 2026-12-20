import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import { faceFixtures } from '../../../tooling/ui-scenes/faces.ts'
import type { TeamComment, TeamFeedProblem, TeamFeedRow, TeamMember, TeamView } from '../src/contracts.ts'

/**
 * The Team panel's scenes (`plugins/team/src/ui/team.ts`): no team yet with the join field, the read in flight, a read
 * that failed, and an owned team — its signed roster with a second admin and a member, three shared threads (one
 * steerable with a run, one somebody watches) and a teammate that did not answer. The comments scene opens the first
 * row's notes, which the agent never reads, on a member's installation. Members and the notes' authors wear their
 * profile pictures (M37): on the owner's installation Pat is its own person and the others are peers; on Grace's, her
 * own row is (`self`) and Pat is the peer.
 *
 * The invite link a minted code draws names the page's own address, which the sandbox serves on an ephemeral port, so no
 * scene presses Invite: `team-ui.effect.test.ts` proves the link and its Copy.
 */

const day = 86_400_000
const now = 1_796_490_000_000
const key = 'z6MkPatKey'
const did = (name: string) => `did:key:z6Mk${name}`
const teamId = `notre://${key}/team/acme`
const threadOf = (id: string) => `notre://${key}/thread/${id}`

const member = (name: string, role: TeamMember['role'], joined: number): TeamMember => ({
  installation: did(name),
  url: `https://${name.toLowerCase()}.acme.dev:7340`,
  participant: name.toLowerCase(),
  name,
  role,
  joinedAt: now - joined * day,
})

const acme: TeamView = {
  signed: {
    roster: {
      team: teamId,
      name: 'acme',
      repoKey: 'github.com/acme/app',
      version: 4,
      members: [{ ...member('Pat', 'admin', 40), installation: `did:key:${key}` }, member('Ada', 'admin', 21), member('Grace', 'member', 3)],
      issuedAt: now - day,
    },
    signature: 'c2lnbmVk',
  },
  verified: true,
  own: true,
  project: '/home/pat/acme/app',
}

const row = (over: Partial<TeamFeedRow> & Pick<TeamFeedRow, 'thread' | 'title' | 'owner'>): TeamFeedRow => ({
  team: teamId,
  project: 'github.com/acme/app',
  level: 'team',
  updatedAt: now - 3_600_000,
  run: null,
  watchers: 0,
  attended: false,
  ...over,
})

const rows: ReadonlyArray<TeamFeedRow> = [
  row({
    thread: threadOf('t-41'),
    title: 'Retry the upload with a queue',
    owner: 'Ada',
    level: 'steerable',
    run: { id: 'run-7', status: 'running' },
    watchers: 2,
    attended: true,
  }),
  row({ thread: threadOf('t-38'), title: 'Speed up the test suite', owner: 'Grace', watchers: 1, attended: true }),
  row({ thread: threadOf('t-35'), title: 'Draft the release notes', owner: 'Ada', updatedAt: now - day }),
]

const unreachable: TeamFeedProblem = {
  member: did('Linus'),
  url: 'https://linus.acme.dev:7340',
  problem: 'peers.ask answered unreachable after 5 s',
  hint: 'Ask Linus to start notrecode, or check the address with notre team list.',
}

/** A note as Grace's installation reads it: `installation` is where its author came from, `null` for Grace's own. */
const comment = (id: string, author: string, installation: string | null, text: string, ago: number): TeamComment => ({
  id,
  thread: threadOf('t-41'),
  author,
  installation,
  text,
  at: now - ago,
})

const comments = [
  comment('c1', 'grace', null, 'The retry should back off: the API rate-limits after three calls.', 2 * 3_600_000),
  comment('c2', 'pat', `did:key:${key}`, 'Agreed — keep the queue in memory for now, we can persist it later.', 3_600_000),
]

/**
 * The same team as Grace's installation holds it: joined, so no project to share and no roster action, which leaves the
 * first shared row and its notes inside the capture's 800 px.
 */
const joined: TeamView = { ...acme, own: false, project: null, self: did('Grace') }

/** The members' pictures on the owner's installation: Pat is this one's person, Ada and Grace peers who announced theirs. */
const ownerFaces = faceFixtures([
  { id: 'pat', installation: null, name: 'Pat' },
  { id: 'ada', installation: did('Ada'), name: 'Ada' },
  { id: 'grace', installation: did('Grace'), name: 'Grace' },
])

/** The same people as Grace's installation knows them: Grace is its own person, Pat and Ada peers. */
const graceFaces = faceFixtures([
  { id: 'pat', installation: `did:key:${key}`, name: 'Pat' },
  { id: 'ada', installation: did('Ada'), name: 'Ada' },
  { id: 'grace', installation: null, name: 'Grace' },
])

const list = { operation: 'team.list', reply: { ok: true as const, output: [acme] } }
const feed = { operation: 'team.feed', reply: { ok: true as const, output: { rows, problems: [unreachable], accepted: 0 } } }

/**
 * One person on two teams (M39, D105): acme, which Pat owns, and globex, which Pat joined and last picked, so the panel
 * opens on globex with the switcher above it. Each team is an organization too (D104), named in `org`.
 */
const globexId = 'notre://z6MkLin/team/globex'
const globex: TeamView = {
  signed: {
    roster: {
      team: globexId,
      name: 'globex',
      repoKey: 'github.com/globex/site',
      version: 2,
      members: [
        { ...member('Lin', 'admin', 60), installation: did('Lin'), url: 'https://lin.globex.dev:7340' },
        { ...member('Pat', 'member', 2), installation: `did:key:${key}` },
      ],
      issuedAt: now - 2 * day,
    },
    signature: 'c2lnbmVk',
  },
  verified: true,
  own: false,
  project: '/home/pat/globex/site',
  self: `did:key:${key}`,
  picked: true,
  org: 'team-globex',
}
const several = {
  operation: 'team.list',
  reply: { ok: true as const, output: [{ ...acme, org: 'team-acme' }, globex] },
}
const severalFeed = {
  operation: 'team.feed',
  reply: {
    ok: true as const,
    output: {
      rows: [
        ...rows,
        row({ team: globexId, project: 'github.com/globex/site', thread: 'notre://z6MkLin/thread/g-12', title: 'Move the site to the new CDN', owner: 'Lin' }),
      ],
      problems: [],
      accepted: 0,
    },
  },
}
const linFaces = faceFixtures([
  { id: 'pat', installation: null, name: 'Pat' },
  { id: 'ada', installation: did('Ada'), name: 'Ada' },
  { id: 'grace', installation: did('Grace'), name: 'Grace' },
  { id: 'lin', installation: did('Lin'), name: 'Lin' },
])
const pickGlobex = { operation: 'team.pick', reply: { ok: true as const, output: { team: globexId, name: 'globex' } } }

export default defineScenes({
  plugin: 'team',
  scenes: [
    {
      id: 'team-empty',
      label: 'No team yet: make one from a terminal, or join with a link',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'team.list', reply: { ok: true, output: [] } }],
    },
    { id: 'team-loading', label: 'Reading the teams', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'team-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'team.list', reply: { ok: false, error: 'TeamFailure: database is locked — check the SQLite file' } }],
    },
    {
      id: 'team-populated',
      label: 'An owned team: three members, three shared threads and a teammate that did not answer',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [list, feed, ...ownerFaces],
    },
    {
      id: 'team-comments',
      label: 'The notes left on a shared thread, which its agent never reads',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'team.list', reply: { ok: true, output: [joined] } },
        { operation: 'team.feed', reply: { ok: true, output: { rows, problems: [], accepted: 0 } } },
        { operation: 'team.comments', reply: { ok: true, output: { comments } } },
        ...graceFaces,
      ],
    },
    { id: 'team-phone', label: 'The team on a phone', state: 'phone', viewport: 'phone', fixtures: [list, feed, ...ownerFaces] },
    {
      id: 'team-several',
      label: 'Two teams: the switcher, open on the one Pat last picked',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [several, severalFeed, pickGlobex, ...linFaces],
    },
    {
      id: 'team-several-phone',
      label: 'Two teams on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [several, severalFeed, pickGlobex, ...linFaces],
    },
  ],
})
