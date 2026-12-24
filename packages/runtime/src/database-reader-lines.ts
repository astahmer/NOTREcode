import type { ChildEntry } from '@notrecode/host/own-child'
import { Schema } from 'effect'

/** The reader's source file, and the hidden command a bundle or a binary re-enters it with. */
export const databaseReaderEntry: ChildEntry = { file: 'database-reader-main.ts', hidden: '__database-reader' }

/** One read, a line on the reader's stdin. */
export const ReadRequest = Schema.Struct({ sql: Schema.String, params: Schema.Array(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))) })
export type ReadRequest = typeof ReadRequest.Type

/** A line on its stdout: `ready` once the file is open, then one answer per read, in order. */
export const ReaderLine = Schema.Union([
  Schema.Struct({ ready: Schema.Literal(true) }),
  Schema.Struct({ rows: Schema.Array(Schema.ObjectKeyword) }),
  Schema.Struct({ refused: Schema.String }),
])
export type ReaderLine = typeof ReaderLine.Type
