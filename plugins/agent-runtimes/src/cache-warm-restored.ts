import { agentExternalAccount, agentExternalPlanCheck } from '@notrecode/agent-runtime-contracts/accounts'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Path, Effect, Option, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { cacheWarmCall } from './cache-warm-call.ts'
import type { CacheWarmFacts } from './cache-warm-facts.ts'
import type { CacheWarmLaunchDeps } from './cache-warm-launch.ts'

/** The `accounts.thread` answer: the thread's routing rows, each naming the account it is on. */
const RoutingRead = Schema.Struct({ accounts: Schema.Array(Schema.Struct({ account: Schema.String })) })
const decodeRouting = Schema.decodeUnknownOption(RoutingRead)

/** Why a restored call is not made: the tag the log line names. */
export type RestoredRefusal =
  | 'no-account'
  | 'ai-accounts-off'
  | 'routing-read-failed'
  | 'routed-elsewhere'
  | 'no-routing-row'
  | 'plan-spent'
  | 'lease-refused'
  | 'lease-elsewhere'

export interface RestoredCallInput {
  readonly agent: string
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly path: Path.Path
  /** The launch values the plugin resolves per call (the CLI it runs now, its local launch, its keeper home). */
  readonly deps: Effect.Effect<CacheWarmLaunchDeps, never, Kernel>
}

/**
 * The turn's own actor, rebuilt from the facts: the agent acts for the person the turn ran for, on the thread, and the
 * correlation is the run the turn was. A restored call is the turn's call, so the claim, the call and its usage row carry it.
 */
const restoredActor = (facts: CacheWarmFacts): Invocation => ({
  participant: { id: `agent:${facts.agent}`, kind: 'agent', onBehalfOf: facts.user },
  scope: { thread: facts.threadId },
  correlationId: facts.runId,
})

/**
 * One of the thread's routing rows (`accounts.thread`) must name `account`. The thread has one row per kind of account and an
 * account has one kind, so the row that names it is its kind's row: the rows of other providers the thread also used say
 * nothing about it. A thread with no row, no row on `account`, a failed read or no account plugin is a refusal: a call that
 * would lease `account` again would bind the thread to it (`stick`) and move its last-used time, which is only right while
 * the thread is still on it.
 *
 * The read and the lease that follows are two steps: a switch between them is a few milliseconds and is accepted.
 */
const routingRefusal = Effect.fn('keep-warm routing read')(function* (input: { readonly threadId: string; readonly account: string; readonly as: Invocation }) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('accounts.thread')))) return 'ai-accounts-off' as const
  const read = yield* kernel.invokeEncoded('accounts.thread', { thread: input.threadId }).pipe(withInvocation(input.as), Effect.option)
  if (Option.isNone(read)) return 'routing-read-failed' as const
  const decoded = decodeRouting(read.value)
  if (Option.isNone(decoded)) return 'routing-read-failed' as const
  const rows = decoded.value.accounts
  if (rows.length === 0) return 'no-routing-row' as const

  return rows.some(row => row.account === input.account) ? null : ('routed-elsewhere' as const)
})

/**
 * One restored keep-warm call, for the turn's facts. In order: the routing read, the plan check, one lease of exactly the
 * facts' account (`requiredAccount`, `strictQuota`), then the shared call (claim, call, usage row) as the turn's actor. Any
 * refusal makes no call and says why in one log line; the wait is not re-armed by it, so it ends with the expiry.
 * The lease holds no resource: it is a value used by this one call and then dropped, so nothing is released after it.
 */
export const restoredCacheWarmCall =
  (input: RestoredCallInput) => (turn: { readonly facts: CacheWarmFacts; readonly appended: string; readonly call: number }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      // The thread and the run come from the facts only: the turn's own journal names them, so no second copy can disagree.
      const { facts } = turn
      const threadId = facts.threadId
      const runId = facts.runId
      const account = facts.account
      const refuse = (reason: RestoredRefusal) =>
        Effect.andThen(Effect.logWarning('a restored keep-warm call was not made', { threadId, runId, reason }), Effect.succeed(undefined))
      // A turn on the CLI's own login has no account to certify: the restore skips it (cache-warm-restore.ts), and so does the call.
      if (account === null) return yield* refuse('no-account')
      const as = restoredActor(facts)
      const routed = yield* routingRefusal({ threadId, account, as })
      if (routed !== null) return yield* refuse(routed)
      const model = facts.model
      const planAnswer = yield* kernel.invoke(agentExternalPlanCheck, { agent: input.agent, threadId, account, model }).pipe(withInvocation(as), Effect.option)
      // A plan answer that is missing or unreadable does not stop the call, as the live turn reads it (turn.ts `planCheck`).
      if (Option.isSome(planAnswer) && planAnswer.value !== null && planAnswer.value.stop !== null) return yield* refuse('plan-spent')
      const lease = yield* kernel
        .invoke(agentExternalAccount, {
          agent: input.agent,
          threadId,
          exclude: [],
          requiredAccount: account,
          strictQuota: true,
          ...(model === null ? {} : { model }),
        })
        .pipe(withInvocation(as), Effect.option)
      if (Option.isNone(lease)) return yield* refuse('lease-refused')
      if (lease.value.account !== account) return yield* refuse('lease-elsewhere')
      const launch = yield* input.deps
      const once = yield* cacheWarmCall({
        spawner: input.spawner,
        deps: launch,
        path: input.path,
        facts,
        appended: turn.appended,
        environment: Effect.succeed(lease.value.environment),
        as,
        plan: () => Effect.succeed(true),
        thread: threadId,
        attribution: { account, ...(facts.project === undefined ? {} : { project: facts.project }) },
        model,
      })

      return yield* once(turn.call)
    })
