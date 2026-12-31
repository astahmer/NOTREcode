import { Schema } from 'effect'
import { ChatActor, type ChatLink, ChatIdentity, ChatLinks } from './identity.ts'

/**
 * The two things a chat user must wait for a person to allow, and who is allowed to allow them.
 *
 * 1. A guest's message on a binding whose policy says `guestWrites: 'approve'`: it becomes an inbox row the binding's
 *    owner answers Allow/Deny, and nothing is dispatched before that.
 * 2. A run approval the owner's installation posted as buttons in the chat: only the chat user who started the run, and
 *    only through the participant their own link proved with `approve`, may press it. A button is a reference, never a
 *    grant, so the caller re-reads the right it needs right before it dispatches.
 */

const BoundedId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/**
 * One guest message waiting for the owner. It keeps the actor and the pseudonymous subject it will speak as, so the
 * dispatch after Allow sends exactly what was admitted and nothing the guest typed meanwhile.
 */
export const PendingMessage = Schema.Struct({
  id: BoundedId,
  binding: BoundedId,
  thread: BoundedId,
  chat: ChatActor,
  subject: BoundedId,
  text: Schema.String.check(Schema.isMaxLength(8_000)),
  createdAt: Millis,
  expiresAt: Millis,
  answeredAt: Schema.NullOr(Millis),
  answer: Schema.NullOr(Schema.Literals(['allow', 'deny'])),
})
export type PendingMessage = typeof PendingMessage.Type

/**
 * The two actions the pending event offers in the owner's inbox. `fields` is empty on purpose: allowing a guest message
 * is one press, not a form, and the operation resolves the message by id under the caller's own rights.
 */
export const pendingActions = [
  { id: 'allow', label: 'Allow', operation: 'chat.pending.allow', style: 'primary', fields: [] },
  { id: 'deny', label: 'Deny', operation: 'chat.pending.deny', style: 'danger', fields: [] },
] as const

/** Who answers a pending message: a participant, and whether it manages this binding (owner, `admin`, `manage`). */
export interface PendingDecider {
  readonly participant: string
  readonly manages: boolean
}

type PendingRefusalReason = 'expired' | 'already-answered' | 'not-owner'

interface PendingRefused {
  readonly _tag: 'PendingRefused'
  readonly reason: PendingRefusalReason
  /** What the inbox tells whoever pressed. */
  readonly hint: string
}

interface PendingAnswered {
  readonly _tag: 'Allowed' | 'Denied'
  readonly pending: PendingMessage
  readonly answeredBy: string
  readonly answeredAt: number
}

export type PendingDecision = PendingAnswered | PendingRefused

const pendingRefused = (reason: PendingRefusalReason): PendingRefused => {
  switch (reason) {
    case 'expired':
      return { _tag: 'PendingRefused', reason, hint: 'That message expired before it was answered; the guest has to send it again.' }
    case 'already-answered':
      return { _tag: 'PendingRefused', reason, hint: 'That message was already answered; open the newest row in your inbox to see the outcome.' }
    case 'not-owner':
      return { _tag: 'PendingRefused', reason, hint: 'Only the owner of this binding (or a holder of manage on it) may admit a guest message.' }
  }
}

/**
 * Answer one pending guest message. The answer is taken from the message and the decider, never from the row's payload,
 * and the same handler refuses a second press, a stale row and anyone without `manage` on the binding.
 */
export const decidePending = (options: {
  readonly pending: PendingMessage
  readonly now: number
  readonly decider: PendingDecider
  readonly answer?: 'allow' | 'deny'
}): PendingDecision => {
  if (options.pending.answeredAt !== null) return pendingRefused('already-answered')
  if (options.now >= options.pending.expiresAt) return pendingRefused('expired')
  if (!options.decider.manages) return pendingRefused('not-owner')
  const answer = options.answer ?? 'allow'
  return { _tag: answer === 'allow' ? 'Allowed' : 'Denied', pending: options.pending, answeredBy: options.decider.participant, answeredAt: options.now }
}

/**
 * One run approval posted in the chat as buttons. `chat` is the actor that started the run: the only one whose press
 * counts, so a bystander in the same channel cannot answer for them.
 */
export const RunApprovalAsk = Schema.Struct({
  id: BoundedId,
  binding: BoundedId,
  thread: BoundedId,
  run: BoundedId,
  chat: ChatActor,
  createdAt: Millis,
  expiresAt: Millis,
  answeredAt: Schema.NullOr(Millis),
  answer: Schema.NullOr(Schema.Literals(['allow', 'deny'])),
})
export type RunApprovalAsk = typeof RunApprovalAsk.Type

/** Exactly two buttons: approving a run is a decision, never a command line typed into a chat. */
export const runApprovalButtons = [
  { id: 'approve', label: 'Approve', style: 'primary' },
  { id: 'deny', label: 'Deny', style: 'danger' },
] as const

type RunApprovalRefusalReason = 'other-user' | 'not-linked' | 'no-approve' | 'expired' | 'already-answered'

interface RunApprovalRefused {
  readonly _tag: 'RunApprovalRefused'
  readonly reason: RunApprovalRefusalReason
  /** What the presser is told: a button that opens nothing still says why, and who can. */
  readonly hint: string
}

interface RunApprovalAnswered {
  readonly _tag: 'Allowed' | 'Denied'
  readonly ask: RunApprovalAsk
  readonly answeredBy: string
  readonly answeredAt: number
}

export type RunApprovalDecision = RunApprovalAnswered | RunApprovalRefused

const runRefused = (reason: RunApprovalRefusalReason): RunApprovalRefused => {
  switch (reason) {
    case 'other-user':
      return { _tag: 'RunApprovalRefused', reason, hint: 'Only the person who started this run can answer it; ask them to press the button.' }
    case 'not-linked':
      return {
        _tag: 'RunApprovalRefused',
        reason,
        hint: 'Link a notrecode account first: a guest never approves a run. Ask the owner for a chat link and send its code here in a direct message.',
      }
    case 'no-approve':
      return { _tag: 'RunApprovalRefused', reason, hint: 'Your account does not hold approve on this thread; ask the owner to answer the run instead.' }
    case 'expired':
      return { _tag: 'RunApprovalRefused', reason, hint: 'This permission request expired; start the turn again to get a new one.' }
    case 'already-answered':
      return { _tag: 'RunApprovalRefused', reason, hint: 'This permission request was already answered; the run panel in NOTREcode shows the outcome.' }
  }
}

/**
 * Answer one posted run approval: only the requester's own actor, and only through the participant its link proved
 * holding `approve` on the thread. `granted` is the current generation's rights for that participant, re-read here so a
 * revoked approve cannot answer an old button.
 */
export const decideRunApproval = (options: {
  readonly ask: RunApprovalAsk
  readonly actor: ChatActor
  readonly now: number
  readonly links: ReadonlyArray<ChatLink>
  readonly granted: ReadonlyArray<string>
  readonly answer?: 'allow' | 'deny'
}): RunApprovalDecision => {
  if (options.ask.answeredAt !== null) return runRefused('already-answered')
  if (options.now >= options.ask.expiresAt) return runRefused('expired')
  if (ChatIdentity.key(options.ask.chat) !== ChatIdentity.key(options.actor)) return runRefused('other-user')
  const participant = ChatLinks.participant(options.links, options.actor)
  if (participant === undefined) return runRefused('not-linked')
  if (!options.granted.includes('approve')) return runRefused('no-approve')
  const answer = options.answer ?? 'allow'
  return { _tag: answer === 'allow' ? 'Allowed' : 'Denied', ask: options.ask, answeredBy: participant, answeredAt: options.now }
}
