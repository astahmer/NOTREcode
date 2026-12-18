import { Schema } from 'effect'

/**
 * What a bounded test gate runs (one-landing-path P16, the lander's TypeScript port). A file recorded over the per-file
 * cap goes to main-check; the floor (the line's own test files and the tree guards) always runs; the shortest of the rest
 * fill the recorded-seconds budget, at most `maxFiles` of them. A file the record does not name costs `unknownCost`, and a
 * record that names nothing runs the floor alone (2026-12-13: costing every file 0 s let ~900 through, a 25-min gate).
 */

const Results = Schema.Struct({
  projects: Schema.Struct({ unit: Schema.Struct({ files: Schema.Record(Schema.String, Schema.Struct({ duration: Schema.optional(Schema.Number) })) }) }),
})
const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(Results))

/** Recorded milliseconds per test file, from the test map's `results.json`; an unreadable record names nothing. */
const durationsOf = (text: string): ReadonlyMap<string, number> => {
  const results = decodeResults(text)
  if (results._tag === 'None') return new Map()

  return new Map(
    Object.entries(results.value.projects.unit.files).flatMap(([file, entry]) => (entry.duration === undefined ? [] : [[file, entry.duration] as const])),
  )
}

const secondsOf = (durations: ReadonlyMap<string, number>, file: string) => (durations.get(file) ?? 0) / 1000

const dropSlow = (input: { readonly durations: ReadonlyMap<string, number>; readonly maxSeconds: number; readonly files: ReadonlyArray<string> }) => {
  const slow = new Set(input.files.filter(file => secondsOf(input.durations, file) > input.maxSeconds))

  return {
    kept: input.files.filter(file => !slow.has(file)),
    slow: [...slow].map(file => `${file} ${Math.round(secondsOf(input.durations, file))}`),
  }
}

const full = (input: {
  readonly durations: ReadonlyMap<string, number>
  readonly budgetSeconds: number
  readonly maxFiles: number
  readonly overheadSeconds: number
  readonly unknownCost: number
  readonly always: ReadonlyArray<string>
  readonly slow: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
}) => {
  const always = new Set(input.always)
  const hasRecord = input.durations.size > 0
  const recorded = (file: string) => input.durations.has(file)
  const seconds = (file: string) => secondsOf(input.durations, file)
  const cost = (file: string) => (recorded(file) ? seconds(file) : hasRecord ? input.unknownCost : input.budgetSeconds + 1) + input.overheadSeconds
  const rest = input.files.filter(file => !always.has(file)).toSorted((a, b) => seconds(a) - seconds(b) || a.localeCompare(b))
  const kept = input.files.filter(file => always.has(file))
  const deferred = input.slow.map(row => row.split(' ')[0] ?? row)
  let spent = 0
  let loose = 0
  for (const file of rest) {
    if ((input.maxFiles > 0 && loose >= input.maxFiles) || spent + cost(file) > input.budgetSeconds) {
      deferred.push(file)
      continue
    }
    kept.push(file)
    spent += cost(file)
    loose++
  }
  const unrecorded = rest.filter(file => !recorded(file)).length

  return {
    kept: kept.toSorted(),
    deferred: deferred.map(file => `${file} ${Math.round(recorded(file) ? seconds(file) : input.unknownCost)}`),
    unknown: !hasRecord ? 'no-record' : unrecorded > 0 ? String(unrecorded) : undefined,
  }
}

const fullNote = (input: {
  readonly deferred: ReadonlyArray<string>
  readonly unknown: string | undefined
  readonly unknownCost: number
  readonly budgetSeconds: string
}) => {
  const unknown =
    input.unknown === undefined
      ? ''
      : input.unknown === 'no-record'
        ? "; no recorded seconds on this host: only the line's test files and the tree guards ran"
        : `; ${input.unknown} unrecorded, costed at ${input.unknownCost}s`
  if (input.deferred.length === 0) return unknown
  const total = input.deferred.reduce((sum, row) => sum + (Number.parseInt(row.split(' ')[1] ?? '', 10) || 0), 0)

  return `; untested ${input.deferred.length} (${total}s recorded) to main-check over the ${input.budgetSeconds}s full budget${unknown}`
}

const floorSplit = (input: { readonly always: ReadonlyArray<string>; readonly files: ReadonlyArray<string> }) => {
  const always = new Set(input.always.filter(file => file !== ''))

  return { floor: input.files.filter(file => always.has(file)), extra: input.files.filter(file => !always.has(file)) }
}

export const LanderBudget = { durationsOf, dropSlow, full, fullNote, floorSplit }
