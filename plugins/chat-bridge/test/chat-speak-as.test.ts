import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect } from 'effect'
import { budgetsOverride } from '../../budgets/src/contracts.ts'
import { session } from '../../budgets/test/harness.ts'
import { type ChatActor, type ChatLink } from '../src/identity.ts'
import { type Admitted, type Admission, admission, type BindingFacts, type BindingPolicy, defaultBindingPolicy, type Refused } from '../src/policy.ts'

/**
 * Who a chat speaker is when a turn starts as them. An admission names a speaker as an exact subject; a dispatcher wired
 * later must be handed a typed participant, so the guards that belong to a person (`kind === 'human'`) refuse a chat
 * poster instead of trusting the id it presents. The two budget tests run the real plugin: an anonymous guest able to
 * record itself as a person would move `budgets.override`, which lifts spend ceilings.
 */

const discord: ChatActor = { platform: 'discord', installation: 'bot-1', tenant: 'guild-7', user: '42' }

const binding = 'b_discord_7_general'
const thread = 'thread-1'
/** The notrecode participant who proved a link in a direct message. */
const member = 'ana@laptop'
/** The one name an unlinked actor is ever admitted under on this binding. */
const guestSubject = 'bridge:discord:42'

const link = (over: Partial<ChatLink> = {}): ChatLink => ({
  participant: member,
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

/** The caller a dispatch would be recorded under: the admitted participant, and nothing else. */
const chatTurn = (participant: Participant) => ({ participant, scope: {}, correlationId: 'chat' })

/** The guest of a binding open to anyone, dispatched at once. */
const guestAtDirect = () => admitted(admission(facts({ policy: policy({ who: 'anyone', guestWrites: 'direct' }), links: [] })))

describe('a chat speaker is a bot, never a person', () => {
  it('names an anonymous guest as a bot subject, with nobody behind it', () => {
    const guest = guestAtDirect()
    const participant = guest.participant
    assert.strictEqual(participant.id, guestSubject, 'the guest speaks as the same exact subject the share grants')
    assert.strictEqual(participant.id, guest.subject)
    assert.notStrictEqual(participant.kind, 'human', 'an anonymous chat poster is not a person notrecode can name')
    assert.strictEqual(participant.kind, 'bot')
    assert.strictEqual(participant.onBehalfOf, undefined, 'a guest acts for nobody: no person to attribute the turn to')
  })

  it('names a linked speaker as a bot acting for the linked person, so attribution survives', () => {
    const linked = admitted(admission(facts()))
    const participant = linked.participant
    assert.strictEqual(participant.id, 'chat:discord:42', 'the caller is the chat account, not the person it acts for')
    assert.strictEqual(participant.kind, 'bot', 'the chat channel speaks, so a bot is what speaks')
    assert.deepStrictEqual(
      participant.onBehalfOf,
      { id: member, kind: 'human' },
      'the linked person is one hop back, so rights and attribution travel with them',
    )
    assert.strictEqual(linked.subject, member, 'what the message is recorded under stays the person')
  })

  it('has no participant to dispatch on a refusal: a turned-away author starts no turn', () => {
    const off = refused(admission(facts({ members: false })))
    assert.strictEqual(off.reason, 'members-unavailable')
    assert.notProperty(off, 'participant')
  })
})

describe('a guard that belongs to a person refuses a chat speaker', () => {
  it.live(
    'an anonymous guest is refused budgets.override as not a person, so it cannot lift a spend ceiling',
    () =>
      session(
        { turns: [], budgets: {} },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const error = yield* kernel.invoke(budgetsOverride, { id: 'chat.x' }).pipe(withInvocation(chatTurn(guestAtDirect().participant)), Effect.flip)
          assert.strictEqual(error._tag, 'BudgetsRefused')
          assert.strictEqual(error.message, `only a person can override a budget; ${guestSubject} is a bot`)
          assert.include(error.hint, 'notre budgets', 'the refusal tells the person what to run instead')
        }),
      ),
    20_000,
  )

  it.live(
    "a linked speaker is refused too: the bot speaks, and only a person's own hand moves the budget",
    () =>
      session(
        { turns: [], budgets: {} },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const speaker = admitted(admission(facts())).participant
          const error = yield* kernel.invoke(budgetsOverride, { id: 'chat.x' }).pipe(withInvocation(chatTurn(speaker)), Effect.flip)
          assert.strictEqual(error._tag, 'BudgetsRefused')
          assert.include(error.message, 'only a person can override a budget')
          assert.include(error.message, 'chat:discord:42 is a bot')
        }),
      ),
    20_000,
  )
})
