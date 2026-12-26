import { agentExternalRoom } from '@notrecode/agent-runtime-contracts/accounts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { AccountSet } from '@notrecode/runtime-contracts/account-choice'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { Clock, Effect, Option } from 'effect'

/** A thread's own account, spent for a few more minutes only. */
export interface NearReset {
  readonly account: string
  readonly until: number
}

/**
 * The account a thread's CLI session lives in, when it is spent and refills soon enough to wait for (lead, 2026-12-26):
 * another account would read the whole conversation again for a few minutes gained. Null where the turn goes on elsewhere at
 * once: the reset is further away, past or unknown, the account is disabled or signed out, or the agent may not run as it.
 */
export const nearResetOf = Effect.fn('near reset find')(function* (input: {
  readonly agent: string
  readonly threadId: string
  readonly model: string | null
  readonly sessionAccount: string | null
  readonly accounts: AccountSet | undefined
}) {
  const { agent, threadId, model, sessionAccount: account, accounts } = input
  if (account === null || (accounts !== undefined && accounts.rest !== 'any' && !accounts.ids.includes(account))) return null
  const room = yield* (yield* Kernel).invoke(agentExternalRoom, { agent, threadId, model, requiredAccount: account }).pipe(Effect.option)
  const until = Option.isNone(room) ? null : room.value.waitsUntil

  return until !== null && QuotaWait.refillsSoon(until, yield* Clock.currentTimeMillis) ? ({ account, until } satisfies NearReset) : null
})
