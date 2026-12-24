import { accountsOfProfile } from '@notrecode/agent-runtime-contracts/profile-accounts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { RoutePickedBy } from '@notrecode/runtime-contracts/route-pick'
import { Effect, Option, Schema } from 'effect'

/** What this plugin reads of `agents.get`: the agents belong to the agent loop, which it does not depend on. */
const PayingAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  harness: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.NullOr(Schema.String),
  account: Schema.optionalKey(Schema.NullOr(AccountChoice)),
  fallbacks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        model: Schema.String,
        account: Schema.optionalKey(AccountChoice),
        harness: Schema.optionalKey(Schema.String),
        enabled: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
})

/**
 * The only accounts the thread's own agent may run as on one of `runtimes`, or null when it may use any: the thread has
 * no agent, the agent names no account for that CLI, or it goes on with every other one (`rest: 'any'`).
 */
export const accountsAgentStopsAt = Effect.fn('thread agent accounts')(function* (threadId: string, runtimes: ReadonlyArray<string>) {
  const chosen = yield* resolveSetting({ key: 'agent-loop.agent', threadId, schema: Schema.String, threadOnly: true })
  if (Option.isNone(chosen)) return null
  const kernel = yield* Kernel
  // An agent deleted since limits nothing: its next turn is refused by the runtime, which says so.
  const read = yield* kernel.invokeEncoded('agents.get', { id: chosen.value }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(PayingAgent)), Effect.option)
  if (Option.isNone(read)) return null
  const agent = read.value
  for (const runtime of runtimes) {
    const { account, accounts } = accountsOfProfile(agent, runtime)
    const ids = account === undefined ? (accounts?.rest === 'any' ? undefined : accounts?.ids) : [account]
    if (ids !== undefined) return { agent: agent.name ?? agent.id, ids }
  }

  return null
})

/** What this plugin reads of the route a thread keeps: the account a person picked with its model. */
const PickedAccount = Schema.Struct({ model: Schema.String, account: Schema.NullOr(Schema.String), pickedBy: Schema.optionalKey(RoutePickedBy) })

/**
 * The account a person picked in the thread's model picker for one of `runtimes`, or null: its turns run on that one
 * whatever account is chosen for the thread. An account nobody picked leads nothing.
 */
export const accountPickedInRoute = Effect.fn('thread picked account')(function* (threadId: string, runtimes: ReadonlyArray<string>) {
  const kept = yield* resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: PickedAccount, threadOnly: true })
  if (Option.isNone(kept) || kept.value.pickedBy !== 'person') return null

  return runtimes.some(runtime => kept.value.model.startsWith(`${runtime}/`)) ? kept.value.account : null
})
