import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { QuestionStorageFailure, questionsWaiting } from './question-contracts.ts'
import { unreadableThreadsOf } from './question-readable.ts'

/** How many questions and visual reviews wait for the person (`questions.waiting`, `question-contracts.ts`), counted in SQL. */

const CountRow = Schema.Struct({ place: Schema.String, review: Schema.Number, count: Schema.Number })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(CountRow))

const storageFailure = (cause: { readonly message: string }) =>
  new QuestionStorageFailure({
    message: `the questions that wait for you could not be counted: ${cause.message}`,
    hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
  })

/**
 * The count, over the same rows as `questions.pending`: open, asked of the person behind the caller, not held by an agent
 * that answers it itself. A question another thread shows counts where it is shown (the thread it was passed up to).
 */
export const questionsWaitingImpl = (input: {
  readonly sql: SqlClient.SqlClient
  /** The person a participant acts for: the recipient a question is stored under. */
  readonly recipientOf: (participant: Participant) => string
}) =>
  contribute(questionsWaiting).impl({
    name: 'sqlite',
    strength: 'default',
    run: ({ threadId }) =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const recipient = input.recipientOf(invocation.participant)
        const rows = yield* input.sql`SELECT
              CASE WHEN thread_id = ${threadId} OR relay_thread_id = ${threadId} THEN '' ELSE COALESCE(relay_thread_id, thread_id, '-') END AS place,
              CASE WHEN json_type(question, '$.review') IS NULL THEN 0 ELSE 1 END AS review,
              COUNT(*) AS count
            FROM inbox_questions
            WHERE status = 'open' AND recipient = ${recipient} AND json_type(question, '$.heldBy') IS NULL
            GROUP BY place, review`.pipe(Effect.flatMap(decodeRows), Effect.mapError(storageFailure))

        // Another thread counts only when the caller may read it, as the Questions list shows it.
        const elsewhere = [...new Set(rows.flatMap(row => (row.place === '' || row.place === '-' ? [] : [row.place])))]
        const unreadable = yield* unreadableThreadsOf(elsewhere)
        const readable = new Set(elsewhere.filter(place => !unreadable.has(place)))
        const sum = (where: (place: string) => boolean, review: boolean) =>
          rows.reduce((total, row) => (where(row.place) && row.review === (review ? 1 : 0) ? total + row.count : total), 0)
        // A question asked in no thread (`-`) is found in the Questions list across threads: it counts there, in no thread.
        const isHere = (place: string) => place === ''
        const isElsewhere = (place: string) => place === '-' || readable.has(place)
        const questionsElsewhere = sum(isElsewhere, false)
        const reviewsElsewhere = sum(isElsewhere, true)

        return {
          here: { questions: sum(isHere, false), reviews: sum(isHere, true) },
          elsewhere: {
            questions: questionsElsewhere,
            reviews: reviewsElsewhere,
            total: questionsElsewhere + reviewsElsewhere,
            threads: readable.size,
          },
        }
      }),
  })
