import { externalTurnKindOf } from '@notrecode/agent-runtime-contracts/ids'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList, runsRecord } from '@notrecode/runs/contracts'
import { Effect, Option, Struct } from 'effect'
import { type CacheWarmFacts, readCacheWarm } from './cache-warm-facts.ts'
import { errorTag } from './cache-warm-restore.ts'
import { cacheWarmStep } from './external-receipt.ts'

/** How many of the thread's newest runs of the agent are read for the facts a wake turn carries on. */
const wakeLookbackRuns = 20

/**
 * The facts of the turn that started the CLI session a wake turn resumed: the newest of the thread's runs of this agent
 * (bounded, `wakeLookbackRuns`) whose journaled facts name the same session and the same account. None means nothing is
 * armed for the wake: the caller logs one line without any text.
 */
export const launchFactsOf = Effect.fn('keep-warm launch facts')(function* (input: {
  readonly agent: string
  readonly threadId: string
  readonly runId: string
  readonly sessionId: string
  readonly account: string
}) {
  const kernel = yield* Kernel
  const listed = yield* kernel
    .invoke(runsList, { kind: externalTurnKindOf(input.agent), threadId: input.threadId, limit: wakeLookbackRuns })
    .pipe(
      Effect.catchCause(cause =>
        Effect.as(
          Effect.logWarning('a wake turn carries no keep-warm facts: its thread runs cannot be read', { runId: input.runId, error: errorTag(cause) }),
          [],
        ),
      ),
    )
  return yield* newestMatch(
    input,
    listed.filter(run => run.runId !== input.runId),
  )
})

/** Whether journaled facts belong to the CLI session a wake resumed: the same session id, in the same account. */
export const isLaunchOf = (facts: Pick<CacheWarmFacts, 'sessionId' | 'account'>, input: { readonly sessionId: string; readonly account: string }): boolean =>
  facts.sessionId === input.sessionId && facts.account === input.account

/** Walks the runs newest first; the first one whose journaled facts match the session and the account wins. */
const newestMatch = (
  input: { readonly sessionId: string; readonly account: string },
  runs: ReadonlyArray<{ readonly runId: string }>,
): Effect.Effect<Option.Option<CacheWarmFacts>, never, Kernel> => {
  const [run, ...rest] = runs
  if (run === undefined) return Effect.succeed(Option.none<CacheWarmFacts>())

  return Effect.flatMap(Kernel, kernel =>
    kernel.invoke(runsRecord, { runId: run.runId }).pipe(
      Effect.map(record => {
        const entry = record.entries.findLast(each => each.name === cacheWarmStep)
        return entry === undefined ? Option.none<CacheWarmFacts>() : readCacheWarm(entry.data)
      }),
      Effect.map(Option.filter(facts => isLaunchOf(facts, input))),
      Effect.catchCause(cause =>
        Effect.as(
          Effect.logWarning('a run of the thread was skipped: its record cannot be read', { runId: run.runId, error: errorTag(cause) }),
          Option.none<CacheWarmFacts>(),
        ),
      ),
      Effect.flatMap(found => (Option.isSome(found) ? Effect.succeed(found) : newestMatch(input, rest))),
    ),
  )
}

/**
 * The facts a wake turn journals under its own run: the launch's facts carried on, with what this turn measured. The
 * launch's run stays in `launchedBy` (the first one of a chain of wakes), so its appended text is read from the same input.
 * A size or a limit this turn did not read stays unknown (0, absent), and nothing is sent for it: the launch's reading is
 * older than the session, which has grown since.
 */
export const wakeFactsOf = (
  launch: CacheWarmFacts,
  now: {
    readonly runId: string
    readonly session: CacheWarmFacts['session']
    readonly promptTokens: number | undefined
    readonly compactAt: number | undefined
    readonly cachedAt: number
  },
): CacheWarmFacts => ({
  ...Struct.omit(launch, ['compactAt']),
  runId: now.runId,
  launchedBy: launch.launchedBy ?? launch.runId,
  session: now.session,
  promptTokens: now.promptTokens ?? 0,
  ...(now.compactAt === undefined ? {} : { compactAt: now.compactAt }),
  cachedAt: now.cachedAt,
})
