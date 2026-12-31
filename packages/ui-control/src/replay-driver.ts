/* oxlint-disable antislop/no-export-bag -- the three functions are the driver's whole surface, and the contract names them (`writeLog`, `readLog`, `replayLog`); grouping them in a class would rename what the README, a CLI and a test call. */
import { Effect, Equal, FileSystem, Path, Schema } from 'effect'
import { UiCaller, UiRefusalCode } from './command.ts'
import { UiCommandOutcome, UiCommandRecord } from './command-log.ts'
import type { UiController } from './controller.ts'
import { UiRevision } from './snapshot.ts'

/**
 * The file-backed half of a replay: `records()` out to a JSONL file, and that file back in as the records a fresh
 * controller is driven with. One record per line, in `seq` order, so a log is a diffable artifact a person can read, a
 * test can commit and two runs can compare line by line.
 *
 * The file is decoded through `UiCommandRecord` rather than trusted: a log a process did not write cannot smuggle a
 * composer's text or a token into a replay, and a spoilt line is reported with its number and the next step.
 */

/** What made a log unreadable or unwritable. Every case says the line and the edit that resolves it. */
export class ReplayLogFailure extends Schema.TaggedError<ReplayLogFailure>()('ReplayLogFailure', {
  location: Schema.String,
  reason: Schema.Literals(['unreadable', 'unwritable', 'malformed', 'out-of-order']),
  /** The 1-based line the failure is on; `null` when the file as a whole could not be read or written. */
  line: Schema.NullOr(Schema.Int),
  message: Schema.String,
  hint: Schema.String,
}) {}

const malformed = (location: string, line: number, message: string, hint: string) =>
  new ReplayLogFailure({ location, reason: 'malformed', line, message, hint })

const recordHint = 'A log holds what `writeLog` wrote: one `UiCommandRecord` per line, numbered from 0, in the order the calls happened.'

/** The record as the contract encodes it, so a log written here reads back in another process, language or machine. */
const encodeRecord = Schema.encodeSync(UiCommandRecord)

/**
 * Write a controller's log to `file` as JSONL, one `UiCommandRecord` per line, creating the directory it lands in. Nothing
 * else goes in the file: a replay of it is the same commands, with the same input, from the same caller.
 */
export const writeLog = (
  file: string,
  records: ReadonlyArray<UiCommandRecord>,
): Effect.Effect<{ readonly path: string; readonly records: number }, ReplayLogFailure, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const lines = records.map(record => JSON.stringify(encodeRecord(record)))
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, lines.length === 0 ? '' : `${lines.join('\n')}\n`)

    return { path: file, records: records.length }
  }).pipe(
    Effect.catchTag(
      'PlatformError',
      error =>
        new ReplayLogFailure({
          location: file,
          reason: 'unwritable',
          line: null,
          message: `could not write the replay log ${file}: ${error.message}`,
          hint: 'Write the log somewhere the process may create files, or point the replay at a folder that exists.',
        }),
    ),
  )

/**
 * Read a log `writeLog` wrote (or a person edited) back into records. Every line decodes through `UiCommandRecord`, which
 * refuses a key the contract does not name, and the records must be numbered from 0 in order: a log with a gap is not one
 * a replay can follow, so it fails with the line instead of replaying a shorter run.
 */
export const readLog = Effect.fn('log read')(function* (
  file: string,
): Effect.fn.Return<ReadonlyArray<UiCommandRecord>, ReplayLogFailure, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(
    Effect.catchTag(
      'PlatformError',
      error =>
        new ReplayLogFailure({
          location: file,
          reason: 'unreadable',
          line: null,
          message: `could not read the replay log ${file}: ${error.message}`,
          hint: 'Write the log first with `writeLog`, and point the replay at the file it wrote.',
        }),
    ),
  )
  const lines = text.split('\n').flatMap((raw, index) => (raw.trim() === '' ? [] : [{ raw, line: index + 1 }]))
  const records = yield* Effect.forEach(
    lines,
    ({ raw, line }) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(UiCommandRecord), { onExcessProperty: 'error' })(raw).pipe(
        Effect.mapError(error => malformed(file, line, `line ${line} is not a UI command record: ${error.message}`, recordHint)),
      ),
    { concurrency: 1 },
  )
  const misplaced = records.findIndex((record, index) => record.seq !== index)
  if (misplaced !== -1)
    yield* new ReplayLogFailure({
      location: file,
      reason: 'out-of-order',
      line: lines[misplaced]?.line ?? misplaced + 1,
      message: `line ${lines[misplaced]?.line ?? misplaced + 1} says seq ${records[misplaced]?.seq} after ${misplaced} records`,
      hint: 'Number every record from 0 in the order the calls happened, or rewrite the file with `writeLog`.',
    })

  return records
})

/**
 * What one call left behind, on either side of a replay: the fields the log and the re-run have to agree on. The revision
 * before it is the frame the caller reached, the one after is where the call left it, so a divergence names both sides of
 * the call that broke first.
 */
