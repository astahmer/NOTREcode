import type { Participant } from '@notrecode/kernel/invocation'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { KeptDraft } from './contracts.ts'
import { storageFailure } from './store.ts'

/**
 * What one person typed in a thread's composer and did not send, one row per person and thread (`draft_kept`). Plain
 * text with a counter, not a CRDT: one person rarely types on two devices at once, and the device that finds its base
 * stale merges by itself (`kept-merge.ts`). Every write names the `seq` it was edited from, in one SQL statement, so two
 * processes on one database never overwrite each other.
 */

/**
 * How long after its last write a kept draft may still lag the field: the words typed in the second before Enter were not
 * kept yet, so the message says more than the draft it empties.
 */
const lagMillis = 10_000

/** The message carries this draft: the same words, or the draft as it was a moment ago. */
const isWordsOf = (draft: KeptDraft, message: string, at: number) => {
  const words = draft.text.trim()
  return words === message.trim() || (at - draft.updatedAt <= lagMillis && message.trim().startsWith(words))
}

/** Whose draft: the caller as its invocation names it, a person of another installation apart from a local one. */
export interface KeptOwner {
  readonly participant: string
  readonly installation: string
}

export const keptOwnerOf = (participant: Participant): KeptOwner => ({ participant: participant.id, installation: participant.installation ?? '' })

const Row = Schema.Struct({
  text: Schema.String,
  seq: KeptDraft.fields.seq,
  write_id: Schema.NullOr(Schema.String),
  emptied: KeptDraft.fields.emptied,
  updated_at: KeptDraft.fields.updatedAt,
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

const keptOf = (thread: string, row: typeof Row.Type | undefined): KeptDraft =>
  row === undefined
    ? { thread, text: '', seq: 0, write: null, emptied: null, updatedAt: 0 }
    : { thread, text: row.text, seq: row.seq, write: row.write_id, emptied: row.emptied, updatedAt: row.updated_at }

export const makeKeptStore = (sql: SqlClient.SqlClient) => {
  const read = Effect.fn('drafts kept read')(function* (owner: KeptOwner, thread: string) {
    const rows = yield* sql`SELECT text, seq, write_id, emptied, updated_at FROM draft_kept
      WHERE participant = ${owner.participant} AND installation = ${owner.installation} AND thread = ${thread}`.pipe(
      Effect.flatMap(decodeRows),
      Effect.mapError(storageFailure),
    )

    return keptOf(thread, rows[0])
  })

  return {
    read,

    /** Writes `text` over the `seq` it was edited from; a draft that moved on since is answered, not overwritten. */
    keep: Effect.fn('drafts kept keep')(function* (input: {
      readonly owner: KeptOwner
      readonly thread: string
      readonly text: string
      readonly base: number
      readonly write: string
      readonly emptied: 'deleted' | 'moved'
      readonly at: number
    }) {
      const current = yield* read(input.owner, input.thread)
      // The answer of an earlier try was lost: that write landed.
      if (current.write === input.write) return { kept: true, changed: false, draft: current }
      if (current.seq !== input.base) return { kept: false, changed: false, draft: current }
      const emptied = input.text === '' ? input.emptied : null
      const written = yield* sql`INSERT INTO draft_kept (participant, installation, thread, text, seq, write_id, emptied, updated_at)
        VALUES (${input.owner.participant}, ${input.owner.installation}, ${input.thread}, ${input.text}, ${input.base + 1}, ${input.write}, ${emptied}, ${input.at})
        ON CONFLICT (participant, installation, thread) DO UPDATE SET
          text = excluded.text, seq = excluded.seq, write_id = excluded.write_id, emptied = excluded.emptied, updated_at = excluded.updated_at
        WHERE draft_kept.seq = ${input.base}
        RETURNING text, seq, write_id, emptied, updated_at`.pipe(Effect.flatMap(decodeRows), Effect.mapError(storageFailure))
      const row = written[0]
      // Another process wrote between the read and this statement.
      if (row === undefined) return { kept: false, changed: false, draft: yield* read(input.owner, input.thread) }

      return { kept: true, changed: true, draft: keptOf(input.thread, row) }
    }),

    /**
     * Empties the draft its owner just sent, and only when it holds the words sent: a queued message leaves minutes after
     * it was typed, and must not take what the person typed since. Answers the emptied draft, or nothing when it was kept.
     */
    sent: Effect.fn('drafts kept sent')(function* (input: { readonly owner: KeptOwner; readonly thread: string; readonly text: string; readonly at: number }) {
      const current = yield* read(input.owner, input.thread)
      if (current.text.trim() === '' || !isWordsOf(current, input.text, input.at)) return undefined
      const cleared = yield* sql`UPDATE draft_kept SET text = '', seq = seq + 1, write_id = NULL, emptied = 'sent', updated_at = ${input.at}
        WHERE participant = ${input.owner.participant} AND installation = ${input.owner.installation} AND thread = ${input.thread} AND seq = ${current.seq}
        RETURNING text, seq, write_id, emptied, updated_at`.pipe(Effect.flatMap(decodeRows), Effect.mapError(storageFailure))
      const row = cleared[0]

      return row === undefined ? undefined : keptOf(input.thread, row)
    }),
  }
}

export type KeptStore = ReturnType<typeof makeKeptStore>
