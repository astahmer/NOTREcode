import { assert, describe, it } from '@effect/vitest'
import { type Admitted, type Admission, admission, type BindingFacts, type BindingPolicy, defaultBindingPolicy, type Refused } from '../src/policy.ts'
import { type ChatActor, type ChatLink, ChatIdentity, ChatLinks } from '../src/identity.ts'
import { ChatGuests } from '../src/guests.ts'
import {
  decidePending,
  decideRunApproval,
  type PendingDecision,
  pendingActions,
  type PendingMessage,
  type RunApprovalAsk,
  runApprovalButtons,
  type RunApprovalDecision,
} from '../src/approvals.ts'

/**
 * Who a chat message belongs to and who may answer it (CB2). Every rule here is a pure decision over state the plugin
 * reads again right before it dispatches: a link a person proved in a DM, the current `threads.share` rights, the
 * binding's policy. No kernel, no adapter, no clock — the tests pass `now`.
 */

const discord: ChatActor = { platform: 'discord', installation: 'bot-1', tenant: 'guild-7', user: '42' }
/** The same looking user id in another guild: a different person, never the person linked in `guild-7`. */
const otherGuild: ChatActor = { ...discord, tenant: 'guild-9' }
/** A second person in the same guild. */
const bench: ChatActor = { ...discord, user: '43' }

const binding = 'b_discord_7_general'
const thread = 'thread-1'
const participant = 'ana@laptop'

/** A link one person proved: the code was announced in NOTREcode, then sent to the bot in a DM. */
const link = (over: Partial<ChatLink> = {}): ChatLink => ({
  participant,
  actor: discord,
  code: 'abcd-efgh',
  createdAt: 0,
  expiresAt: 600_000,
  usedAt: 1_000,
  revokedAt: null,
  ...over,
})

const policy = (over: Partial<BindingPolicy> = {}): BindingPolicy => ({ ...defaultBindingPolicy, ...over })

const facts = (over: Partial<BindingFacts> = {}): BindingFacts => ({
  binding,
  thread,
  policy: defaultBindingPolicy,
  members: true,
  actor: discord,
  now: 2_000,
  links: [link()],
  orgRole: undefined,
  granted: ['read', 'queue'],
  bindingRevoked: false,
  ...over,
})

const admitted = (decision: Admission): Admitted => {
  if (decision._tag !== 'Admitted') throw new Error(`expected an admission, got a refusal: ${decision.reason}`)
  return decision
}

const refused = (decision: Admission): Refused => {
  if (decision._tag !== 'Refused') throw new Error(`expected a refusal, got an admission as ${decision.as}`)
  return decision
}

describe('a chat actor is not a notrecode principal', () => {
  it('names the author of an inbound message by platform and user id, never by nickname', () => {
    assert.strictEqual(ChatIdentity.ref(discord), 'chat:discord:42')
    assert.strictEqual(ChatIdentity.ref({ ...discord, user: 'ana' }), 'chat:discord:ana')
  })

  it('keys a link by the whole actor, so another installation or guild never matches it', () => {
    assert.notStrictEqual(ChatIdentity.key(discord), ChatIdentity.key(otherGuild))
    assert.notStrictEqual(ChatIdentity.key(discord), ChatIdentity.key({ ...discord, installation: 'bot-2' }))
    assert.notStrictEqual(ChatIdentity.key(discord), ChatIdentity.key({ ...discord, platform: 'slack' }))
    assert.strictEqual(ChatIdentity.key({ ...discord }), ChatIdentity.key(discord))
  })

  it('gives an unlinked person the one guest subject the bridge shares, bridge:<platform>:<user>, never a wildcard', () => {
    assert.strictEqual(ChatIdentity.guestSubject(discord), 'bridge:discord:42')
    assert.strictEqual(ChatIdentity.guestSubject(discord), ChatGuests.subject('discord', '42'), 'one scheme, the one the bridge admits')
    // A user id or platform a share cannot name is no subject at all: the caller refuses instead of inventing one.
    assert.strictEqual(ChatIdentity.guestSubject({ ...discord, user: '4 2' }), undefined)
    assert.strictEqual(ChatIdentity.guestSubject({ ...discord, user: '' }), undefined)
    assert.strictEqual(ChatIdentity.guestSubject({ ...discord, platform: 'Discord!' }), undefined)
  })
})

