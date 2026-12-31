import { Effect, Option, Schema } from 'effect'
import { Archive, replayFormatVersion, ReplayFooter, ReplayLine, ReplayManifest, type ReplayRecord } from './records.ts'

/**
 * The canonical NDJSON codec: one JSON object per line, keys in the order the encoder emits, no whitespace. Two runs of
 * the same records produce the same bytes, so a fixture's digest means something. Reading is strict: the first line is
 * the manifest, the last is the footer, sequence numbers are contiguous from 0, and anything else fails with a typed
 * error naming the line -- an archive is data, and a truncated or reordered one must never be silently half-played.
 */

export class ReplayMalformed extends Schema.TaggedError<ReplayMalformed>()('ReplayMalformed', {
  line: Schema.Int,
  reason: Schema.String,
  hint: Schema.String,
}) {}

export class ReplayUnsupported extends Schema.TaggedError<ReplayUnsupported>()('ReplayUnsupported', {
  field: Schema.String,
  value: Schema.String,
  hint: Schema.String,
}) {}

const encodeLine = Schema.encodeSync(ReplayLine)

/**
 * One validated line as JSON, without its newline (a writer adds the terminator, a test can build a file by hand), and
 * the whole archive as NDJSON for a reader, a fixture or a digest.
 */
const encodeLineJson = (line: ReplayLine): string => JSON.stringify(encodeLine(line))

const malformed = (line: number, reason: string) =>
  new ReplayMalformed({
    line,
    reason,
    hint: `Line ${line + 1} of the recording is not a .notrereplay v1 line: re-export it from the recording session, or pick another file.`,
  })

/** A line before it is decoded: any JSON value, so version fields are read before a literal rejects them. */
const JsonValue = Schema.Unknown
const JsonObject = Schema.Record(Schema.String, JsonValue)
/** What a version refusal can name: the raw field, or the absence of a field. */
const VersionValue = Schema.Union([JsonValue, Schema.Undefined])

const shownVersion = (value: typeof VersionValue.Type): string => (value === undefined ? 'missing' : JSON.stringify(value))

const unsupportedMajor = (value: typeof VersionValue.Type) =>
  new ReplayUnsupported({
    field: 'formatVersion',
    value: shownVersion(value),
    hint: 'This .notrereplay was written by another major version: open it with the app version that recorded it, or re-record it.',
  })

const unsupportedRecordVersion = (value: typeof VersionValue.Type) =>
  new ReplayUnsupported({
    field: 'recordVersion',
    value: shownVersion(value),
    hint: 'This .notrereplay uses a newer record schema: update the app that plays it, then retry.',
  })

const emptyArchive = () =>
  new ReplayMalformed({
    line: 0,
    reason: 'the recording has no lines',
    hint: 'The file holds no replay: record a session and export it, then open the exported file.',
  })

const missingFooter = () =>
  new ReplayMalformed({
    line: 1,
    reason: 'the recording has no footer, so it was truncated or never finished',
    hint: 'Re-export the recording after stopping it, or treat this file as an incomplete capture and re-record.',
  })

const decodeLine = Schema.decodeUnknownEffect(ReplayLine)

const parseLine = (text: string, line: number) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(JsonValue))(text).pipe(Effect.mapError(() => malformed(line, 'the line is not JSON')))

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(JsonObject))

const versionOf = (line: string, field: 'formatVersion' | 'recordVersion') => {
  const parsed = decodeJsonObject(line)
  return Option.getOrUndefined(Option.map(parsed, object => object[field]))
}

const decodeLineAt = (text: string, line: number) =>
  parseLine(text, line).pipe(
    Effect.flatMap(raw => decodeLine(raw).pipe(Effect.mapError(() => malformed(line, 'the line does not match the v1 record schema')))),
  )

/** The lines an archive must have, in order: one manifest first, one footer last, nothing but records between. */
const archiveShape = Effect.fn('archive shape')(function* (archive: ReadonlyArray<ReplayLine>) {
  const [first] = archive
  const last = archive[archive.length - 1]
  if (first === undefined) return yield* emptyArchive()
  if (first.kind !== 'manifest') return yield* malformed(0, 'the first line is not a manifest')
  if (last === undefined || last.kind !== 'footer') return yield* missingFooter()
  const duplicate = archive.findIndex((line, index) => index > 0 && line.kind === 'manifest')
  if (duplicate > 0) return yield* malformed(duplicate, 'a second manifest line appears before the end')
  const strayFooter = archive.findIndex((line, index) => index < archive.length - 1 && line.kind === 'footer')
  if (strayFooter > 0) return yield* malformed(strayFooter, 'a footer appears before the last line')

  return { first, last }
})

const contiguousSequences = Effect.fn('contiguous sequences')(function* (records: ReadonlyArray<ReplayRecord>) {
  for (const [index, record] of records.entries()) {
    if (record.seq === index) continue
    return yield* malformed(index + 1, `record ${index} carries seq ${record.seq}: sequences must start at 0 and stay contiguous`)
  }

  return records
})

/** Versions are checked on the raw manifest, before the literal decoder would report them as a schema mismatch. */
const supportedVersions = Effect.fn('supported versions')(function* (firstLine: string) {
  const major = versionOf(firstLine, 'formatVersion')
  if (major !== replayFormatVersion) return yield* unsupportedMajor(major)
  const records = versionOf(firstLine, 'recordVersion')
  if (records !== 1) return yield* unsupportedRecordVersion(records)
})

export const Codec = {
  encodeLine: encodeLineJson,
  encodeManifest: (manifest: ReplayManifest): string => encodeLineJson(manifest),
  encodeRecord: (record: ReplayRecord): string => encodeLineJson(record),
  encodeFooter: (footer: ReplayFooter): string => encodeLineJson(footer),
  encodeArchive: (archive: ReadonlyArray<ReplayLine>): string => `${archive.map(encodeLineJson).join('\n')}\n`,
  /**
   * Reads an archive from NDJSON text. Fails with `ReplayUnsupported` for a major or record version this build does not
   * implement, and `ReplayMalformed` for anything that is not a whole, ordered, contiguous v1 archive.
   */
  decodeArchive: (source: string): Effect.Effect<ReadonlyArray<ReplayLine>, ReplayUnsupported | ReplayMalformed> =>
    Effect.gen(function* () {
      // A trailing newline terminates the last line; an empty line anywhere else is a hole in the file.
      const lines = source.endsWith('\n') ? source.slice(0, -1).split('\n') : source.split('\n')
      if (lines.length === 1 && lines[0] === '') return yield* emptyArchive()
      const firstLine = lines[0] ?? ''
      const firstRaw = yield* parseLine(firstLine, 0)
      if (Schema.is(JsonObject)(firstRaw) && firstRaw.kind !== 'manifest') return yield* malformed(0, 'the first line is not a manifest')
      if (!Schema.is(JsonObject)(firstRaw)) return yield* malformed(0, 'the first line is not a manifest')
      yield* supportedVersions(firstLine)
      const archive = yield* Effect.forEach(lines, (text, line) => decodeLineAt(text, line))
      yield* archiveShape(archive)
      yield* contiguousSequences(Archive.recordsOf(archive))

      return archive
    }),
}
