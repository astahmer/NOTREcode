import { type Cause, Effect } from 'effect'

/** A recovery pass that did not start the turn reading a thread's unread input. */
export const unreadNotResumed = (options: { readonly threadId: string; readonly cause: Cause.Cause<unknown> }) =>
  Effect.logWarning('input a turn never read was not resumed after a handover', { threadId: options.threadId, cause: options.cause }).pipe(
    // Both servers write serve.log during a handover, so only the pid tells the draining one from its successor.
    Effect.annotateLogs({ pid: process.pid }),
  )