describe('a chat link is single use, expiring and proven by the exact actor', () => {
  it('redeems the code the DM came from, and links only that actor afterwards', () => {
    const live = link({ usedAt: null, createdAt: 0, expiresAt: 600_000 })
    assert.strictEqual(ChatLinks.state(live, 2_000), 'live')
    assert.strictEqual(ChatLinks.participant([live], discord), undefined, 'an unused code links nobody')

    const redeemed = ChatLinks.redeem({ links: [live], actor: discord, code: 'abcd-efgh', now: 2_000 })
    assert.strictEqual(redeemed._tag, 'LinkRedeemed')
    if (redeemed._tag !== 'LinkRedeemed') throw new Error('unreachable')
    assert.strictEqual(redeemed.participant, participant)
    assert.strictEqual(redeemed.link.usedAt, 2_000)

    assert.strictEqual(ChatLinks.participant([redeemed.link], discord), participant)
    assert.strictEqual(ChatLinks.participant([redeemed.link], otherGuild), undefined)
    assert.strictEqual(ChatLinks.participant([redeemed.link], bench), undefined)
  })

  it('refuses a code replayed from another guild, an expired code and a used one', () => {
    const used = link({ usedAt: 1_000 })
    const replay = ChatLinks.redeem({ links: [used], actor: discord, code: 'abcd-efgh', now: 2_000 })
    assert.strictEqual(replay._tag, 'LinkRefused')
    if (replay._tag !== 'LinkRefused') throw new Error('unreachable')
    assert.strictEqual(replay.reason, 'used')

    const stranger = ChatLinks.redeem({ links: [link({ usedAt: null })], actor: otherGuild, code: 'abcd-efgh', now: 2_000 })
    assert.strictEqual(stranger._tag, 'LinkRefused')
    if (stranger._tag !== 'LinkRefused') throw new Error('unreachable')
    assert.strictEqual(stranger.reason, 'other-actor')
    assert.ok(stranger.hint.length > 0, 'a refusal names the next step')

    const late = ChatLinks.redeem({ links: [link({ usedAt: null, expiresAt: 1_999 })], actor: discord, code: 'abcd-efgh', now: 2_000 })
    assert.strictEqual(late._tag, 'LinkRefused')
    if (late._tag !== 'LinkRefused') throw new Error('unreachable')
    assert.strictEqual(late.reason, 'expired')

    const unknown = ChatLinks.redeem({ links: [link()], actor: discord, code: 'zzzz-zzzz', now: 2_000 })
    assert.strictEqual(unknown._tag, 'LinkRefused')
    if (unknown._tag !== 'LinkRefused') throw new Error('unreachable')
    assert.strictEqual(unknown.reason, 'unknown-code')
  })

  it('stops linking as soon as the link is revoked, and never admits a revoked binding', () => {
    const revoked = link({ revokedAt: 1_500 })
    assert.strictEqual(ChatLinks.state(revoked, 2_000), 'revoked')
    assert.strictEqual(ChatLinks.participant([revoked], discord), undefined)
    assert.strictEqual(refused(admission(facts({ links: [revoked] }))).reason, 'not-linked')
  })
})

