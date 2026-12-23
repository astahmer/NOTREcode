import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import membersScreen from '@notrecode/members/tui/members'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Members screen (VISION 8, the TUI half): who belongs to this installation's organizations, what role each holds and
 * which invitations are still pending. `/members` lists the organizations the caller belongs to, Enter reads one
 * organization's roster and `i` its invitations. Changing a role or removing a member stays a typed command until the
 * teams plan lands, so the screen names the commands instead of offering keys for them. Nothing is mocked: the real
 * members plugin creates the organization, adds the member and mints the invitation the screen reads.
 */

/** Ids and invite codes are minted per run: the snapshots keep the frame's shape, with ids folded to `<id>`. */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'members' && settled(seen)
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows.length : 0)
const shows = (seen: Seen, text: string) => seen.model.overlay._tag === 'OpResult' && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** The inbox off keeps the sidebar to the threads this test makes; the members plugin is on by default in every profile. */
// Membership is multiplayer, so the shipped default leaves it off; this screen is its test, so its home turns it on.
const config = { plugins: { builtin: { inbox: { enabled: false }, members: { enabled: true }, invites: { enabled: true } } } }

/** Opens `/members` and waits for its rows: the slash row needs the exposed operations, which arrive after the first frame. */
const open = (
  term: { readonly type: (text: string) => Effect.Effect<void>; readonly press: (...ids: ReadonlyArray<string>) => Effect.Effect<void> },
  frames: { readonly latest: Effect.Effect<Seen | null> },
  ready: (seen: Seen) => boolean,
) =>
  Effect.gen(function* () {
    yield* term.type('/members')
    yield* frameMatching(frames, seen => seen.text.includes('/members') && seen.model.focus === 'composer' && settled(seen), 'the slash row')
    yield* term.press('return')
    return yield* frameMatching(frames, seen => inScreen(seen) && ready(seen), 'the members screen')
  })

describe('the members screen', () => {
  live(
    'lists the organization with the role the caller holds, its roster and its pending invitations',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
        })
        yield* Effect.addFinalizer(() => connection.close)

        // An organization with one member beside the caller and one invitation nobody accepted yet.
        yield* connection.invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' })
        yield* connection.invokeEncoded('members.add', { org: 'acme', participant: 'ada', role: 'member', name: 'Ada', source: 'token' })
        yield* connection.invokeEncoded('members.invite', { org: 'acme', role: 'viewer' })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/members` reads orgs.list and members.me: one row per organization, naming the role the caller holds there.
        const opened = yield* open(term, frames, seen => rowsOf(seen) === 1)
        assert.include(opened.text, 'Members · organizations · 1', 'the organization is listed')
        assert.include(opened.text, 'Acme', 'the row names the organization')
        assert.include(opened.text, 'acme', 'the row names its id, which the commands take')
        assert.include(opened.text, 'you are owner', 'the row says which role the caller holds')
        assert.include(opened.text, 'default', 'the first organization is the default one')
        assert.include(opened.text, '[⏎] Who is in  [i] Invitations  [esc] close')
        yield* snapshot('members', opened)

        // Enter reads the roster from orgs.get: every member with the role and where the member came from.
        yield* term.press('return')
        const roster = yield* frameMatching(frames, seen => shows(seen, 'acme · 2 member'), 'the roster')
        assert.include(roster.text, 'local · owner', 'the caller is the owner')
        assert.include(roster.text, 'ada · member', 'the added member is listed with their role')
        assert.include(roster.text, 'token (Ada)', 'the roster says where the member came from')
        assert.include(roster.text, 'roles: owner, admin, member, commenter, viewer', 'the roles the organization defines')
        assert.include(roster.text, 'notre members update <org> <participant> --role <role>', 'a role change is a command')
        assert.include(roster.text, 'notre members remove <org> <participant> --yes', 'so is a removal')
        assert.include(roster.text, 'orgs.get', 'the result names the operation it ran')
        yield* snapshot('members-roster', roster)

        // `i` reads members.invitations: the invitation still waiting, without its one-time code.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && rowsOf(seen) === 1, 'the organization row again')
        yield* term.type('i')
        const pending = yield* frameMatching(frames, seen => shows(seen, '1 pending invitation'), 'the invitations')
        assert.include(pending.text, 'viewer', 'the invitation names the role it grants')
        assert.include(pending.text, 'notre members invite <org> --role member', 'another invitation is a command')
        yield* snapshot('members-invitations', pending)

        // The same rows and the same roster at a wider terminal: both sizes are the recorded evidence.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => inScreen(seen) && rowsOf(seen) === 1, 'the screen after the result')
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('members-wide', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and runs the TUI's real loop: about 4 s here, more when the machine is loaded.
    60_000,
  )

  live(
    'says membership is off, and names the command that turns it on, while no organization exists',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null, capabilities: ['models', 'agent-loop'], scripted: [{ text: ['Ready.'] }] })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        const empty = yield* open(term, frames, seen => rowsOf(seen) === 1)
        assert.include(empty.text, 'no organization', 'the empty state says there is none')
        assert.include(empty.text, 'membership is off', 'and that membership is off until there is one')
        assert.include(empty.text, 'notre orgs create <id>', 'with the one command that turns it on')
        yield* snapshot('members-empty', empty)

        // Enter and `i` on that row say the same thing rather than calling an operation that needs an organization.
        yield* term.press('return')
        const refused = yield* frameMatching(frames, seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.error !== '', 'the refusal')
        assert.include(refused.text, 'no organization yet', 'the refusal names the next step')
        yield* snapshot('members-empty-refused', refused)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})

describe('the members screen module', () => {
  /** What `orgs.list` answers with no organization: membership is off and everyone may do everything. */
  const nothing = { enforced: false, orgs: [] }

  /** What `members.me` answers for the installation owner who belongs to no organization. */
  const anonymous = { participant: 'local', subject: 'local', installationOwner: true, enforced: false, memberships: [] }

  it('turns the empty answer into one row naming the command that turns membership on', () => {
    const rows = membersScreen.rows(nothing, anonymous)
    const [row] = rows
    if (row === undefined) throw new Error('the empty answer is one row')
    assert.include(row.label, '○ no organization · membership is off')
    assert.include(row.detail, 'notre orgs create <id>')
    assert.deepStrictEqual(
      membersScreen.actions.map(action => action.key),
      ['return', 'i'],
      'changing a role and removing a member stay commands, not keys',
    )
    assert.include(membersScreen.actions[0]?.label ?? '', 'Who is in')
  })

  it('reads orgs.list first and members.me beside it, so a row can say which role the caller holds', () => {
    assert.strictEqual(membersScreen.load.operation, 'orgs.list')
    assert.strictEqual(membersScreen.also?.operation, 'members.me')
    assert.strictEqual(membersScreen.id, 'members')
    assert.strictEqual(membersScreen.slash, 'members')
  })
})
