import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * Whether one council round counts (`ask-council`, `replicate-best` §5, `blind-council`). Every rule here is a failure
 * a past round paid for (.agents/skills/ask-council/SKILL.md): a text-only Flash seat scoring 9 on a
 * description, a reference sent as a link, Codex reading no prompt because the images came first, empty answers read as
 * agreement, a "council" of two Flash accounts. The checker reads the round's files and refuses; it runs no seat.
 */

const Seat = Schema.Struct({
  name: Schema.String,
  /** The provider family (claude, codex, opencode, mistral…): two accounts of one provider are one voice. */
  provider: Schema.String,
  /** The exact model the seat ran, kept with an archived round so a later reader knows which voice said what. */
  model: Schema.optionalKey(Schema.String),
  /** The pictures this seat was given, relative to the round folder. Required for a visual round. */
  images: Schema.Array(Schema.String),
  /** The seat's verbatim answer, relative to the round folder. */
  answer: Schema.String,
})

const Round = Schema.Struct({
  kind: Schema.Literals(['visual', 'decision', 'blind']),
  seats: Schema.Array(Seat),
})
type Round = typeof Round.Type

interface SeatResult {
  readonly name: string
  readonly provider: string
  readonly score: number | undefined
  readonly valid: boolean
}

interface Verdict {
  readonly refusals: ReadonlyArray<string>
  readonly seats: ReadonlyArray<SeatResult>
  /** The median of the valid seats' scores, or undefined when none scored. */
  readonly median: number | undefined
}

/** An answer under this many bytes is a preamble or nothing (blind answers are long reads of a whole repository). */
const minimumBytes = { visual: 200, decision: 200, blind: 1500 } as const

const imageSignatures: ReadonlyArray<ReadonlyArray<number>> = [
  [0x89, 0x50, 0x4e, 0x47],
  [0xff, 0xd8, 0xff],
  [0x47, 0x49, 0x46, 0x38],
]
const isWebp = (bytes: Uint8Array) =>
  bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP'
const isImage = (bytes: Uint8Array) => isWebp(bytes) || imageSignatures.some(signature => signature.every((byte, index) => bytes[index] === byte))

const lastNumber = (text: string, pattern: RegExp) => {
  const found = [...text.matchAll(pattern)].at(-1)?.[1]
  return found === undefined ? undefined : Number(found)
}

/** A seat's score of our side: its `MEDIAN <n>` line, else its last `overall <n>`, else its last `<n>/10`. */
const scoreOf = (text: string): number | undefined =>
  lastNumber(text, /MEDIAN\s+(\d+(?:\.\d+)?)/gu) ??
  lastNumber(text, /overall\s*[=:]?\s*(\d+(?:\.\d+)?)/giu) ??
  lastNumber(text, /(\d+(?:\.\d+)?)\s*\*{0,2}\s*\/\s*10/gu)

const median = (values: ReadonlyArray<number>) => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const check = Effect.fn('council round check')(function* (root: string, round: Round) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const refusals: Array<string> = []
  const seats: Array<SeatResult> = []
  for (const seat of round.seats) {
    const before = refusals.length
    if (round.kind === 'visual' && seat.images.length === 0) refusals.push(`${seat.name}: no picture attached; a visual seat that sees no pixels does not vote`)
    for (const image of seat.images) {
      if (/^https?:\/\//u.test(image)) {
        refusals.push(`${seat.name}: ${image} is a link; attach the picture itself`)
        continue
      }
      const file = path.join(root, image)
      if (!(yield* fs.exists(file))) {
        refusals.push(`${seat.name}: ${image} does not exist`)
        continue
      }
      if (!isImage(yield* fs.readFile(file))) refusals.push(`${seat.name}: ${image} is not a PNG, JPEG, WebP or GIF picture`)
    }
    const answerFile = path.join(root, seat.answer)
    const text = (yield* fs.exists(answerFile)) ? yield* fs.readFileString(answerFile) : undefined
    if (text === undefined) refusals.push(`${seat.name}: ${seat.answer} does not exist`)
    else if (new TextEncoder().encode(text).length < minimumBytes[round.kind])
      refusals.push(
        `${seat.name}: ${seat.answer} is ${new TextEncoder().encode(text).length} bytes, a preamble or nothing: retry the seat once, then record it as failed`,
      )
    const valid = refusals.length === before
    seats.push({ name: seat.name, provider: seat.provider, score: valid && text !== undefined ? scoreOf(text) : undefined, valid })
  }

  const answered = seats.filter(seat => seat.valid)
  const providers = [...new Set(answered.map(seat => seat.provider))]
  if (providers.length === 1) refusals.push(`only one provider (${providers[0]}) answered: a council needs at least two`)
  if (round.kind === 'visual' && !answered.some(seat => seat.provider === 'claude'))
    refusals.push('no Claude Opus seat answered: every visual council has one (helper rule 29)')
  return {
    refusals,
    seats,
    median: median(answered.flatMap(seat => (seat.score === undefined ? [] : [seat.score]))),
  } satisfies Verdict
})

/**
 * Prompts, answers and captures are what a later round or the owner re-reads; the system temp dir is wiped on reboot and
 * by cleanups (owner, 2026-12-18). The round lives in the repository's ignored `.tmp/<topic>/<date>/`; only the seats run
 * from an empty folder outside the repository.
 */
const placementRefusal = (input: { readonly root: string; readonly tempRoots: ReadonlyArray<string> }): string | undefined =>
  input.tempRoots.some(temp => input.root === temp || input.root.startsWith(`${temp}/`))
    ? `${input.root} is under the system temp dir: move the round to the repository's .tmp/<topic>/<date>/`
    : undefined

export const CouncilRound = { check, scoreOf, placementRefusal, Round } as const
