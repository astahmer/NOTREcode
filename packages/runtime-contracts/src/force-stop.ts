import { Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Context, Effect } from 'effect'
import { effectiveMode } from './approval-mode.ts'
import { ApprovalModes } from './approvals.ts'
import { fromOutside } from './calling-agent.ts'
import { isGuestSubject } from './guests.ts'

const instead = 'Stop it without `force`: it ends at its next step. If it hangs, ask a person of this installation to press Force stop.'

const refusal = (participant: Participant) => {
  if (isGuestSubject(participant.id)) return `A guest may not force a stop. ${instead}`
  if (participant.kind === 'human') return `A call on behalf of someone, as "${participant.id}", may not force a stop. ${instead}`
  if (participant.kind === 'agent' || participant.kind === 'mcp') return `An agent may not force a stop. ${instead}`

  return `${participant.kind} "${participant.id}" may not force a stop. ${instead}`
}

const OwnCleanup = Context.Reference<boolean>('notrecode/OwnCleanup', { defaultValue: () => false })

/**
 * Marks the stop of a run the plugin started itself and now undoes (a failed batch, an eval that ended): it may force,
 * whoever it works for. Said in process, so no request can claim it; every other guard still sees the same caller.
 */
export const ownCleanup: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = Effect.provideService(OwnCleanup, true)

/**
 * Who may stop with `force`, for each operation that takes it (`agent.interrupt`, `runs.stop`): both reach any thread,
 * and a forced stop also ends that thread's background commands, so it is a person's to decide. An agent of this
 * installation has it only in full access, where nothing asks a person. A stop without `force` is not this rule's.
 * `modeRead` is the approvals plugin's read of the mode, named by the plugin that adds the guard.
 */
export const forceStopGuard = (modeRead: string) =>
  Effect.fn('force stop check')(function* (input: { readonly force?: boolean }) {
    if (input.force !== true || (yield* OwnCleanup)) return Verdict.allow
    const { participant } = yield* CurrentInvocation
    if ((yield* callerIsPerson) && !isGuestSubject(participant.id)) return Verdict.allow
    if (!fromOutside(participant) && ApprovalModes.isFullAccess(yield* effectiveMode(modeRead))) return Verdict.allow

    return Verdict.deny(refusal(participant))
  })
