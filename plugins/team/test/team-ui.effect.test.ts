// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { TeamComment, TeamFeedProblem, TeamFeedRow, TeamMember, TeamView } from '../src/contracts.ts'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import {
  AskRemoveMember,
  Comment,
  CopyCode,
  InviteCode,
  JoinWithLink,
  LoadComments,
  LoadTeam,
  memberPerson,
  PickTeam,
  RemoveMember,
  SetLevel,
  SetRole,
  TeamMessage,
  TeamNoDeps,
  teamUrl,
} from '../src/ui/team.ts'

/**
 * The Team panel (`plans/04-federation-multiplayer.md`, chunk E): the signed roster with its roles, the feed of teammates' visible
 * threads, a comment box that never becomes a thread message, the level of a thread or its project, and the invite code.
 * Fixed data, no server: the scene mounts the real component and answers its Commands itself.
 */

const did = (name: string) => `did:key:z${name}`
const ownerKey = did('owner').slice('did:key:'.length)
const teamId = `notre://${ownerKey}/team/t1`
const thread = `notre://${ownerKey}/thread/t-1`
/** A second team on the same installation, for the repository `github.com/acme/other`. */
const otherTeamId = `notre://${ownerKey}/team/t2`
const otherThread = `notre://${ownerKey}/thread/t-2`

const member = (name: string, over: Partial<TeamMember> = {}): TeamMember => ({
  installation: did(name),
  url: `https://${name}.example:7777`,
  participant: name,
  name,
  role: 'member',
  joinedAt: 1_700_000_000_000,
  ...over,
})

const team = (
  over: {
    readonly members?: ReadonlyArray<TeamMember>
    readonly own?: boolean
    readonly project?: string | null
    readonly verified?: boolean
    /** A second team of the same installation: its id, its name and the repository it shares. */
    readonly team?: string
    readonly name?: string
    readonly repoKey?: string
    /** This installation's did, as `team.list` answers it since M37. */
    readonly self?: string
  } = {},
): TeamView => ({
  signed: {
    roster: {
      team: over.team ?? teamId,
      name: over.name ?? 'acme',
      repoKey: over.repoKey ?? 'github.com/acme/app',
      version: 2,
      members: [...(over.members ?? [member('owner', { installation: did('owner'), participant: 'owner', role: 'admin' }), member('Ada')])],
      issuedAt: 1_700_000_000_000,
    },
    signature: 'sig',
  },
  verified: over.verified ?? true,
  own: over.own ?? true,
  project: over.project === undefined ? '/p/app' : over.project,
  ...(over.self === undefined ? {} : { self: over.self }),
})

/** The second team this installation is in: another repository, another roster. */
const globex = (over: { readonly own?: boolean } = {}): TeamView =>
  team({ team: otherTeamId, name: 'globex', repoKey: 'github.com/acme/other', project: '/p/other', own: over.own ?? true })

const row = (over: Partial<TeamFeedRow> = {}): TeamFeedRow => ({
  team: teamId,
  thread,
  title: 'Fix the watcher race',
  project: 'github.com/acme/app',
  owner: 'Ada',
  level: 'team',
  updatedAt: 1_700_000_100_000,
  run: null,
  watchers: 0,
  attended: false,
  ...over,
})

/** A second team on another repository: an installation may hold several, so the panel picks one. */
const betaId = `notre://${ownerKey}/team/t2`
const betaThread = `notre://${ownerKey}/thread/t-9`

const beta = (): TeamView => ({
  signed: {
    roster: {
      team: betaId,
      name: 'beta',
      repoKey: 'github.com/acme/beta',
      version: 1,
      members: [member('owner', { installation: did('owner'), participant: 'owner', role: 'admin' })],
      issuedAt: 1_700_000_000_000,
    },
    signature: 'sig',
  },
  verified: true,
  own: false,
  project: null,
})

const comment = (id: string, text: string, author = 'Ada', installation?: string | null): TeamComment => ({
  id,
  thread,
  author,
  ...(installation === undefined ? {} : { installation }),
  text,
  at: 1_700_000_200_000,
})

const problem = (): TeamFeedProblem => ({
  member: did('Grace'),
  url: 'https://grace.example:7777',
  problem: 'peers.ask answered unreachable',
  hint: 'Ask Grace to reopen the app, or remove it from the roster.',
})