describe('admission decides who speaks and how', () => {
  it('refuses an unlinked user on a linked-only binding, with a reply and no message sent', () => {
    const decision = refused(admission(facts({ policy: policy({ who: 'linked' }), links: [] })))
    assert.strictEqual(decision.reason, 'not-linked')
    assert.ok(decision.reply.length > 0, 'the channel gets a reply that says why')
    assert.ok(decision.hint.length > 0, 'the refusal names the next step')
    assert.strictEqual(decision.subject, 'chat:discord:42', 'the refusal still names the author it refused')
  })

  it('admits a linked participant with exactly their own share, and never the binding default', () => {
    const own = admitted(admission(facts({ granted: ['read', 'queue'] })))
    assert.strictEqual(own.as, 'linked')
    assert.strictEqual(own.sender, participant, 'a linked person speaks as themselves, not as a guest subject')
    assert.deepStrictEqual(own.rights, ['read', 'queue'])
    assert.strictEqual(own.mode, 'direct')
    assert.strictEqual(own.thread, thread)

    assert.strictEqual(refused(admission(facts({ granted: undefined }))).reason, 'no-share')
    assert.strictEqual(refused(admission(facts({ granted: ['read'] }))).reason, 'read-only', 'sending needs queue')
  })

  it('queues an unlinked person in the inbox on anyone plus approve, and dispatches on direct', () => {
    const queued = admitted(admission(facts({ policy: policy({ who: 'anyone', guestWrites: 'approve' }), links: [] })))
    assert.strictEqual(queued.as, 'guest')
    assert.strictEqual(queued.subject, 'bridge:discord:42')
    assert.strictEqual(queued.sender, queued.subject, 'a guest speaks as the pseudonymous subject, never as the owner')
    assert.strictEqual(queued.mode, 'approve')
    assert.deepStrictEqual(queued.rights, ['read', 'queue'])

    const direct = admitted(admission(facts({ policy: policy({ who: 'anyone', guestWrites: 'direct' }), links: [] })))
    assert.strictEqual(direct.mode, 'direct')
  })

  it('refuses a guest the binding cannot name, a share above read and queue, and a read-only share', () => {
    const unnamed = refused(admission(facts({ policy: policy({ who: 'anyone' }), links: [], actor: { ...discord, user: '4 2' } })))
    assert.strictEqual(unnamed.reason, 'unsafe-guest-id')

    const steering = refused(admission(facts({ policy: policy({ who: 'anyone' }), links: [], granted: ['read', 'queue', 'steer'] })))
    assert.strictEqual(steering.reason, 'unsafe-share')

    const approving = refused(admission(facts({ policy: policy({ who: 'anyone' }), links: [], granted: ['read', 'approve'] })))
    assert.strictEqual(approving.reason, 'unsafe-share')

    const watching = refused(admission(facts({ policy: policy({ who: 'anyone' }), links: [], granted: ['read'] })))
    assert.strictEqual(watching.reason, 'read-only')
  })

  it('admits a team binding only a member of its organization, and admits the guest of nobody else', () => {
    const team = policy({ who: 'team', org: 'acme' })
    assert.strictEqual(admitted(admission(facts({ policy: team, orgRole: 'member' }))).as, 'team')

    const outsider = refused(admission(facts({ policy: team, orgRole: undefined })))
    assert.strictEqual(outsider.reason, 'not-a-team-member')
    assert.ok(outsider.reply.includes('acme'), 'the reply names the organization')

    const anonymous = refused(admission(facts({ policy: team, links: [] })))
    assert.strictEqual(anonymous.reason, 'not-linked', 'a team binding is never open to guests')
  })

  it('fails closed with no members plugin and on a binding revoked while the message waited', () => {
    const off = refused(admission(facts({ members: false })))
    assert.strictEqual(off.reason, 'members-unavailable')
    assert.ok(off.hint.length > 0)
    for (const who of ['linked', 'team', 'anyone'] as const) {
      assert.strictEqual(refused(admission(facts({ members: false, policy: policy({ who }) }))).reason, 'members-unavailable')
    }

    assert.strictEqual(refused(admission(facts({ bindingRevoked: true }))).reason, 'binding-revoked')
  })
})

