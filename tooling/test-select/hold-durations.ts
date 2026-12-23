import { Record, Schema } from 'effect'

const FileResult = Schema.Struct({ duration: Schema.Number, failed: Schema.optionalKey(Schema.Boolean) })
/** Vitest's `results.json`: each project's files with how long they took, and whether they failed. */
export const Results = Schema.Struct({
  version: Schema.optionalKey(Schema.Number),
  projects: Schema.Record(Schema.String, Schema.Struct({ files: Schema.Record(Schema.String, FileResult) })),
})
export type Results = typeof Results.Type

/** The most a known file's recorded duration grows in one full run: a file five times slower is priced right after eight. */
const HELD_GROWTH = 1.25
/** A duration up to this many ms is never held back: 1.25 times nothing would stay nothing. */
const HELD_FLOOR = 100
/** Measured over this many times the old total for the same files, the host was busy, not the tests slower. */
const OVERLOADED = 1.5

/**
 * The fresh results with each duration held to `HELD_GROWTH` times the one in `old`, and one line that says what was
 * held. A file `old` lacks keeps its fresh time. A failed file never lowers its time: one that dies at import would
 * record nothing and need many runs to climb back. The failed flags are the fresh run's.
 */
export const holdDurations = (input: { readonly fresh: Results; readonly old: Results }) => {
  const total = { before: 0, measured: 0, kept: 0, held: 0 }
  const projects = Record.map(input.fresh.projects, (project, name) => ({
    files: Record.map(project.files, (row, file) => {
      const known = input.old.projects[name]?.files[file]?.duration
      if (known === undefined) return row
      const most = Math.max(HELD_FLOOR, HELD_GROWTH * known)
      const duration = Math.min(row.failed === true ? Math.max(row.duration, known) : row.duration, most)
      total.before += known
      total.measured += row.duration
      total.kept += duration
      if (row.duration > most) total.held += 1
      return { ...row, duration }
    }),
  }))
  const seconds = (ms: number) => String(Math.round(ms / 1000))
  const busy = total.measured > OVERLOADED * total.before ? '; the host was overloaded, so these times are not the tests getting slower' : ''
  const line = `durations of the files known before: ${seconds(total.before)} s before, ${seconds(total.measured)} s measured, ${seconds(total.kept)} s kept, ${String(total.held)} file(s) held back${busy}`
  return { results: { ...input.fresh, projects }, line }
}