const loaded = (
  options: { readonly teams?: ReadonlyArray<TeamView>; readonly rows?: ReadonlyArray<TeamFeedRow>; readonly problems?: ReadonlyArray<TeamFeedProblem> } = {},
) => TeamMessage.Loaded({ teams: [...(options.teams ?? [team()])], rows: [...(options.rows ?? [row()])], problems: [...(options.problems ?? [])] })

const button = (name: string) => HtmlLocator.role('button', { name })
/** The address this page is served from: an invite link carries it as the owner's `at`, and `team.join` calls it. */
const served = () => globalThis.location.origin
const inRow = (locator: Locator.Locator) => Locator.inside(Locator.attr('data-feed-row', thread), locator)
const inMember = (name: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-member', did(name)), locator)

describe('Team on Effect UI', () => {
  it.effect('scene: with no team it names the one command that creates one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, TeamMessage.Loaded({ teams: [], rows: [], problems: [] }))
        .expect(Locator.attr('id', 'team-empty'))
        .toExist()
        .expect(Locator.text('notre team create'))
        .toExist()
        .expect(Locator.attr('data-feed-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is no team', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, TeamMessage.Failed({ message: 'TeamFailure: team.list is not exposed by this server — add it to server.expose' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('TeamFailure: team.list is not exposed by this server — add it to server.expose')
        .expect(Locator.attr('id', 'team-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the roster names every member and its role, and the owner row carries no role or removal action', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [] }))
        .expect(Locator.text('github.com/acme/app · v2 · verified'))
        .toExist()
        .expect(inMember('owner', Locator.text('admin · owner')))
        .toExist()
        .expect(inMember('Ada', Locator.text('member')))
        .toExist()
        .expect(inMember('owner', button('Remove')))
        .toBeAbsent()
        .expect(inMember('Ada', button('Remove')))
        .toExist()
    }),
  )

  // M31: a member wears the profile picture of the person they map to, over the initial; anyone who does not map keeps it.
  it.effect('scene: a member shows their profile picture over the initial once it is read, and keeps the initial without one', () =>
    Effect.gen(function* () {
      const photo = (name: string) => inMember(name, Locator.attr('data-part', 'photo'))
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      assert.deepStrictEqual(s.subscriptions, ['teamUrl'], 'no roster, no face to read')
      s.resolve(LoadTeam, loaded({ rows: [] }))
      // This installation created the team, so its owner row is its own person (a local profile); Ada is a peer's.
      const people = [
        { id: 'owner', installation: null },
        { id: 'Ada', installation: did('Ada') },
      ]
      const read = ProfilePictures.watch(people, pictures => TeamMessage.Faces({ pictures })).key
      assert.deepStrictEqual(s.subscriptions, ['teamUrl', read])
      s.expect(inMember('Ada', Locator.attr('data-member-face', ''))).toHaveText('A')
      s.expect(photo('Ada')).toBeAbsent()

      s.subscription(read, TeamMessage.Faces({ pictures: { 'owner@': 'data:image/png;base64,AA==' } }))
      s.expect(photo('owner')).toHaveAttribute('src', 'data:image/png;base64,AA==')
      // The initial stays under the picture, so a picture that fails to draw leaves the face it had.
      s.expect(inMember('owner', Locator.attr('data-member-face', ''))).toHaveText('o')
      s.expect(photo('Ada')).toBeAbsent()
      s.expect(inMember('Ada', Locator.attr('data-member-face', ''))).toHaveText('A')

      // A later read is the whole answer: the owner removed the picture and Ada set one, so the faces follow it.
      s.subscription(read, TeamMessage.Faces({ pictures: { [ProfilePictures.keyOf({ id: 'Ada', installation: did('Ada') })]: 'data:image/png;base64,AB==' } }))
      s.expect(photo('owner')).toBeAbsent()
      s.expect(inMember('owner', Locator.attr('data-member-face', ''))).toHaveText('o')
      s.expect(photo('Ada')).toHaveAttribute('src', 'data:image/png;base64,AB==')
    }),
  )

  it('maps a member to a person only when that is unambiguous: its own row on a team this installation created, else its installation', () => {
    const own = team()
    assert.deepStrictEqual(
      own.signed.roster.members.map(member => memberPerson(own, member)),
      [
        { id: 'owner', installation: null },
        { id: 'Ada', installation: did('Ada') },
      ],
    )
    // A team this installation joined, from a server that does not say which installation it is: every row is a peer's.
    const joined = team({ own: false })
    assert.deepStrictEqual(
      joined.signed.roster.members.map(member => memberPerson(joined, member)),
      [
        { id: 'owner', installation: did('owner') },
        { id: 'Ada', installation: did('Ada') },
      ],
    )
    // M37: `team.list` names this installation, so on a joined team its own row (Ada's here) is a local person too.
    const mine = team({ own: false, self: did('Ada') })
    assert.deepStrictEqual(
      mine.signed.roster.members.map(member => memberPerson(mine, member)),
      [
        { id: 'owner', installation: did('owner') },
        { id: 'Ada', installation: null },
      ],
    )
  })

  // M37: a comment shows its author's picture before their name when the answer says where the author came from.
  it.effect('scene: a comment shows its author’s picture once read, and an author the answer does not place shows the name alone', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded())
        .click(inRow(button('Comments')))
        .resolve(
          LoadComments,
          TeamMessage.CommentsLoaded({ thread, comments: [comment('c1', 'Placed', 'grace', did('Grace')), comment('c2', 'Older', 'Ada')] }),
        )
      const grace = { id: 'grace', installation: did('Grace') }
      const people = [{ id: 'owner', installation: null }, { id: 'Ada', installation: did('Ada') }, grace]
      const read = ProfilePictures.watch(people, pictures => TeamMessage.Faces({ pictures })).key
      assert.deepStrictEqual(s.subscriptions, ['teamUrl', read], 'one read for the roster and the comments’ authors')
      const face = (id: string) => Locator.inside(Locator.attr('data-comment', id), Locator.attr('data-part', 'photo'))
      s.expect(face('c1')).toBeAbsent()
      s.subscription(read, TeamMessage.Faces({ pictures: { [ProfilePictures.keyOf(grace)]: 'data:image/png;base64,AC==' } }))
      s.expect(face('c1')).toHaveAttribute('src', 'data:image/png;base64,AC==')
      // c2 was left before M37: nothing says which Ada wrote it, so it keeps the name alone.
      s.expect(face('c2')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-comment', 'c2'), Locator.text('Ada'))).toExist()
    }),
  )

  it.effect('scene: Make admin runs team.promote for that member, and Make member runs team.demote', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [] }))
        .click(inMember('Ada', button('Make admin')))
        .expectExact(SetRole.make({ team: teamId, member: did('Ada'), role: 'admin' }))
        .resolve(SetRole, TeamMessage.Changed())
        .expectExact(LoadTeam)
        .resolve(
          LoadTeam,
          loaded({
            teams: [
              team({ members: [member('owner', { installation: did('owner'), participant: 'owner', role: 'admin' }), member('Ada', { role: 'admin' })] }),
            ],
            rows: [],
          }),
        )
        .expect(inMember('Ada', button('Make member')))
        .toExist()
        .click(inMember('Ada', button('Make member')))
        .expectExact(SetRole.make({ team: teamId, member: did('Ada'), role: 'member' }))
        .resolve(SetRole, TeamMessage.Changed())
        .expectExact(LoadTeam)
        .resolve(LoadTeam, loaded({ rows: [] }))
    }),
  )

  it.effect('scene: Remove asks the page dialog first, naming the member, then removes with confirm: true', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [] }))
        .click(inMember('Ada', button('Remove')))
        .expectExact(AskRemoveMember.make({ team: teamId, member: did('Ada'), name: 'Ada' }))
        // A no keeps the member: no call runs.
        .resolve(AskRemoveMember, TeamMessage.Cancelled())
        .expectNone()
        .click(inMember('Ada', button('Remove')))
        .resolve(AskRemoveMember, TeamMessage.Confirmed({ team: teamId, member: did('Ada') }))
        .expectExact(RemoveMember.make({ team: teamId, member: did('Ada') }))
        .resolve(RemoveMember, TeamMessage.Failed({ message: 'TeamFailure: the last admin cannot be removed — promote another member first' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('TeamFailure: the last admin cannot be removed — promote another member first')
    }),
  )

  it.effect('scene: a feed row names its owner, title, level and run state, and opens the thread in its own panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [row({ level: 'steerable', run: { id: 'r1', status: 'waitingApproval' } })] }))
        .expect(inRow(Locator.text('Ada · steerable')))
        .toExist()
        .expect(inRow(Locator.text('github.com/acme/app · running · waitingApproval')))
        .toExist()
        .click(inRow(button('Fix the watcher race')))
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: thread } }))
    }),
  )

  it.effect("scene: a level button sets the thread's own level with team.visibility", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded())
        // The control says the state it changes (r34): the row's own level is the pressed segment.
        .expect(inRow(Locator.attr('data-level', 'steerable')))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(inRow(Locator.attr('data-level', 'team')))
        .toHaveAttribute('aria-pressed', 'true')
        // Invite is the page's one primary action, in its header (Linear's and Vercel's Members pages).
        .expect(Locator.inside(Locator.attr('data-panel-header'), button('Invite')))
        .toExist()
        .click(inRow(Locator.attr('data-level', 'steerable')))
        .expectExact(SetLevel.make({ team: teamId, thread, level: 'steerable' }))
        .resolve(SetLevel, TeamMessage.Changed())
        .expectExact(LoadTeam)
        .resolve(LoadTeam, loaded())
    }),
  )

  it.effect("scene: the project's level is set from the team header, not from a row", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [] }))
        .expect(Locator.inside(Locator.attr('data-team', teamId), Locator.text('Project visibility')))
        .toExist()
        .click(Locator.inside(Locator.attr('data-team', teamId), Locator.attr('data-level', 'team')))
        .expectExact(SetLevel.make({ team: teamId, project: '/p/app', level: 'team' }))
        .resolve(SetLevel, TeamMessage.Changed())
        .expectExact(LoadTeam)
        .resolve(LoadTeam, loaded({ rows: [] }))
    }),
  )

  it.effect('scene: a comment is typed and left with team.comment, then read back from team.comments', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded())
        .click(inRow(button('Comments')))
        .expectExact(LoadComments.make({ thread }))
        .resolve(LoadComments, TeamMessage.CommentsLoaded({ thread, comments: [comment('c1', 'The race is in the ready line.')] }))
        .expect(Locator.attr('data-comments', thread))
        .toExist()
        .expect(inRow(Locator.text('The race is in the ready line.')))
        .toExist()
        .type(HtmlLocator.label('Comment'), 'Looks good — ship it')
        .click(inRow(button('Comment')))
        .expectExact(Comment.make({ thread, text: 'Looks good — ship it' }))
        .resolve(Comment, TeamMessage.Commented({ thread }))
        .expectExact(LoadComments.make({ thread }))
        .resolve(
          LoadComments,
          TeamMessage.CommentsLoaded({ thread, comments: [comment('c1', 'The race is in the ready line.'), comment('c2', 'Looks good — ship it')] }),
        )
        .expect(inRow(Locator.text('Looks good — ship it')))
        .toExist()
    }),
  )

  // The title is the one `plugins/team/features.json` names as this feature's proof; the invite it now shows is one link.
  it.effect('scene: the invite code is minted, shown once, and copied', () =>
    Effect.gen(function* () {
      // What a teammate pastes into "Join with a link": the whole line, which is what "Join" parses.
      const link = `notre://${ownerKey}/team/t1?at=${served()}#code=mt_abc123`
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [] }))
        .click(button('Invite'))
        .expectExact(InviteCode.make({ team: teamId }))
        .resolve(InviteCode, TeamMessage.Invited({ team: teamId, code: 'mt_abc123', expiresAt: Date.UTC(2026, 11, 3, 17, 2) }))
        .expect(Locator.attr('data-invite-code', link))
        .toExist()
        .expect(Locator.text('Paste it to your teammate before 2026-12-03 17:02.'))
        .toExist()
        .click(button('Copy'))
        .expectExact(CopyCode.make({ link }))
        .resolve(CopyCode, TeamMessage.Copied({ link }))
        .expect(Locator.attr('id', 'team-notice'))
        .toHaveText('Invite link copied.')
    }),
  )

  it.effect('scene: the invite link the panel shows is the one "Join with a link" accepts', () =>
    Effect.gen(function* () {
      const link = `notre://${ownerKey}/team/t1?at=${served()}#code=mt_abc123`
      // The line the panel shows, typed into the field a teammate uses: it joins with this installation's address and
      // the code, never the bare code an invite used to copy.
      const join = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      join
        .resolve(LoadTeam, loaded({ teams: [], rows: [] }))
        .type(HtmlLocator.label('Join with a link'), link)
        .click(button('Join'))
        .expectExact(JoinWithLink.make({ url: served(), code: 'mt_abc123' }))
        .resolve(JoinWithLink, TeamMessage.Joined({ team: teamId, name: 'acme' }))
        .resolve(teamUrl.writing, undefined)
        .resolve(LoadTeam, loaded({ rows: [] }))
    }),
  )

  it.effect('scene: an unreachable teammate shows its problem and its hint, never a silently short feed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [], problems: [problem()] }))
        .expect(Locator.attr('data-feed-problems'))
        .toExist()
        .expect(Locator.text(`${did('Grace')} did not answer`))
        .toExist()
        .expect(Locator.text('Ask Grace to reopen the app, or remove it from the roster.'))
        .toExist()
    }),
  )

  it.effect('scene: two panels keep their own owner filter, and one filter changes neither the other nor the feed', () =>
    Effect.gen(function* () {
      const ada = row()
      const grace = row({ thread: `notre://${ownerKey}/thread/t-2`, title: 'Port the inbox', owner: 'Grace' })
      const first = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      const second = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      first
        .resolve(LoadTeam, loaded({ rows: [ada, grace] }))
        .expect(Locator.attr('data-feed-row', ada.thread))
        .toExist()
        .expect(Locator.attr('data-feed-row', grace.thread))
        .toExist()
        .click(button('Ada'))
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-feed-row', ada.thread))
        .toExist()
        .expect(Locator.attr('data-feed-row', grace.thread))
        .toBeAbsent()
      second
        .resolve(LoadTeam, loaded({ rows: [ada, grace] }))
        .expect(Locator.attr('data-feed-row', ada.thread))
        .toExist()
        .expect(Locator.attr('data-feed-row', grace.thread))
        .toExist()
        .expect(Locator.attr('data-feed-filtered-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a feed row says when a person watches it now, and says nothing when nobody does', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [row({ watchers: 2, attended: true }), row({ thread: betaThread, watchers: 0 })] }))
        .expect(inRow(Locator.attr('data-watchers', '2')))
        .toExist()
        .expect(inRow(Locator.text('2 watching')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-feed-row', betaThread), Locator.attr('data-watchers', '0')))
        .toBeAbsent()
    }),
  )

  it.effect('scene: picking the other team shows only its roster and its own rows', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ teams: [team(), beta()], rows: [row(), row({ team: betaId, thread: betaThread, title: 'Port the inbox' })] }))
        .click(Locator.attr('data-team-choice', betaId))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-team', betaId))
        .toExist()
        .expect(Locator.attr('data-team', teamId))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-row', betaThread))
        .toExist()
        .expect(Locator.attr('data-feed-row', thread))
        .toBeAbsent()
        .click(Locator.attr('data-team-choice', teamId))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-team', teamId))
        .toExist()
        .expect(Locator.attr('data-team', betaId))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-row', thread))
        .toExist()
    }),
  )

  it.effect('scene: two panels keep their own team, and picking one leaves the other where it was', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      const second = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      first
        .resolve(LoadTeam, loaded({ teams: [team(), beta()], rows: [row(), row({ team: betaId, thread: betaThread })] }))
        .click(Locator.attr('data-team-choice', betaId))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-team', teamId))
        .toBeAbsent()
      second
        .resolve(LoadTeam, loaded({ teams: [team(), beta()], rows: [row(), row({ team: betaId, thread: betaThread })] }))
        .expect(Locator.attr('data-team', teamId))
        .toExist()
        .expect(Locator.attr('data-feed-row', thread))
        .toExist()
        .expect(Locator.attr('data-feed-row', betaThread))
        .toBeAbsent()
    }),
  )

  it.effect('scene: picking another team drops the owner filter the team before it had', () =>
    Effect.gen(function* () {
      const grace = row({ team: betaId, thread: betaThread, title: 'Port the inbox', owner: 'Grace' })
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ teams: [team(), beta()], rows: [row(), grace] }))
        .click(button('Ada'))
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-feed-row', thread))
        .toExist()
        .click(Locator.attr('data-team-choice', betaId))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
        // The filter belonged to the team that was open: the new team's rows are all shown, not "nothing from Ada".
        .expect(Locator.attr('data-feed-row', betaThread))
        .toExist()
        .expect(Locator.attr('data-feed-filtered-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: joining a team shows its rows, and drops the owner filter the team before it had', () =>
    Effect.gen(function* () {
      const grace = row({ team: betaId, thread: betaThread, title: 'Port the inbox', owner: 'Grace' })
      const both = loaded({ teams: [team(), beta()], rows: [row(), grace] })
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, both)
        // Only Ada's rows: the facet the team about to be left was narrowed to.
        .click(button('Ada'))
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-feed-row', thread))
        .toExist()
        .type(HtmlLocator.label('Join with a link'), `notre://${ownerKey}/team/t2?at=${served()}#code=mt_beta1`)
        .click(button('Join'))
        .expectExact(JoinWithLink.make({ url: served(), code: 'mt_beta1' }))
        .resolve(JoinWithLink, TeamMessage.Joined({ team: betaId, name: 'beta' }))
        // The join opens the team it landed in, not narrowed to the owner of the one left behind.
        .expectHas(teamUrl.save({ picked: betaId, owner: '' }))
        .resolve(teamUrl.writing, undefined)
        .expectExact(LoadTeam)
        .resolve(LoadTeam, both)
        // The joined team is open and all of its rows show: Grace is visible, never "nothing from Ada".
        .expect(Locator.attr('data-team', betaId))
        .toExist()
        .expect(Locator.attr('data-feed-row', betaThread))
        .toExist()
        .expect(Locator.attr('data-feed-filtered-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('story: a join clears the Model owner filter, and the link no longer carries it', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ teams: [team(), beta()], rows: [row()] }))
      s.send(TeamMessage.ClickedFilter({ owner: 'Ada' }))
        .expectExact(teamUrl.save({ owner: 'Ada' }))
        .resolve(teamUrl.writing, undefined)
      assert.strictEqual(s.model.filter, 'Ada')
      s.send(TeamMessage.Joined({ team: betaId, name: 'beta' }))
        .expectHas(teamUrl.save({ picked: betaId, owner: '' }))
        .resolve(teamUrl.writing, undefined)
      assert.strictEqual(s.model.filter, '', "the joined team's rows are not narrowed to the previous team's owner")
      s.resolve(LoadTeam, loaded({ teams: [team(), beta()], rows: [row()] }))
    }),
  )

  it.effect('scene: a team link pasted in the panel asks team.join for the address and the code it carries', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ teams: [], rows: [] }))
        .expect(HtmlLocator.label('Join with a link'))
        .toExist()
        .type(HtmlLocator.label('Join with a link'), `notre://${ownerKey}/team/t1?at=https://owner.example:7777#code=mt_abc123`)
        .click(button('Join'))
        .expectExact(JoinWithLink.make({ url: 'https://owner.example:7777', code: 'mt_abc123' }))
        .resolve(JoinWithLink, TeamMessage.Joined({ team: teamId, name: 'acme' }))
        .resolve(teamUrl.writing, undefined)
        .expectExact(LoadTeam)
        .resolve(LoadTeam, loaded({ rows: [] }))
        .expect(Locator.attr('id', 'team-notice'))
        .toHaveText('Joined acme.')
        .expect(Locator.attr('data-team', teamId))
        .toExist()
    }),
  )

  it.effect('scene: a link with no code says what to paste instead of asking the owner to refuse it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ teams: [], rows: [] }))
        .type(HtmlLocator.label('Join with a link'), `notre://${ownerKey}/team/t1?at=https://owner.example:7777`)
        .click(button('Join'))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('That link carries no invite code: paste the whole line, which ends in `#code=<the code>`.')
    }),
  )

  it.effect('story: a person’s yes runs the removal once', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ rows: [] }))
      s.send(TeamMessage.ClickedRemove({ team: teamId, member: did('Ada'), name: 'Ada' }))
      s.resolve(AskRemoveMember, TeamMessage.Cancelled())
      assert.strictEqual(s.model.busy, false)
      s.send(TeamMessage.ClickedRemove({ team: teamId, member: did('Ada'), name: 'Ada' }))
      s.resolve(AskRemoveMember, TeamMessage.Confirmed({ team: teamId, member: did('Ada') }))
      assert.strictEqual(s.model.busy, true)
      s.resolve(RemoveMember, TeamMessage.Failed({ message: 'TeamFailure: no' }))
      assert.strictEqual(s.model.busy, false)
    }),
  )

  it.effect('scene: several teams show one at a time, named by the picker, and the pick is the URL', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      const grace = row({ team: otherTeamId, thread: otherThread, title: 'Port the inbox', owner: 'Grace' })
      const picker = Locator.inside(Locator.attr('data-team-picker'), Locator.attr('data-team-choice', otherTeamId))
      s.resolve(LoadTeam, loaded({ teams: [team(), globex()], rows: [row(), grace] }))
        .expect(Locator.attr('data-team-picker'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-team-picker'), Locator.attr('data-team-choice', teamId)))
        .toExist()
        .expect(picker)
        .toExist()
        // One team at a time: the first one, with its own rows and nobody else's.
        .expect(Locator.attr('data-team', teamId))
        .toExist()
        .expect(Locator.attr('data-team', otherTeamId))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-row', thread))
        .toExist()
        .expect(Locator.attr('data-feed-row', otherThread))
        .toBeAbsent()
        .click(picker)
        // The picked team is a link, so a reload and a share land on it, and this person's next visit opens on it too.
        .expectExact(teamUrl.save({ picked: otherTeamId, owner: '' }), PickTeam.make({ team: otherTeamId }))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
        .expect(Locator.attr('data-team', otherTeamId))
        .toExist()
        .expect(Locator.attr('data-team', teamId))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-row', otherThread))
        .toExist()
        .expect(Locator.attr('data-feed-row', thread))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a link naming the second team opens on it, with its rows and nobody else’s', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TeamNoDeps, {})
      s.resolve(teamUrl.reading, { picked: otherTeamId, owner: '' })
        .resolve(
          LoadTeam,
          loaded({
            teams: [team(), globex()],
            rows: [row(), row({ team: otherTeamId, thread: otherThread, title: 'Port the inbox', owner: 'Grace' })],
          }),
        )
        .expect(Locator.attr('data-team', otherTeamId))
        .toExist()
        .expect(Locator.attr('data-team', teamId))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-row', otherThread))
        .toExist()
        .expect(Locator.attr('data-feed-row', thread))
        .toBeAbsent()
    }),
  )

  it.effect('scene: two panels keep their own team, and switching one leaves the other where it was', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      const second = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      const both = loaded({ teams: [team(), globex()], rows: [row()] })
      first.resolve(LoadTeam, both)
      second.resolve(LoadTeam, both)
      first
        .click(Locator.attr('data-team-choice', otherTeamId))
        .expectHas(teamUrl.save({ picked: otherTeamId, owner: '' }))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
      first.expect(Locator.attr('data-team', otherTeamId)).toExist()
      second.expect(Locator.attr('data-team', teamId)).toExist().expect(Locator.attr('data-team', otherTeamId)).toBeAbsent()
      // The choice is this panel's own URL state, never the page's: the second panel keeps its model and the page
      // carries no name both panels would have to agree on.
      second.click(Locator.attr('data-team-choice', teamId)).resolve(teamUrl.writing, undefined).resolve(PickTeam, TeamMessage.Picked())
      second.expect(Locator.attr('data-team', teamId)).toExist()
      first.expect(Locator.attr('data-team', otherTeamId)).toExist()
    }),
  )

  it.effect('scene: a link to a team this installation left shows the first one, never an empty panel', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', `/?p.team.picked=${encodeURIComponent(otherTeamId)}`)
      const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      // The second team is gone from the roster list (left on another machine): the first one is shown, with its rows.
      s.resolve(LoadTeam, loaded({ teams: [team()], rows: [row()] }))
        .expect(Locator.attr('data-team', teamId))
        .toExist()
        .expect(Locator.attr('data-team', otherTeamId))
        .toBeAbsent()
        .expect(Locator.attr('data-feed-row', thread))
        .toExist()
    }),
  )

  it.effect('story: the picked team is the Model, and Back is that choice undone', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
      s.resolve(LoadTeam, loaded({ teams: [team(), globex()], rows: [] }))
      s.send(TeamMessage.ClickedTeam({ team: otherTeamId }))
        .expectHas(teamUrl.save({ picked: otherTeamId, owner: '' }))
        .resolve(PickTeam, TeamMessage.Picked())
        .resolve(teamUrl.writing, undefined)
      assert.strictEqual(s.model.selected, otherTeamId)
      // Back: the address bar names no team, so the panel follows it to the first one.
      s.send(TeamMessage.FilteredByUrl({ owner: '', picked: '' }))
      assert.strictEqual(s.model.selected, '')
    }),
  )
  describe('one person on several teams (M39, D105)', () => {
    it.effect('scene: a pick is remembered for this person with team.pick, and the panel opens on it next time', () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
        s.resolve(LoadTeam, loaded({ teams: [team(), globex()], rows: [row()] }))
          .click(Locator.attr('data-team-choice', otherTeamId))
          .expectHas(PickTeam.make({ team: otherTeamId }))
          .resolve(PickTeam, TeamMessage.Picked())
          .resolve(teamUrl.writing, undefined)
          .expect(Locator.attr('data-team', otherTeamId))
          .toExist()
        // Another visit, with no team in the address: `team.list` marks the remembered one, and the panel opens on it.
        const next = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
        next
          .resolve(LoadTeam, loaded({ teams: [team(), { ...globex(), picked: true }], rows: [row(), row({ team: otherTeamId, thread: otherThread })] }))
          .expect(Locator.attr('data-team', otherTeamId))
          .toExist()
          .expect(Locator.inside(Locator.attr('data-team-picker'), Locator.attr('aria-pressed', 'true')))
          .toHaveText('globex')
          .expect(Locator.attr('data-feed-row', otherThread))
          .toExist()
          .expect(Locator.attr('data-feed-row', thread))
          .toBeAbsent()
      }),
    )

    it.effect('scene: a link naming a team wins over the remembered pick', () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TeamNoDeps, {})
        s.resolve(teamUrl.reading, { picked: teamId, owner: '' })
          .resolve(LoadTeam, loaded({ teams: [team(), { ...globex(), picked: true }], rows: [row()] }))
          .expect(Locator.attr('data-team', teamId))
          .toExist()
          .expect(Locator.attr('data-team', otherTeamId))
          .toBeAbsent()
      }),
    )

    it.effect('scene: switching team closes the comments of the team left behind', () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
        s.resolve(LoadTeam, loaded({ teams: [team(), globex()], rows: [row()] }))
          .click(inRow(button('Comments')))
          .resolve(LoadComments, TeamMessage.CommentsLoaded({ thread, comments: [comment('c1', 'The race is in the ready line.')] }))
          .expect(Locator.attr('data-comments', thread))
          .toExist()
          .click(Locator.attr('data-team-choice', otherTeamId))
          .resolve(PickTeam, TeamMessage.Picked())
          .resolve(teamUrl.writing, undefined)
          .click(Locator.attr('data-team-choice', teamId))
          .resolve(PickTeam, TeamMessage.Picked())
          .resolve(teamUrl.writing, undefined)
          .expect(Locator.attr('data-comments', thread))
          .toBeAbsent()
      }),
    )

    it.effect('story: a pick that could not be remembered says why, and the panel stays on the picked team', () =>
      Effect.gen(function* () {
        const s = yield* Story.make(TeamNoDeps, {}).pipe(Effect.map(s => s.resolve(teamUrl.reading, teamUrl.defaults)))
        s.resolve(LoadTeam, loaded({ teams: [team(), globex()], rows: [] }))
        s.send(TeamMessage.ClickedTeam({ team: otherTeamId }))
          .resolve(teamUrl.writing, undefined)
          .resolve(PickTeam, TeamMessage.Failed({ message: 'TeamFailure: no' }))
        assert.strictEqual(s.model.selected, otherTeamId)
        assert.strictEqual(s.model.error, 'TeamFailure: no')
      }),
    )
  })
})
