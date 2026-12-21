// oxlint-disable-next-line no-restricted-imports -- zstd: the Web `CompressionStream` has no zstd format, while Node and Bun both ship it in zlib; segments are local files, never written in a worker.
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { Effect, FileSystem, Path, Random, Schema } from 'effect'

/** A segment that does not read back as written: missing, truncated, or not the rows its ledger row describes. */
// audit-justified error-hint: `message` names the segment file and what differs from its ledger row; no command repairs a damaged segment
class ColdSegmentInvalid extends Schema.TaggedError<ColdSegmentInvalid>()('ColdSegmentInvalid', {
  file: Schema.String,
  message: Schema.String,
}) {}

/** One written segment, as its owner records it in its ledger: enough to find it and to prove it later. */
export interface ColdSegment {
  readonly file: string
  readonly rows: number
  readonly sha256: string
  readonly bytes: number
}

const compressionLevel = 12

const digest = (text: string) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    hash => Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join(''),
  )

const invalid = (file: string, message: string) => new ColdSegmentInvalid({ file, message })

/** Reads a segment back and returns its lines, refusing one whose checksum or row count differs from its ledger row. */
export const readColdSegment = Effect.fn('cold segment read')(function* (segment: Pick<ColdSegment, 'file' | 'rows' | 'sha256'>) {
  const fs = yield* FileSystem.FileSystem
  const compressed = yield* fs.readFile(segment.file).pipe(Effect.mapError(error => invalid(segment.file, error.message)))
  const text = yield* Effect.try({
    try: () => zstdDecompressSync(compressed).toString('utf8'),
    catch: error => invalid(segment.file, `not a zstd segment: ${String(error)}`),
  })
  if ((yield* digest(text)) !== segment.sha256) return yield* invalid(segment.file, 'checksum differs from the ledger')
  const lines = text === '' ? [] : text.slice(0, -1).split('\n')
  if (lines.length !== segment.rows) return yield* invalid(segment.file, `${lines.length} rows, the ledger says ${segment.rows}`)

  return lines
})

/**
 * Writes `lines` (one JSON row each) as a zstd segment under `directory`, named `<name>-<sha>.jsonl.zst` so the same rows
 * always land in the same file. The bytes are fsynced before the rename and the directory after it, then the segment is
 * read back and checked: a caller deletes the archived rows only after this succeeds.
 */
export const writeColdSegment = Effect.fn('cold segment write')(function* (options: {
  readonly directory: string
  readonly name: string
  readonly lines: ReadonlyArray<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = options.lines.map(line => `${line}\n`).join('')
  const sha256 = yield* digest(text)
  const file = path.join(options.directory, `${options.name}-${sha256.slice(0, 16)}.jsonl.zst`)
  const compressed = zstdCompressSync(text, { params: { [constants.ZSTD_c_compressionLevel]: compressionLevel } })
  // Two passes over the same rows stage side by side; the rename of either leaves the same file.
  const staged = `${file}.${yield* Random.nextIntBetween(0, 2 ** 31)}.partial`
  const unwritten = (error: { readonly message: string }) => invalid(file, `could not write: ${error.message}`)
  yield* fs.makeDirectory(options.directory, { recursive: true }).pipe(Effect.mapError(unwritten))
  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(staged, { flag: 'w', mode: 0o600 })
      yield* handle.writeAll(compressed)
      yield* handle.sync
    }),
  ).pipe(Effect.mapError(unwritten))
  yield* fs.rename(staged, file).pipe(Effect.mapError(unwritten))
  yield* Effect.scoped(Effect.flatMap(fs.open(options.directory, { flag: 'r' }), handle => handle.sync)).pipe(Effect.mapError(unwritten))
  const segment: ColdSegment = { file, rows: options.lines.length, sha256, bytes: compressed.byteLength }
  yield* readColdSegment(segment)

  return segment
})
