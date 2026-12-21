import type { Participant } from '@notrecode/kernel/invocation'
import { Schema } from 'effect'
import { type ChatActor, type ChatLink, ChatIdentity, ChatLinks } from './identity.ts'

/**
 * Whether one inbound chat message may become a turn, as whom, and with which rights — a pure decision over state the
 * caller has just read: the binding's policy, the link table, the target thread's current shares and the members
 * organizations. Nothing is widened here. A linked person speaks as themselves with exactly their own share; an unlinked
 * person speaks as an exact `bridge:` subject with the guest share; when a rule cannot be checked the answer is a refusal
 * that says why and what to do next, never a silent admit.
 */

const BindingWho = Schema.Literals(['linked', 'team', 'anyone'])
type BindingWho = typeof BindingWho.Type

/**
 * What an admitted guest message does next: `approve` waits in the binding owner's inbox, `direct` dispatches at once
 * (only for an isolated target with budgets, chosen explicitly).
 */
const GuestWrites = Schema.Literals(['approve', 'direct'])
type GuestWrites = typeof GuestWrites.Type

/** The rights a chat guest may ever hold. Steering and approving are not a guest's to give. */
const chatGuestRights = ['read', 'queue'] as const

/**
 * How much of a conversation one binding lets in. `linked` admits only people who proved a chat link, `team` only
 * members of `org`, `anyone` also identifiable humans able to post in the subscribed thread — and each of them only
 * within their own share. `guestShare` is the share the binding asks for a new guest, never a grant by itself.
 */
export const BindingPolicy = Schema.Struct({
  who: BindingWho,
  /** The organization `who: 'team'` admits. Ignored otherwise. */
  org: Schema.NullOr(Schema.String),
  guestWrites: GuestWrites,
  guestShare: Schema.Array(Schema.Literals(['read', 'queue'])),
})
export type BindingPolicy = typeof BindingPolicy.Type

export const defaultBindingPolicy: BindingPolicy = { who: 'linked', org: null, guestWrites: 'approve', guestShare: ['read', 'queue'] }

/**
 * Everything the decision reads. `granted` is the rights the current generation gives the resolved subject on `thread`,
 * read from `threads.share`, or `undefined` when no share names that subject — which is a refusal, not a default.
 */
export interface BindingFacts {
  readonly binding: string
  readonly thread: string
  readonly policy: BindingPolicy
  /** Whether the members plugin is loaded. Off, chat binds nothing and admits nobody: no membership, no policy. */
  readonly members: boolean
  readonly actor: ChatActor
  readonly now: number
  readonly links: ReadonlyArray<ChatLink>
  /** The linked participant's role in `policy.org`, or `undefined` when it is not a member. */
  readonly orgRole: string | undefined
  readonly granted: ReadonlyArray<string> | undefined
  /** Whether the binding's target thread was unshared, removed or downgraded while the message was in flight. */
  readonly bindingRevoked: boolean
}

type AdmissionRefusalReason =
  | 'members-unavailable'
  | 'binding-revoked'
  | 'not-linked'
  | 'not-a-team-member'
  | 'unsafe-guest-id'
  | 'no-share'
  | 'unsafe-share'
  | 'read-only'

export interface Admitted {
  readonly _tag: 'Admitted'
  /** The principal the message is recorded under: the linked participant, or the exact guest subject. */
  readonly subject: string
  readonly as: 'linked' | 'team' | 'guest'
  /** Who the turn is started as. For a guest this is the pseudonymous subject, never the owner. */
  readonly sender: string
  /**
   * The participant a dispatcher starts the turn as: the chat channel, so a bot, on behalf of the linked person when
   * there is one and for nobody when the speaker is a guest. A chat message is never a person's own hand, so the guards
   * that only a person passes (`kind === 'human'`) refuse it, while rights and attribution still travel to the person
   * one hop back (`onBehalfOf`).
   */
  readonly participant: Participant
  readonly rights: ReadonlyArray<string>
  /** `approve`: the message waits in the owner's inbox; `direct`: it dispatches now. */
  readonly mode: 'direct' | 'approve'
  readonly thread: string
}

export interface Refused {
  readonly _tag: 'Refused'
  readonly reason: AdmissionRefusalReason
  /** The author the refusal is about, so the channel can name whom it turned away. */
  readonly subject: string
  /** What the channel is told to post back. */
  readonly reply: string
  /** What the person can do next. Never a dead end, never a JSON edit. */
  readonly hint: string
}

export type Admission = Admitted | Refused

