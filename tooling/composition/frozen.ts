import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * A frozen list: today's offenders of one composition guard, which may only shrink. A list guard freezes the offending
 * keys (`packages/runtime → @notrecode/runs`); a counted guard freezes a number per key (`apps/web/src/main.ts: 4`), and a
 * key may go down but never up.
 */
const FrozenFile = Schema.Struct({
  regenerate: Schema.String,
  offenders: Schema.Union([Schema.Array(Schema.String), Schema.Record(Schema.String, Schema.Number)]),
})

/** What a scan found: each offending key with how many times it offends (1 for a list guard). */
export type Offenders = ReadonlyMap<string, number>

/** A found key the list does not hold (or above its frozen count), and a frozen key that offends less than frozen. */
interface Verdict {
  readonly grown: ReadonlyArray<string>
  readonly stale: ReadonlyArray<string>
}

/** A verdict with the keys behind each line, so `--write` rewrites only the entries the guard reported. */
interface Judgement extends Verdict {
  readonly grownKeys: ReadonlySet<string>
  readonly staleKeys: ReadonlySet<string>
}

/** What a guard judged: its found offenders and the entries its verdict reports grown or stale. */
export interface Reported extends Judgement {
  readonly found: Offenders
}

const compare = (options: { readonly found: Offenders; readonly frozen: Offenders; readonly counted: boolean }): Judgement => {
  const label = (key: string, found: number, frozen: number) => (options.counted ? `${key} (${found}, frozen ${frozen})` : key)
  const grownKeys = new Set<string>()
  const staleKeys = new Set<string>()
  return {
    grown: [...options.found]
      .filter(([key, count]) => {
        if (count <= (options.frozen.get(key) ?? 0)) return false
        grownKeys.add(key)
        return true
      })
      .map(([key, count]) => label(key, count, options.frozen.get(key) ?? 0)),
    stale: [...options.frozen]
      .filter(([key, count]) => {
        if ((options.found.get(key) ?? 0) >= count) return false
        staleKeys.add(key)
        return true
      })
      .map(([key, count]) => label(key, options.found.get(key) ?? 0, count)),
    grownKeys,
    staleKeys,
  }
}

const verdictOf = (options: { readonly found: Offenders; readonly frozen: Offenders; readonly counted: boolean }): Verdict => {
  const compared = compare(options)
  return { grown: compared.grown, stale: compared.stale }
}

/**
 * What `--write` freezes: the frozen list with only the changes the verdict reported and the key order the file already
 * has. A grown key takes its found value (a new offence or a raised cap); a stale key takes its found value when some
 * offence remains and leaves the list when none does. Every other key keeps its committed value, including a count
 * inside the guard's tolerance and its summary rows, so parallel branches do not conflict on a drifting measurement.
 */
const merge = (options: { readonly frozen: Offenders; readonly verdict: Reported }): Offenders => {
  if (options.frozen.size === 0) return new Map([...options.verdict.found].toSorted(([left], [right]) => left.localeCompare(right)))
  const merged = new Map<string, number>()
  for (const [key, count] of options.frozen) {
    if (options.verdict.staleKeys.has(key)) {
      const found = options.verdict.found.get(key)
      if (found !== undefined && found > 0) merged.set(key, found)
      continue
    }
    if (options.verdict.grownKeys.has(key)) {
      merged.set(key, options.verdict.found.get(key) ?? count)
      continue
    }
    merged.set(key, count)
  }
  const added = [...options.verdict.found]
    .filter(([key]) => !options.frozen.has(key) && (options.verdict.grownKeys.has(key) || options.verdict.staleKeys.has(key)))
    .toSorted(([left], [right]) => left.localeCompare(right))
  for (const [key, count] of added) merged.set(key, count)
  return merged
}

/** A guard with no list yet has frozen nothing, so every offender it finds is new. */
const read = Effect.fn('frozen read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const none: Offenders = new Map()
  if (!(yield* fs.exists(file))) return none
  const frozen = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(FrozenFile))))
  const offenders = frozen.offenders

  return Array.isArray(offenders) ? new Map(offenders.map(key => [key, 1] as const)) : new Map(Object.entries(offenders))
})

const write = Effect.fn('frozen write')(function* (options: {
  readonly file: string
  readonly frozen: Offenders
  readonly verdict: Reported
  readonly counted: boolean
  readonly regenerate: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const merged = merge({ frozen: options.frozen, verdict: options.verdict })
  const committed = [...options.frozen]
  const entries = [...merged]
  const unchanged =
    entries.length === committed.length && entries.every(([key, count], index) => committed[index]?.[0] === key && committed[index]?.[1] === count)
  if (unchanged) return merged
  const offenders = options.counted ? Object.fromEntries(merged) : entries.map(([key]) => key)
  yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
  yield* fs.writeFileString(options.file, `${JSON.stringify({ regenerate: options.regenerate, offenders }, null, 2)}\n`)

  return merged
})

/** Reading, judging and rewriting a frozen list. */
export class Frozen {
  static readonly verdict = verdictOf
  static readonly compare = compare
  static readonly merge = merge
  static readonly read = read
  static readonly write = write
}
