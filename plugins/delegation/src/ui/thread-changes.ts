import { runsWatch } from '@notrecode/runs/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { messagesWatch } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'

/**
 * What can change a thread's subagents: a message of the thread (a CLI's own Agent call starts or answers) and a run of
 * the thread or of a subagent it started changing state. A source that fails ends quietly: the view keeps its rows.
 */
/** The shortest time between two reads a thread's changes ask for. */
const refreshWindow = '2 seconds'

export const threadChanges = (threadId: string): Stream.Stream<void, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        Stream.merge(
          client.stream(messagesWatch, { thread: threadId, tail: 1 }).pipe(Stream.catchCause(() => Stream.empty)),
          client.stream(runsWatch, { threadId, fromNow: true }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle'),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
      ),
    ),
  ).pipe(
    // A busy coordinator changes several times a second and every change re-reads all its subagents: the changes of one
    // window ask for one read at its end, so the last change is never lost.
    Stream.groupedWithin(Number.POSITIVE_INFINITY, refreshWindow),
    Stream.as(undefined),
  )