const refusal = (reason: AdmissionRefusalReason, subject: string, org: string | null): Refused => {
  switch (reason) {
    case 'members-unavailable':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'This bot cannot take messages: membership is off on its installation.',
        hint: 'Enable the members plugin on the installation that runs this bot, then bind the channel again.',
      }
    case 'binding-revoked':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'This conversation is no longer connected to notrecode.',
        hint: 'Ask the owner to run chat.bind again for this channel.',
      }
    case 'not-linked':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'I only answer people who have connected a notrecode account on this server.',
        hint: 'Ask the owner for a chat link, then send its code to me in a direct message.',
      }
    case 'not-a-team-member':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: `This channel is open to members of ${org ?? 'its team'} only.`,
        hint: `Ask an admin of ${org ?? 'that team'} for an invitation, accept it in NOTREcode, then send your message again.`,
      }
    case 'unsafe-guest-id':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'I cannot admit you: this platform returned an account id a thread share cannot name.',
        hint: 'Tell the bot owner: the share needs a plain user id (letters, digits, dot, dash, underscore) to name this guest.',
      }
    case 'no-share':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'You are not on the NOTREcode thread this channel writes to.',
        hint: 'Ask the owner to share that thread with you, then send your message again.',
      }
    case 'unsafe-share':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'This channel is shared with more rights than a chat guest may hold, so I stopped.',
        hint: 'Narrow the share to read and queue: a chat guest never steers a run or approves one.',
      }
    case 'read-only':
      return {
        _tag: 'Refused',
        reason,
        subject,
        reply: 'You can watch this thread but not send in it.',
        hint: 'Ask the owner to share it with queue as well.',
      }
  }
}

/** The rights a guest may hold, as strings, so a share naming anything else is refused rather than narrowed. */
const guestRightSet: ReadonlySet<string> = new Set(chatGuestRights)

/**
 * The participant one admission hands a dispatcher: the chat channel speaks, so a bot, acting for the linked person
 * when there is one. The person sits one hop back (`onBehalfOf`), so a guard that asks for a person's own hand sees a
 * bot and refuses, while the members' rights and the attribution still resolve to the person.
 */
const chatSpeaker = (id: string, onBehalfOf?: string): Participant =>
  onBehalfOf === undefined ? { id, kind: 'bot' } : { id, kind: 'bot', onBehalfOf: { id: onBehalfOf, kind: 'human' } }

/** The guest branch: exact subject, the guest share only, never a right a guest may not hold. */
const guestAdmission = (facts: {
  readonly thread: string
  readonly binding: string
  readonly actor: ChatActor
  readonly policy: BindingPolicy
  readonly granted: ReadonlyArray<string> | undefined
}): Admitted | Refused => {
  const subject = ChatIdentity.guestSubject(facts.actor)
  if (subject === undefined) return refusal('unsafe-guest-id', ChatIdentity.ref(facts.actor), null)
  const granted = facts.granted
  if (granted === undefined) return refusal('no-share', subject, null)
  if (granted.some(right => !guestRightSet.has(right))) return refusal('unsafe-share', subject, null)
  if (!granted.includes('queue')) return refusal('read-only', subject, null)
  return {
    _tag: 'Admitted',
    subject,
    as: 'guest',
    sender: subject,
    participant: chatSpeaker(subject),
    rights: granted,
    mode: facts.policy.guestWrites === 'approve' ? 'approve' : 'direct',
    thread: facts.thread,
  }
}

/**
 * Decide one inbound message. `members` off fails closed before any policy; a linked person is admitted only with the
 * share that names them, a team binding additionally needs their role, and `anyone` admits an unlinked person as the
 * binding's exact guest subject, waiting for the owner unless the binding chose `direct`.
 */
export const admission = (facts: BindingFacts): Admission => {
  const linked = ChatLinks.participant(facts.links, facts.actor)
  const subject = linked ?? ChatIdentity.guestSubject(facts.actor) ?? ChatIdentity.ref(facts.actor)
  if (!facts.members) return refusal('members-unavailable', subject, facts.policy.org)
  if (facts.bindingRevoked) return refusal('binding-revoked', subject, facts.policy.org)

  if (linked !== undefined) {
    const as = facts.policy.who === 'team' ? 'team' : 'linked'
    if (facts.policy.who === 'team' && facts.orgRole === undefined) return refusal('not-a-team-member', subject, facts.policy.org)
    const granted = facts.granted
    if (granted === undefined) return refusal('no-share', subject, facts.policy.org)
    if (!granted.includes('queue')) return refusal('read-only', subject, facts.policy.org)
    return {
      _tag: 'Admitted',
      subject,
      as,
      sender: linked,
      participant: chatSpeaker(ChatIdentity.ref(facts.actor), linked),
      rights: granted,
      mode: 'direct',
      thread: facts.thread,
    }
  }

  // A team binding is never open to guests: it admits members of one organization only.
  if (facts.policy.who !== 'anyone') return refusal('not-linked', ChatIdentity.ref(facts.actor), facts.policy.org)
  return guestAdmission({ thread: facts.thread, binding: facts.binding, actor: facts.actor, policy: facts.policy, granted: facts.granted })
}
