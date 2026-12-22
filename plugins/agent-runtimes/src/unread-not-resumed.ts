import { OperationDenied } from '@notrecode/kernel/errors'
import { drainGateContribution } from '@notrecode/runtime-contracts/serve-restart'
import { Cause, Effect } from 'effect'

/** A recovery pass that did not start the turn reading a thread's unread input. */
export const unreadNotResumed = (options: { readonly threadId: string; readonly cause: Cause.Cause<unknown> }) =>
  Effect.suspend(() => {
    const error = Cause.squash(options.cause)
    // The old server handed its port to a successor, which recovers and starts the unread turn; nothing was lost.
    if (error instanceof OperationDenied && error.by === drainGateContribution) return Effect.void
    return Effect.logWarning('input a turn never read was not resumed after a handover', { threadId: options.threadId, cause: options.cause }).pipe(
      // Both servers write serve.log during a handover, so only the pid tells the draining one from its successor.
      Effect.annotateLogs({ pid: process.pid }),
    )
  })