const ReplayedCall = Schema.Struct({
  outcome: UiCommandOutcome,
  refused: Schema.optionalKey(UiRefusalCode),
  input: Schema.Json,
  revisionBefore: UiRevision,
  revisionAfter: UiRevision,
})
type ReplayedCall = typeof ReplayedCall.Type

const callShape = (record: UiCommandRecord) => ({
  outcome: record.outcome,
  input: record.input,
  revisionBefore: record.revisionBefore,
  revisionAfter: record.revisionAfter,
})

const callOf = (record: UiCommandRecord): ReplayedCall => (record.refused === undefined ? callShape(record) : { ...callShape(record), refused: record.refused })

/** Where a replay stopped: the log and the re-run agreed on every call, or the first call they did not. */
export const ReplayResult = Schema.Union([
  Schema.Struct({
    _tag: Schema.tag('Matched'),
    /** How many calls the log held, each one reproduced. */
    calls: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
    /** The revision the re-run settled on, which is the one the log ends on. */
    revision: UiRevision,
  }),
  Schema.Struct({
    _tag: Schema.tag('Diverged'),
    seq: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
    id: Schema.String,
    caller: UiCaller,
    expected: ReplayedCall,
    /** What the re-run left instead; `null` when the call left no record of its own. */
    reached: Schema.NullOr(ReplayedCall),
    message: Schema.String,
    hint: Schema.String,
  }),
])
export type ReplayResult = typeof ReplayResult.Type

const divergenceHint =
  'Replay the log on the surface it was recorded from, or re-record it: a divergence means the commands, their input or the frame they start from changed under the log.'

/** The first field the log and the re-run disagree on, in the order a reader checks them, or `null` when they agree. */
const difference = (expected: ReplayedCall, reached: ReplayedCall): string | null => {
  if (!Equal.equals(expected.input, reached.input)) return `the log sent ${JSON.stringify(expected.input)} and the re-run sent ${JSON.stringify(reached.input)}`
  if (expected.outcome !== reached.outcome) return `the log recorded it \`${expected.outcome}\` and the re-run \`${reached.outcome}\``
  if (expected.refused !== reached.refused)
    return `the log refused it with \`${expected.refused ?? 'no code'}\` and the re-run with \`${reached.refused ?? 'no code'}\``
  if (expected.revisionBefore !== reached.revisionBefore)
    return `the log started the call at revision ${expected.revisionBefore} and the re-run at ${reached.revisionBefore}`
  if (expected.revisionAfter !== reached.revisionAfter) return `the log reached revision ${expected.revisionAfter} and the re-run ${reached.revisionAfter}`
  return null
}

interface ReplayOptions {
  readonly controller: UiController
  /** The log `readLog` returned, in `seq` order: every call a replay has to reproduce, refusals included. */
  readonly records: ReadonlyArray<UiCommandRecord>
}

/**
 * Drive a fresh controller with a log and report the first call it does not reproduce.
 *
 * Every record is run with the caller it recorded, so nothing is skipped and nothing gains authority: a refused record has
 * to be refused again with the same code, and a human command an agent was refused replays as that refusal. The frame the
 * re-run settles on is compared with the revision the log ends on, which is what makes "the same script reaches the same
 * surface" a test result rather than a claim.
 */
export const replayLog = Effect.fn('log replay')(function* (options: ReplayOptions): Effect.fn.Return<ReplayResult> {
  const diverged = (expected: UiCommandRecord, reached: ReplayedCall | null, message: string): ReplayResult => ({
    _tag: 'Diverged',
    seq: expected.seq,
    id: expected.id,
    caller: expected.caller,
    expected: callOf(expected),
    reached,
    message,
    hint: divergenceHint,
  })
  for (const expected of options.records) {
    // The refusal a `run` fails with is the record's business, not the driver's: the log every controller appends is
    // what a replay compares, so a controller that refuses without recording one diverges instead of passing.
    yield* options.controller.run(expected.id, expected.input, expected.caller).pipe(Effect.exit)
    const log = yield* options.controller.records()
    const reached = log.length === expected.seq + 1 ? log[expected.seq] : undefined
    if (reached === undefined)
      return diverged(expected, null, `the re-run holds ${log.length} records after seq ${expected.seq}, where the log holds one per call`)
    const message = difference(callOf(expected), callOf(reached))
    if (message !== null) return diverged(expected, callOf(reached), message)
  }
  yield* options.controller.settled()
  const frame = yield* options.controller.snapshot()

  const last = options.records[options.records.length - 1]
  if (last === undefined) return { _tag: 'Matched', calls: 0, revision: frame.revision }
  if (frame.revision !== last.revisionAfter)
    return diverged(
      last,
      { ...callOf(last), revisionAfter: frame.revision },
      `the re-run settled at revision ${frame.revision} where the log ends at ${last.revisionAfter}`,
    )
  return { _tag: 'Matched', calls: options.records.length, revision: frame.revision }
})
