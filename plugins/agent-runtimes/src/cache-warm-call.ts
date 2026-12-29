import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { usageRecord, type UsageRecordInput } from '@notrecode/runtime-contracts/usage'
import { Cause, Effect, FileSystem, Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { agentExternalCacheWarmClaim, guardedCacheWarmCall } from './cache-warm-check.ts'
import type { CacheWarmFacts } from './cache-warm-facts.ts'
import { CacheWarmLaunch, type CacheWarmLaunchDeps } from './cache-warm-launch.ts'
import { pingSpend } from './cli-cache-warm.ts'

/** What one keep-warm call of a turn needs beside the turn's facts: the live turn's values, or a restored wait's. */
export interface CacheWarmCallInput {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly deps: CacheWarmLaunchDeps
  readonly path: Path.Path
  /** The facts the turn journaled: the thread, run, agent and account the call belongs to, and the session totals it carries. */
  readonly facts: CacheWarmFacts
  /** The text the turn appended to the system prompt (empty when it appended none). */
  readonly appended: string
  /** The environment the ping runs in. Live: the turn's leased one. Restored: one lease of `facts.account`, taken per call. */
  readonly environment: Effect.Effect<Readonly<Record<string, string | null>>>
  /** The turn's invocation actor: the claim and the usage row are recorded as it. */
  readonly as: Invocation
  /** Whether the account's plan still allows a call: false is no call. Read per call, as the plan can change between two. */
  readonly plan: () => Effect.Effect<boolean>
  /** The thread the usage row belongs to; undefined for a temporary thread, whose rows stay unattached. */
  readonly thread: string | undefined
  /** The account and project the usage row is attributed to. */
  readonly attribution: Pick<(typeof UsageRecordInput)['Type'], 'account' | 'project'>
  /** The model the turn ran, when the turn knows it; the protocol's default otherwise. */
  readonly model: string | null
}

/**
 * One keep-warm call, built for a turn's facts: the call with its number, guarded (the plan check, the claim, then the
 * call itself). The live turn and a restored wait both build their calls here, so a restored call is the turn's call.
 * It returns the usage the call reported, after recording its row; a call that failed records nothing and answers none.
 */
export const cacheWarmCall = Effect.fn('keep-warm call')(function* (input: CacheWarmCallInput) {
  const kernel = yield* Kernel
  const { facts } = input
  const pinged = Effect.flatMap(input.environment, environment =>
    CacheWarmLaunch.ping(input.spawner, input.deps, facts, { environment, appended: input.appended }),
  ).pipe(
    // runExternalProcess reads the kernel with `serviceOption`: a missing one would start the CLI from another base
    // environment without a type error, so the kernel is given here, explicitly.
    Effect.provideService(Kernel, kernel),
    Effect.provideService(FileSystem.FileSystem, input.deps.fileSystem),
    Effect.provideService(Path.Path, input.path),
    Effect.map(usage =>
      usage === undefined
        ? undefined
        : {
            usage,
            own: pingSpend({
              reported: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cachedTokens: usage.cachedTokens,
                cacheWriteTokens: usage.cacheWriteTokens ?? 0,
                costMicros: usage.costMicros,
                ledger: usage.ledger,
              },
              session: { ...facts.session, cacheWriteTokens: facts.session.cacheWriteTokens ?? 0 },
            }),
          },
    ),
    Effect.tap(read =>
      read === undefined
        ? Effect.void
        : kernel.invoke(usageRecord, {
            provider: read.usage.provider,
            model: read.usage.model ?? input.model ?? input.deps.protocol.defaultModel,
            ...(input.thread === undefined ? {} : { thread: input.thread }),
            ...input.attribution,
            ...read.own,
            measured: true,
            purpose: 'cache-warm',
          }),
    ),
    Effect.map(read => read?.own),
    Effect.catchCause(cause => Effect.as(Effect.logWarning('a cache-warm ping failed', { threadId: facts.threadId, cause: Cause.pretty(cause) }), undefined)),
  )

  // The whole call runs as the turn's actor: the shell environment the CLI starts from answers for the thread, not for
  // whoever called this, so the invocation wraps the claim, the call and the usage row alike.
  return (call: number) =>
    guardedCacheWarmCall({
      threadId: facts.threadId,
      plan: input.plan(),
      claim: kernel.invoke(agentExternalCacheWarmClaim, { agent: facts.agent, threadId: facts.threadId, runId: facts.runId, call }),
      call: pinged,
    }).pipe(withInvocation(input.as))
})
