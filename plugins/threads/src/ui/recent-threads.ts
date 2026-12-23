import { Message as ThreadMessageSchema } from '@notrecode/threads/contracts'
import { Record, Schema } from 'effect'

/**
 * A thread this panel showed: drawn at once when the panel opens it again, while its watch catches up. `earlier` is the
 * page cursor of those rows (`ThreadViewModel.earlier`): the new watch's newest page lands on them and keeps it, so a
 * thread left before its first message was read still pages back to it.
 */
export const RecentThread = Schema.Struct({
  threadId: Schema.String,
  messages: Schema.Array(ThreadMessageSchema),
  earlier: Schema.NullOr(Schema.Number),
  /** The seq the rows stop at when newer ones were not loaded (`ThreadViewModel.later`); null when they reach the newest. */
  later: Schema.NullOr(Schema.Number),
  thumbs: Schema.Record(Schema.String, Schema.String),
})
type RecentThread = typeof RecentThread.Type

const kept = 8

/**
 * `left` first (replacing its older copy), the `kept` most recent after it; a thread with nothing drawn is not kept. A
 * picture still being read when the thread was left (`''`) is not kept: its answer lands on the next thread, and a kept
 * `''` would read as "being read" forever when this one comes back.
 */
export const remember = (options: { readonly recent: ReadonlyArray<RecentThread>; readonly left: RecentThread }): ReadonlyArray<RecentThread> =>
  options.left.threadId === '' || options.left.messages.length === 0
    ? options.recent
    : [
        { ...options.left, thumbs: Record.filter(options.left.thumbs, src => src !== '') },
        ...options.recent.filter(entry => entry.threadId !== options.left.threadId),
      ].slice(0, kept)
