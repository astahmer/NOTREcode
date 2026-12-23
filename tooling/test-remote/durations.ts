import { Record, Schema } from 'effect'

const vitestResults = Schema.Struct({
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.Number })),
    }),
  ),
})

/** Recorded seconds per test file, keyed by checkout-relative path. */
export type FileDurations = Readonly<Record<string, number>>

/** Durations in SECONDS per test file, from a Vitest results.json. Unreadable input is empty. */
export const parseDurations = (input: { readonly text: string; readonly project: string }): FileDurations => {
  const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(vitestResults))(input.text)
  if (decoded._tag === 'Failure') return {}

  return Record.map(decoded.success.projects[input.project]?.files ?? {}, entry => entry.duration / 1000)
}
