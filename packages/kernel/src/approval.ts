import { Context, Effect } from 'effect'
import type { ProposedChange } from './errors.ts'

/**
 * A human's answer to one `Ask` verdict. While it is in context, an `Ask` on the same operation with the same input
 * is admitted, so an approved call keeps its own participant (the agent) instead of re-running as the approver.
 * `Deny` verdicts still win.
 *
 * Only a grant minted by the kernel's `ApprovalIssuer` counts: the kernel remembers each grant object it issued, so a
 * grant built by hand, copied field by field, decoded from JSON or issued by another kernel is ignored.
 */
export interface ApprovalGrant {
  readonly operationId: string
  /** The canonical form (`JSON.stringify` of the decoded input) of the approved input: a grant never covers a different call. */
  readonly input: string
  /** The change the person was shown (`ProposedChange`), when the guard described one: the grant covers no other change. */
  readonly change?: string
  readonly by: string
  /** Whether a person gave this yes themselves. A standing answer (an envelope) is not one. */
  readonly person: boolean
}

export const CurrentApproval = Context.Reference<ApprovalGrant | undefined>('notrecode/CurrentApproval', { defaultValue: () => undefined })

export const withApproval =
  (grant: ApprovalGrant) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CurrentApproval, grant)

/** What a grant is compared against: `JSON.stringify` of the decoded input, as the guard saw it. */
const approvalKey = (input: ApprovedCall['input']): string => JSON.stringify(input)

/** What a yes covers of a change: what it is about and the state it was asked against, not the text of the card. */
const changeKey = (change: ProposedChange | undefined) => (change === undefined ? undefined : JSON.stringify([change.target, change.stamp]))

export interface ApprovedCall {
  readonly operationId: string
  /** The decoded input, as the operation receives it. */
  readonly input: unknown
  /** The change the ask described, when it did. A grant minted without it never covers such an ask. */
  readonly change?: ProposedChange | undefined
}

export interface ApprovalIssuerShape {
  /** Mints a grant for this exact call, after a human approved it. */
  readonly issue: (call: ApprovedCall & { readonly by: string; readonly person?: boolean }) => ApprovalGrant
  /** The approver, when `grant` was minted by this issuer and covers exactly this call; otherwise `undefined`. */
  readonly approverOf: (grant: ApprovalGrant | undefined, call: ApprovedCall) => string | undefined
}

/** A fresh issuer whose grants only it recognizes. A composition root makes one to also issue grants from a transport. */
export const makeApprovalIssuer = (): ApprovalIssuerShape => {
  const issued = new WeakSet<ApprovalGrant>()
  return {
    issue: call => {
      const change = changeKey(call.change)
      const grant: ApprovalGrant = Object.freeze({
        operationId: call.operationId,
        input: approvalKey(call.input),
        ...(change === undefined ? {} : { change }),
        by: call.by,
        person: call.person === true,
      })
      issued.add(grant)
      return grant
    },
    approverOf: (grant, call) =>
      grant !== undefined &&
      issued.has(grant) &&
      grant.operationId === call.operationId &&
      grant.input === approvalKey(call.input) &&
      grant.change === changeKey(call.change)
        ? grant.by
        : undefined,
  }
}
