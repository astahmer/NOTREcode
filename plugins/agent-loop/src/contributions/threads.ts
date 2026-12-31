import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { runsList } from '@notrecode/runs/contracts'
import { threadsArchiveHolds, threadsKeepForForks, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { turnRunKind } from '../contracts.ts'
import { threadListContributions } from '../thread-facts.ts'
import { copySnapshots } from '../mentions.ts'
import type { ContributionDomain } from './sources.ts'

/**
 * A thread whose last turn failed has work nobody finished: auto-archive would hide the failure, so the loop holds it.
 * The thread list's state and working facts live beside it: both describe a thread as the loop left it.
 */
export const threadsDomain: ContributionDomain = {
  file: 'threads.ts',
  order: 5,
  build: () =>
    Effect.succeed([
      whenLoaded(
        contribute(threadsArchiveHolds).finalize({
          name: 'agent-loop-failed-turn',
          map: (output, input) =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const [last] = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId: input.thread, limit: 1 })

              if (last === undefined || last.state !== 'failed') return output
              return {
                holds: [
                  ...output.holds,
                  {
                    by: 'agent-loop',
                    reason: `the last turn (${last.runId}) failed${last.reason === null ? '' : `: ${last.reason.slice(0, 300)}`}`,
                    hint: 'Read it with notre runs inspect, then send the thread a message to retry, or archive it by hand.',
                  },
                ],
              }
            }).pipe(
              Effect.catchTag(['JournalError', 'RunNotFound', 'RunStateConflict', 'StaleEpoch', 'UnknownRunKind'], error =>
                Effect.succeed({
                  holds: [
                    ...output.holds,
                    { by: 'agent-loop', reason: `the last turn could not be read: ${error._tag}`, hint: 'Check it with notre runs list.' },
                  ],
                }),
              ),
            ),
        }),
      ),
      // A deletion waits for this: a fork that lost the text of a mentioned file would read the file again, as it is now.
      whenLoaded(
        contribute(threadsKeepForForks).finalize({
          name: 'agent-loop-mention-snapshots',
          map: (output, input) =>
            copySnapshots(input.copies).pipe(
              Effect.map(copied => ({ copied: output.copied + copied, by: [...output.by, 'agent-loop'] })),
              Effect.mapError(
                cause =>
                  new ThreadsStorageFailure({
                    message: `the texts of mentioned files could not be copied to a fork: ${cause.message}`,
                    hint: 'none of the thread’s messages was deleted; check that the database is writable, then delete the thread again',
                  }),
              ),
            ),
        }),
      ),
      ...threadListContributions,
    ]),
}
