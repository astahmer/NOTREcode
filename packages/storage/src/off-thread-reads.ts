import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { SqlError } from 'effect/sql/SqlError'
import type { Statement } from 'effect/sql/Statement'

/** The read did not end: the reader stopped, was too slow, or could not start. The server's own connection never runs it instead. */
export class OffThreadReadFailed extends Schema.TaggedError<OffThreadReadFailed>()('OffThreadReadFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A parameter or a column that crosses to the reader unchanged. */
export type PlainValue = string | number | null

/** Runs one read on a connection of its own, off this thread. */
export interface RowReader {
  readonly read: (sql: string, params: ReadonlyArray<PlainValue>) => Effect.Effect<ReadonlyArray<object>, OffThreadReadFailed>
}

const readers = new WeakMap<SqlClient.SqlClient, RowReader>()

const isPlain = (value: unknown): value is PlainValue => value === null || typeof value === 'string' || typeof value === 'number'

/**
 * Long reads that do not hold this thread. `node:sqlite` is synchronous, so a read of a second on the one connection stops
 * the whole server for a second. A read asks for this itself; none is moved by a guess.
 */
export class OffThreadReads {
  /** Until the scope closes, reads that ask for it on `sql` go to `reader`. */
  static readonly offer = (sql: SqlClient.SqlClient, reader: RowReader) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        readers.set(sql, reader)
      }),
      () =>
        Effect.sync(() => {
          readers.delete(sql)
        }),
    )

  /**
   * The rows of `statement`, a SELECT of text and number columns. It sees every write committed before it starts. Inside a
   * transaction it stays on the transaction's connection, the only one that sees its writes. Without a reader (it is
   * switched off, a one-shot command, another driver) it runs where every other statement does.
   */
  static readonly rows = <A extends object>(
    sql: SqlClient.SqlClient,
    statement: Statement<A>,
  ): Effect.Effect<ReadonlyArray<object>, SqlError | OffThreadReadFailed> =>
    Effect.gen(function* () {
      const reader = readers.get(sql)
      if (reader === undefined || Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* statement
      const [text, params] = statement.compile()
      if (!params.every(isPlain)) return yield* statement

      return yield* reader.read(text, params)
    })
}
