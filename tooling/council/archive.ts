import { Effect, FileSystem, Path, Schema } from 'effect'
import { CouncilRound } from './round.ts'

/**
 * Councils kept under the private installation home (`<home>/councils/<council>/round-<n>`), never the public
 * repository. A round is kept even when refused, so a failed seat counts against its record. Seat stats score round 1
 * only: later rounds see the other answers and anchor on them.
 */

const Fate = Schema.Literals(['open', 'adopted', 'rejected', 'deferred'])

const Finding = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  /** The seats that raised it; one seat means the finding was unique to it. */
  seats: Schema.Array(Schema.String),
  fate: Fate,
  /** The revision that carried an adopted finding out. */
  revision: Schema.optionalKey(Schema.String),
})
type Finding = typeof Finding.Type

const ArchivedRound = Schema.Struct({
  ...CouncilRound.Round.fields,
  question: Schema.optionalKey(Schema.String),
  findings: Schema.optionalKey(Schema.Array(Finding)),
})
type ArchivedRound = typeof ArchivedRound.Type

const SeatResult = Schema.Struct({
  name: Schema.String,
  provider: Schema.String,
  score: Schema.optionalKey(Schema.Number),
  valid: Schema.Boolean,
})

const Kept = Schema.Struct({
  council: Schema.String,
  round: Schema.Number,
  at: Schema.Number,
  refusals: Schema.Array(Schema.String),
  seats: Schema.Array(SeatResult),
  median: Schema.optionalKey(Schema.Number),
})

class CouncilArchiveRefused extends Schema.TaggedError<CouncilArchiveRefused>()('CouncilArchiveRefused', { message: Schema.String }) {}

const decodeRound = Schema.decodeUnknownEffect(Schema.fromJsonString(ArchivedRound))
const decodeKept = Schema.decodeUnknownEffect(Schema.fromJsonString(Kept))

const median = (values: ReadonlyArray<number>) => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const privateDirectory = Effect.fn('council archive private directory')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
  yield* fs.chmod(directory, 0o700)
})

const roundNumbers = Effect.fn('council archive round numbers')(function* (councilDirectory: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(councilDirectory))) return []

  return (yield* fs.readDirectory(councilDirectory))
    .flatMap(entry => {
      const found = /^round-(\d+)$/u.exec(entry)?.[1]
      return found === undefined ? [] : [Number(found)]
    })
    .sort((left, right) => left - right)
})

interface StoredRound {
  readonly directory: string
  readonly round: ArchivedRound
  readonly kept: typeof Kept.Type
}

const readCouncil = Effect.fn('council archive read council')(function* (input: { readonly home: string; readonly council: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const councilDirectory = path.join(input.home, 'councils', input.council)
  const rounds: Array<StoredRound> = []
  for (const number of yield* roundNumbers(councilDirectory)) {
    const directory = path.join(councilDirectory, `round-${number}`)
    rounds.push({
      directory,
      round: yield* decodeRound(yield* fs.readFileString(path.join(directory, 'round.json'))),
      kept: yield* decodeKept(yield* fs.readFileString(path.join(directory, 'verdict.json'))),
    })
  }

  return rounds
})

const councilNames = Effect.fn('council archive council names')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const councils = path.join(home, 'councils')
  if (!(yield* fs.exists(councils))) return []

  return [...(yield* fs.readDirectory(councils))].sort()
})

/** A council's findings, each as its newest round states it, in the order they were first raised. */
const findingsOf = (rounds: ReadonlyArray<StoredRound>) => {
  const byId = new Map<string, Finding>()
  for (const stored of rounds) for (const finding of stored.round.findings ?? []) byId.set(finding.id, finding)
  return [...byId.values()]
}

const questionOf = (rounds: ReadonlyArray<StoredRound>) => rounds.findLast(stored => stored.round.question !== undefined)?.round.question ?? ''

const record = Effect.fn('council archive record')(function* (input: {
  readonly home: string
  readonly folder: string
  readonly council: string
  readonly now: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(input.council))
    return yield* new CouncilArchiveRefused({ message: `${input.council} is not a council name: use lowercase words joined by dashes` })
  const round = yield* decodeRound(yield* fs.readFileString(path.join(input.folder, 'round.json')))
  const seated = new Set(round.seats.map(seat => seat.name))
  for (const finding of round.findings ?? [])
    for (const seat of finding.seats)
      if (!seated.has(seat)) return yield* new CouncilArchiveRefused({ message: `finding ${finding.id} names ${seat}, who did not sit in this round` })
  const verdict = yield* CouncilRound.check(input.folder, round)

  const councils = path.join(input.home, 'councils')
  yield* privateDirectory(councils)
  const councilDirectory = path.join(councils, input.council)
  yield* privateDirectory(councilDirectory)
  const number = ((yield* roundNumbers(councilDirectory)).at(-1) ?? 0) + 1
  const directory = path.join(councilDirectory, `round-${number}`)
  yield* fs.copy(input.folder, directory)
  yield* fs.chmod(directory, 0o700)
  const kept: typeof Kept.Type = {
    council: input.council,
    round: number,
    at: input.now,
    refusals: verdict.refusals,
    seats: verdict.seats.map(seat => ({
      name: seat.name,
      provider: seat.provider,
      valid: seat.valid,
      ...(seat.score === undefined ? {} : { score: seat.score }),
    })),
    ...(verdict.median === undefined ? {} : { median: verdict.median }),
  }
  yield* fs.writeFileString(path.join(directory, 'verdict.json'), `${JSON.stringify(kept, null, 2)}\n`)

  return { round: number, directory, verdict }
})

