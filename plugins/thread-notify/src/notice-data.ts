import { Schema } from 'effect'

/** The one `Extension` kind a notice carries, so a UI or an agent reads the same typed payload as its text. */
export const threadNoticeExtension = 'thread-notify.notice'

/** Bounded text quoted from the other thread: line breaks and Markdown kept, `cut` true when longer than its limit. */
export const NoticeBody = Schema.Struct({
  text: Schema.String,
  cut: Schema.Boolean,
})
export type NoticeBody = typeof NoticeBody.Type

/** False when this notice must not start a turn by itself: a waiting or muted notice. Absent means it wakes its reader. */
const Wake = Schema.optionalKey(Schema.Boolean)

const TurnNotice = Schema.TaggedStruct('Turn', {
  target: Schema.String,
  subscriber: Schema.String,
  title: Schema.String,
  runId: Schema.String,
  status: Schema.String,
  reason: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(NoticeBody),
  wake: Wake,
})

const QuestionNotice = Schema.TaggedStruct('Question', {
  target: Schema.String,
  subscriber: Schema.String,
  title: Schema.String,
  questions: Schema.Array(
    Schema.Struct({
      question: Schema.String,
      choices: Schema.Array(Schema.String),
    }),
  ),
  wake: Wake,
})

const GoalNotice = Schema.TaggedStruct('Goal', {
  target: Schema.String,
  subscriber: Schema.String,
  title: Schema.String,
  goalId: Schema.String,
  phase: Schema.String,
  objective: Schema.String,
  detail: Schema.NullOr(NoticeBody),
  wake: Wake,
})

/** The typed payload of a notice message: a turn end, a question or a goal stop, under one kind. */
export const ThreadNotice = Schema.Union([TurnNotice, QuestionNotice, GoalNotice])
export type ThreadNotice = typeof ThreadNotice.Type

/** Bounds quoted text to what a notice's readable text says, so the typed data never quotes more of the other thread. */
export class NoticeData {
  /** Trim, count and cut `text` to `limit` code points, keeping line breaks and Markdown; adds no ellipsis. */
  static readonly bodyOf = (text: string, limit: number): NoticeBody => {
    const trimmed = text.trim()
    const points = Array.from(trimmed)
    if (points.length <= limit) return { text: trimmed, cut: false }
    return { text: points.slice(0, Math.max(0, limit)).join(''), cut: true }
  }
}
