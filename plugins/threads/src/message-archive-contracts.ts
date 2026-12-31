import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ThreadsStorageFailure } from './contracts.ts'

// Out of `contracts.ts`, which the browser client bundles whole: this server-side operation's Schemas would ship to every page.
/** What `threads.archiveMessages` moved, or would move without `apply`. */
const ArchivedMessages = Schema.Struct({
  /** Archived threads whose older messages moved (or would move) to segments. */
  threads: Schema.Int,
  messages: Schema.Int,
  /** The messages' bytes as stored in the database. */
  bytes: Schema.Int,
  /** The zstd segments written, one per thread, and their bytes; zero for a dry run. */
  segmentBytes: Schema.Int,
})

export const threadsArchiveMessages = defineOperation({
  id: 'threads.archiveMessages',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Moves the messages of threads archived more than `olderThanDays` (default 30) ago to verified zstd segments under `archive/threads` beside the database, one per thread, keeping each thread's newest message. Search still finds them; opening or unarchiving the thread restores them. Without `apply: true` it only counts what would move. An in-memory database moves nothing. With the installation default it moves messages only behind a verified backup younger than a day. Runs only when the threads housekeeping is due or the person asked.",
  input: Schema.Struct({
    olderThanDays: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: 'Move messages of threads archived longer ago than this many days; default 30.',
      }),
    ),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })).annotate({
        description: 'At most this many threads to process in one call, from 1 to 1000.',
      }),
    ),
    apply: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Move the messages and drop them from the database; without it, only count what would move.' }),
    ),
  }),
  output: ArchivedMessages,
  error: ThreadsStorageFailure,
})

/** Internal: a reader of many old threads asks first, because `messages.list` writes a thread's moved messages back. */
export const threadsMessagesAway = defineOperation({
  id: 'threads.messagesAway',
  kind: 'query',
  description:
    'Which of the named threads have their older messages in a segment (`threads.archiveMessages`) instead of the database. Restores nothing, unlike reading their messages.',
  input: Schema.Struct({ threads: Schema.Array(Schema.String).check(Schema.isMaxLength(200)) }),
  output: Schema.Struct({ away: Schema.Array(Schema.String) }),
  error: ThreadsStorageFailure,
})
