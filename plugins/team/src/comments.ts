import { ResourceIds } from '@notrecode/federation/contracts'
import { type TeamComment, TeamFailure } from './contracts.ts'
import type { TeamCommentRow } from './store.ts'

/**
 * Comments live on the thread's owner and never become thread messages: the agent loop reads messages, so it never reads
 * a comment, exactly as in Amp. A comment names its thread by the owner-keyed resource id on both sides, so the owner's own
 * read and a teammate's forwarded one land on the same key.
 */

/** Where one comment operation lands: the owner's table, or the owner itself over federation when this installation only holds the link. */
export interface CommentTarget {
  /** The owner-keyed resource id of the thread; the key every comment is stored under. */
  readonly resource: string
  /** True when another installation hosts the thread, so the call forwards instead of writing here. */
  readonly remote: boolean
}

/** One stored comment, as the contract answers it. */
export interface StoredComment {
  readonly id: string
  readonly thread: string
  readonly author: string
  /** Where the author came from as the reader sees it: `null` for its own installation, absent when never recorded. */
  readonly installation?: string | null
  readonly text: string
  readonly at: number
}

const failure = (reason: TeamFailure['reason'], message: string, hint: string) => new TeamFailure({ reason, message, hint })

/** The comment rules: where a thread reference points, and how one stored row reads. */
export class Comments {
  /**
   * Normalises a thread reference to the resource id comments are keyed by. A local id (`t-123`) becomes
   * `notre://<this installation>/thread/t-123`; a `notre://` link keeps its owner, and names another installation when the
   * link is not this one's.
   */
  static readonly targetOf = (options: { readonly thread: string; readonly self: string }): CommentTarget => {
    const parsed = ResourceIds.parse(options.thread)
    if (parsed !== undefined) return { resource: options.thread, remote: parsed.owner !== options.self }
    return { resource: ResourceIds.of({ owner: options.self, thread: options.thread }), remote: false }
  }

  /** The refusal a comment operation gives when a reference is neither a thread id nor a notrecode thread link. */
  static readonly unreadable = (thread: string) =>
    failure(
      'invalid',
      `${thread} is not a thread id or a notrecode thread link`,
      'Pass the thread id (`notre threads list`) or the `notre://<owner>/thread/<id>` link a commit trailer carries.',
    )

  /**
   * One stored row, in the contract's shape, as `self` (this installation's did) answers it: the author's installation is
   * `null` when it is this one, the way a face names a local person, and absent on a row that never recorded it (M37).
   */
  static readonly toComment = (row: TeamCommentRow, self: string): StoredComment => ({
    id: row.id,
    thread: row.thread,
    author: row.author,
    ...(row.installation === null ? {} : { installation: row.installation === self ? null : row.installation }),
    text: row.text,
    at: row.at,
  })

  /**
   * A comment the thread's owner answered, as this installation reads it (M37): the owner's `null` is the owner itself,
   * and this installation becomes `null`, so the same author reads as the same person on both sides. A comment without an
   * installation (an owner before M37, a row it never recorded) stays without one: nothing tells whose it is.
   */
  static readonly fromOwner = (comment: TeamComment, options: { readonly owner: string; readonly self: string }): TeamComment => {
    if (comment.installation === undefined) return comment
    const installation = comment.installation ?? options.owner
    return { ...comment, installation: installation === options.self ? null : installation }
  }
}
