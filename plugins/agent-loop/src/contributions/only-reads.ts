import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { lockedThreads, threadsAncestry } from '@notrecode/threads/ancestry'
import { threadsTitles } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { agentOnlyReads, agentWriters } from '../only-reads-contracts.ts'
import { dependencyFailure } from './run-common.ts'
import type { ContributionDomain } from './sources.ts'

/** Read as the process: the list must not leave out an agent because the person who looks may not read its thread. */
const reader = { participant: { id: 'only-reads', kind: 'service' as const }, scope: {}, correlationId: 'only-reads' }

/** `threads.titles` reads this many in one call. */
const titlesAtOnce = 100

/** Whether the lock of `threadId` holds `other` too: it is that thread or was started from it, and nobody let it write again. */
const reaches = Effect.fnUntraced(function* (threadId: string, other: string) {
  if (other === threadId) return true
  const { ancestors } = yield* (yield* Kernel).invoke(threadsAncestry, { threadId: other }).pipe(
    withInvocation(reader),
    // A thread nobody recorded was started from none, and so was any without the threads plugin.
    Effect.catchIf(
      error => error._tag === 'ThreadNotFound' || error._tag === 'ResolutionError',
      () => Effect.succeed({ ancestors: [], complete: true }),
    ),
  )
  if (!ancestors.some(each => each.threadId === threadId)) return false

  return (yield* OnlyReads.holdOf(other, lockedThreads)).state !== 'free'
})

/** Whether a thread only reads, and who can still change files there or below it. */
export const onlyReadsDomain: ContributionDomain = {
  file: 'only-reads.ts',
  order: 22,
  build: () =>
    Effect.succeed([
      contribute(agentWriters).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
      contribute(agentOnlyReads).impl({
        name: 'report',
        strength: 'default',
        run: Effect.fn('agent only reads')(function* ({ threadId }) {
          const hold = yield* OnlyReads.holdOf(threadId, lockedThreads)
          if (hold.state === 'free') return { threadId, state: 'off' as const, by: hold.by, why: hold.why, writers: [] }
          const kernel = yield* Kernel
          const everywhere = yield* kernel.invoke(agentWriters, {}).pipe(withInvocation(reader), Effect.mapError(dependencyFailure('agent.writers')))
          const threads = [...new Set(everywhere.map(each => each.threadId))]
          const held = new Set(
            yield* Effect.filter(threads, other => (hold.why === 'plan' ? Effect.succeed(other === threadId) : reaches(threadId, other)), {
              concurrency: 8,
            }).pipe(Effect.mapError(dependencyFailure('threads.ancestry'))),
          )
          const writers = everywhere.filter(each => held.has(each.threadId)).toSorted((a, b) => a.startedAt - b.startedAt)
          // As the caller: an agent in a thread they may not read is counted, without the thread's title or its label.
          const titles = new Map(
            writers.length === 0
              ? []
              : yield* kernel.invoke(threadsTitles, { threads: [...held].slice(0, titlesAtOnce) }).pipe(
                  Effect.map(found => found.threads.map(each => [each.id, each.title] as const)),
                  Effect.orElseSucceed(() => []),
                ),
          )
          const state = hold.state === 'unknown' ? ('unknown' as const) : writers.length === 0 ? ('on' as const) : ('pending' as const)

          return {
            threadId,
            state,
            by: hold.by,
            why: hold.why,
            writers: writers.map(each => {
              const title = titles.get(each.threadId) ?? null

              return { ...each, title, label: title === null ? null : each.label }
            }),
          }
        }),
      }),
    ]),
}
