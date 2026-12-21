import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import type { ParticipantRef } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { Anchors, type Comment, type CommentAuthor, commentsAdd, commentsList } from './contracts.ts'

/** Where in the thread a comment's rows open: its message or tool call; a line's discussion opens the thread. */
type RowAnchor = { readonly kind: 'message' | 'toolCall'; readonly id: string }

/** A comment as a text whose `@name` mentions an inbox records: the shape the inbox's `mentionObservers` hands over. */
interface CommentMention {
  readonly id: string
  readonly thread: string
  readonly author: ParticipantRef
  readonly onBehalfOf: ParticipantRef | null
  readonly text: string
  readonly title: string
  readonly anchor?: RowAnchor | undefined
  readonly discussion?: ReadonlyArray<{ readonly participant: ParticipantRef; readonly title: string }> | undefined
}

const refOf = (author: CommentAuthor): ParticipantRef => ({ id: author.id, kind: author.kind, installation: author.installation })

const nameOf = (author: CommentAuthor) => author.name ?? author.id

const anchorOf = (comment: Comment): RowAnchor | undefined =>
  comment.anchor.kind === 'diffLine' ? undefined : { kind: comment.anchor.kind, id: comment.anchor.id }

/** The `comments.list` narrowing to the comments on what a comment hangs on. */
const onSameAnchor = (comment: Comment) => {
  if (comment.anchor.kind === 'message') return { thread: comment.thread, message: comment.anchor.id }
  if (comment.anchor.kind === 'toolCall') return { thread: comment.thread, toolCall: comment.anchor.id }
  const line = Anchors.lineOf(comment.anchor.id)
  return line === undefined ? { thread: comment.thread } : { thread: comment.thread, path: line.path, line: line.line }
}

/**
 * The people already in a reply's discussion (multiplayer M27), read as the replier, who reads it: its first comment's
 * author, then everyone who replied before, once each, people only (an agent has no inbox to be told in). The replier
 * stays in; the inbox leaves out the author of what it records.
 */
const discussionOf = (reply: Comment) =>
  Effect.gen(function* () {
    if (reply.parent === null) return []
    const kernel = yield* Kernel
    const listed = yield* kernel.invoke(commentsList, onSameAnchor(reply))

    // The observer runs after the write: a reply added since is listed too, and its author is not yet in this discussion.
    const at = listed.comments.findIndex(comment => comment.id === reply.id)
    const before = at < 0 ? listed.comments.filter(comment => comment.createdAt <= reply.createdAt) : listed.comments.slice(0, at)
    const earlier = before.filter(comment => comment.id !== reply.id && (comment.id === reply.parent || comment.parent === reply.parent))
    const people = new Map<string, { readonly participant: ParticipantRef; readonly title: string }>()
    for (const comment of earlier) {
      if (comment.author.kind !== 'human' || people.has(comment.author.id)) continue
      const yours = comment.id === reply.parent
      people.set(comment.author.id, {
        participant: refOf(comment.author),
        title: yours ? `${nameOf(reply.author)} replied to your comment` : `${nameOf(reply.author)} replied in a discussion you are in`,
      })
    }
    return [...people.values()]
  }).pipe(
    Effect.catchCause(cause =>
      Effect.as(Effect.logDebug('comments: the discussion of a reply is unreadable; nobody is told of it', { cause: String(cause) }), []),
    ),
  )

/**
 * The inbox's observer of `comments.add`, wired by the composition (`mentionObservers`), so the comments plugin never
 * imports the inbox and the inbox never imports comments: each comment's mentions become `mentioned` rows titled with the
 * commenter's name, and a reply tells the people already in its discussion (`replied` rows). Both open where the
 * discussion hangs. With the comments plugin off the observer binds to nothing (`whenLoaded`).
 */
export const commentMentions = (record: (mention: CommentMention) => Effect.Effect<void, never, Kernel>) =>
  whenLoaded(
    contribute(commentsAdd).observe({
      name: 'comment-mentions',
      tap: event =>
        event._tag === 'Succeeded'
          ? Effect.flatMap(discussionOf(event.output), discussion =>
              record({
                id: event.output.id,
                thread: event.output.thread,
                author: refOf(event.output.author),
                onBehalfOf: null,
                text: event.output.text,
                title: `${nameOf(event.output.author)} mentioned you in a comment`,
                anchor: anchorOf(event.output),
                discussion,
              }),
            )
          : Effect.void,
    }),
  )