const list = Effect.fn('council archive list')(function* (input: { readonly home: string }) {
  const rows: Array<{ readonly council: string; readonly question: string; readonly rounds: number; readonly at: number }> = []
  for (const council of yield* councilNames(input.home)) {
    const rounds = yield* readCouncil({ home: input.home, council })
    const newest = rounds.at(-1)
    if (newest !== undefined) rows.push({ council, question: questionOf(rounds), rounds: rounds.length, at: newest.kept.at })
  }

  return rows.sort((left, right) => right.at - left.at)
})

const recall = Effect.fn('council archive recall')(function* (input: { readonly home: string; readonly words: ReadonlyArray<string> }) {
  const words = input.words.map(word => word.toLowerCase())
  const hits: Array<{ readonly council: string; readonly question: string; readonly rounds: number; readonly findings: ReadonlyArray<Finding> }> = []
  for (const row of yield* list({ home: input.home })) {
    const rounds = yield* readCouncil({ home: input.home, council: row.council })
    const text = [row.council, row.question, ...findingsOf(rounds).map(finding => finding.text)].join('\n').toLowerCase()
    if (words.every(word => text.includes(word)))
      hits.push({ council: row.council, question: row.question, rounds: rounds.length, findings: findingsOf(rounds) })
  }

  return hits
})

const resolve = Effect.fn('council archive resolve')(function* (input: {
  readonly home: string
  readonly council: string
  readonly finding: string
  readonly fate: typeof Fate.Type
  readonly revision?: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const holder = (yield* readCouncil({ home: input.home, council: input.council })).findLast(stored =>
    (stored.round.findings ?? []).some(finding => finding.id === input.finding),
  )
  if (holder === undefined) return yield* new CouncilArchiveRefused({ message: `${input.council} has no finding ${input.finding}` })
  const findings = (holder.round.findings ?? []).map(finding =>
    finding.id === input.finding
      ? { id: finding.id, text: finding.text, seats: finding.seats, fate: input.fate, ...(input.revision === undefined ? {} : { revision: input.revision }) }
      : finding,
  )
  yield* fs.writeFileString(path.join(holder.directory, 'round.json'), `${JSON.stringify({ ...holder.round, findings }, null, 2)}\n`)
})

const stats = Effect.fn('council archive stats')(function* (input: { readonly home: string }) {
  const seats = new Map<
    string,
    { provider: string; rounds: number; failed: number; scores: Array<number>; findings: number; unique: number; uniqueAdopted: number }
  >()
  const seatOf = (name: string, provider: string) => {
    const known = seats.get(name)
    if (known !== undefined) return known
    const fresh = { provider, rounds: 0, failed: 0, scores: [], findings: 0, unique: 0, uniqueAdopted: 0 }
    seats.set(name, fresh)
    return fresh
  }
  for (const council of yield* councilNames(input.home)) {
    const rounds = yield* readCouncil({ home: input.home, council })
    for (const stored of rounds)
      for (const seat of stored.kept.seats) {
        const row = seatOf(seat.name, seat.provider)
        row.rounds += 1
        if (!seat.valid) row.failed += 1
        if (stored.kept.round === 1 && seat.score !== undefined) row.scores.push(seat.score)
      }
    for (const finding of findingsOf(rounds))
      for (const name of finding.seats) {
        const row = seats.get(name)
        if (row === undefined) continue
        row.findings += 1
        if (finding.seats.length === 1) {
          row.unique += 1
          if (finding.fate === 'adopted') row.uniqueAdopted += 1
        }
      }
  }

  return [...seats.entries()].map(([seat, row]) => ({
    seat,
    provider: row.provider,
    rounds: row.rounds,
    failed: row.failed,
    medianScore: median(row.scores),
    findings: row.findings,
    unique: row.unique,
    uniqueAdopted: row.uniqueAdopted,
  }))
})

export const CouncilArchive = { record, list, recall, resolve, stats, Fate } as const