describe('a pending guest message waits for the owner', () => {
  const pending = (over: Partial<PendingMessage> = {}): PendingMessage => ({
    id: 'pm_1',
    binding,
    thread,
    chat: discord,
    subject: 'bridge:discord:42',
    text: 'run the tests please',
    createdAt: 1_000,
    expiresAt: 61_000,
    answeredAt: null,
    answer: null,
    ...over,
  })

  const owner = { participant: 'owner@laptop', manages: true }

  it('offers exactly Allow and Deny, and the owner decides once', () => {
    assert.deepStrictEqual(
      pendingActions.map(action => action.id),
      ['allow', 'deny'],
    )
    assert.deepStrictEqual(
      pendingActions.map(action => action.operation),
      ['chat.pending.allow', 'chat.pending.deny'],
    )
    for (const action of pendingActions) assert.deepStrictEqual(action.fields, [])

    const allowed = decidePending({ pending: pending(), now: 2_000, decider: owner })
    assert.strictEqual(allowed._tag, 'Allowed')

    const denied = decidePending({ pending: pending(), now: 2_000, decider: owner, answer: 'deny' })
    assert.strictEqual(denied._tag, 'Denied')
  })

  it('refuses a decider who does not manage the binding, a stale message and a second answer', () => {
    const past = 90_000
    const stranger: PendingDecision = decidePending({ pending: pending(), now: 2_000, decider: { participant: 'ben@laptop', manages: false } })
    assert.strictEqual(stranger._tag, 'PendingRefused')
    if (stranger._tag !== 'PendingRefused') throw new Error('unreachable')
    assert.strictEqual(stranger.reason, 'not-owner')
    assert.ok(stranger.hint.length > 0)

    const late = decidePending({ pending: pending(), now: past, decider: owner })
    assert.strictEqual(late._tag, 'PendingRefused')
    if (late._tag !== 'PendingRefused') throw new Error('unreachable')
    assert.strictEqual(late.reason, 'expired')

    const twice = decidePending({ pending: pending({ answeredAt: 1_500, answer: 'allow' }), now: 2_000, decider: owner })
    assert.strictEqual(twice._tag, 'PendingRefused')
    if (twice._tag !== 'PendingRefused') throw new Error('unreachable')
    assert.strictEqual(twice.reason, 'already-answered')
  })
})

describe('a run approval belongs to the person who asked', () => {
  const ask = (over: Partial<RunApprovalAsk> = {}): RunApprovalAsk => ({
    id: 'ask_1',
    binding,
    thread,
    run: 'run-9',
    chat: discord,
    createdAt: 1_000,
    expiresAt: 901_000,
    answeredAt: null,
    answer: null,
    ...over,
  })

  const allowed: RunApprovalDecision = decideRunApproval({ ask: ask(), actor: discord, now: 2_000, links: [link()], granted: ['read', 'queue', 'approve'] })

  it('posts exactly Approve and Deny, and lets the requester answer', () => {
    assert.deepStrictEqual(
      runApprovalButtons.map(button => button.id),
      ['approve', 'deny'],
    )
    assert.strictEqual(allowed._tag, 'Allowed')
    assert.strictEqual(decideRunApproval({ ask: ask(), actor: discord, now: 2_000, links: [link()], granted: ['approve'], answer: 'deny' })._tag, 'Denied')
  })

  it('refuses a different user, an unlinked clicker, a clicker without approve, and a stale ask', () => {
    const other = decideRunApproval({
      ask: ask(),
      actor: bench,
      now: 2_000,
      links: [link({ actor: bench, participant: 'ben@laptop' })],
      granted: ['read', 'queue', 'approve'],
    })
    assert.strictEqual(other._tag, 'RunApprovalRefused')
    if (other._tag !== 'RunApprovalRefused') throw new Error('unreachable')
    assert.strictEqual(other.reason, 'other-user')
    assert.ok(other.hint.length > 0)

    const guest = decideRunApproval({ ask: ask(), actor: discord, now: 2_000, links: [], granted: ['read', 'queue'] })
    assert.strictEqual(guest._tag, 'RunApprovalRefused')
    if (guest._tag !== 'RunApprovalRefused') throw new Error('unreachable')
    assert.strictEqual(guest.reason, 'not-linked', 'a guest never approves')

    const narrow = decideRunApproval({ ask: ask(), actor: discord, now: 2_000, links: [link()], granted: ['read', 'queue', 'steer'] })
    assert.strictEqual(narrow._tag, 'RunApprovalRefused')
    if (narrow._tag !== 'RunApprovalRefused') throw new Error('unreachable')
    assert.strictEqual(narrow.reason, 'no-approve')

    const otherGuildClick = decideRunApproval({ ask: ask(), actor: otherGuild, now: 2_000, links: [link({ actor: otherGuild })], granted: ['approve'] })
    assert.strictEqual(otherGuildClick._tag, 'RunApprovalRefused')

    const late = decideRunApproval({ ask: ask({ expiresAt: 1_500 }), actor: discord, now: 2_000, links: [link()], granted: ['approve'] })
    assert.strictEqual(late._tag, 'RunApprovalRefused')
    if (late._tag !== 'RunApprovalRefused') throw new Error('unreachable')
    assert.strictEqual(late.reason, 'expired')
  })
})
