import { Schema } from 'effect'

const FileResult = Schema.Struct({ duration: Schema.Number, failed: Schema.optionalKey(Schema.Boolean) })
/** Vitest's `results.json`: each project's files with how long they took, and whether they failed. */
export const Results = Schema.Struct({
  version: Schema.optionalKey(Schema.Number),
  projects: Schema.Record(Schema.String, Schema.Struct({ files: Schema.Record(Schema.String, FileResult) })),
})
export type Results = typeof Results.Type
