import { approvalDigest } from './approval-digest.ts'
import type { ApprovalRequest, PendingApproval } from './run-schemas.ts'
import type { ApprovalRequestInput } from './run-scope.ts'

/** How long a request for a change waits for its answer. */
const changeWaitMillis = 24 * 60 * 60 * 1000

/** What the wait stores of the call it is for: what the card shows and the digest, never the arguments. */
const requestOf = (request: ApprovalRequestInput, now: number): ApprovalRequest => ({
  tool: request.tool,
  agent: request.agent,
  cwd: request.cwd,
  account: request.account ?? null,
  ...(request.callId === undefined ? {} : { callId: request.callId }),
  digest: approvalDigest(request),
  ...(request.once === true || request.change !== undefined ? { once: true as const } : {}),
  ...(request.change === undefined ? {} : { change: request.change, until: now + changeWaitMillis }),
})

/**
 * The sentence a wait for a change parks with, for every surface that prints text (terminal, chat, inbox): who asks and
 * what for on the first line, then what holds now beside what would hold after. Any other wait keeps its own reason.
 */
const sentence = (reason: string, request: ApprovalRequestInput | undefined): string => {
  if (request?.change === undefined) return reason
  const { title, rows, notes, notesNow } = request.change
  return [
    request.agent === null ? title : `${request.agent} asks: ${title}`,
    ...rows.map(row => `${row.label}: ${row.now} → ${row.after}`),
    ...notes,
    ...(notesNow?.asked ?? []),
    'A yes makes this one change and allows nothing else.',
  ].join('\n')
}

/** Who ends a request for a change nobody answered in time: not a person's "no", so the agent may ask again. */
const lapsed = { by: 'runs:lapsed', reason: 'the request ended after 24 hours without an answer; ask again if the change is still needed' }

/** Whether the wait's request ended by itself. */
const hasLapsed = (pending: PendingApproval | null, now: number) => pending?.request?.until !== undefined && pending.request.until <= now

/** What a wait keeps of the call it is for, the words it parks with, and when it ends by itself. */
export class WaitRequests {
  static readonly requestOf = requestOf
  static readonly sentence = sentence
  static readonly lapsed = lapsed
  static readonly hasLapsed = hasLapsed
}
