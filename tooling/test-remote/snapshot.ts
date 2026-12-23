/* oxlint-disable antislop/no-export-bag -- one snapshot seam: the entry point and the tests read the packer, the refusal and the archive's shape from here. */
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { deniedDirectory, deniedFile } from '../../plugins/fleet/src/snapshot.ts'

/**
 * The archive a paired server receives instead of an SSH bootstrap: a workspace's tracked files as one `ustar` stream.
 *
 * What travels is decided by the caller's inventory (a jj or git file list), never by walking the directory, so an
 * ignored `.env` or a `node_modules` tree cannot enter by accident; the deny-list `plugins/fleet/src/snapshot.ts`
 * applies to every snapshot is applied here too, because a caller can name a denied path by hand. The bytes are
 * deterministic — sorted paths, no mtime — so the same workspace packs to the same archive.
 */

export class SnapshotPackFailed extends Schema.TaggedError<SnapshotPackFailed>()('SnapshotPackFailed', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One file the archive holds, after the deny-list and before any byte is written. */
export interface PackedFile {
  /** `/`-separated, relative to the workspace root: the name the archive stores. */
  readonly path: string
  readonly size: number
}

export interface PackedSnapshot {
  /** The archive itself, ready to send as one upload. */
  readonly bytes: Uint8Array
  /** Exactly what the archive holds, sorted by path. */
  readonly files: ReadonlyArray<PackedFile>
  /** The paths the inventory named and the deny-list refused, sorted: a count the run reports, never the content. */
  readonly skipped: ReadonlyArray<string>
}

export interface PackSnapshotInput {
  readonly root: string
  /** The workspace's tracked files, relative to `root` (`jj file list`, `git ls-files`). */
  readonly files: ReadonlyArray<string>
  /**
   * Refuse an archive whose wire bytes would be larger than this, before anything is written: a header block, the padded
   * content and the two closing blocks of every entry, not the content alone. Unset carries no cap.
   */
  readonly maxBytes?: number | undefined
  /** Refuse one file larger than this. Unset carries no cap. */
  readonly maxFileBytes?: number | undefined
}

/** One tar block. Every header is a block, every file's content is padded to a multiple of it. */
const blockSize = 512
const nameLength = 100
const prefixLength = 155
const modeLength = 8
const sizeLength = 12
const checksumOffset = 148
const checksumLength = 8
const magicOffset = 257

const utf8 = new TextEncoder()

const refusal = (path: string, message: string, hint: string) => new SnapshotPackFailed({ path, message, hint })

const changedHint = 'A file that changes while the archive is written is refused rather than sent stale: retry on an idle workspace.'

const write = (block: Uint8Array, offset: number, bytes: Uint8Array) => {
  block.set(bytes.subarray(0, Math.max(0, block.length - offset)), offset)
}

/** A tar numeric field: octal digits, zero padded, closing with a NUL. */
const writeOctal = (block: Uint8Array, offset: number, length: number, value: number) => {
  write(block, offset, utf8.encode(`${value.toString(8).padStart(length - 1, '0')}\0`))
}

/**
 * `ustar` stores 100 bytes of name and 155 of prefix, so a path over 100 bytes moves its leading directories into the
 * prefix at a `/` boundary; a path that fits neither is refused, not truncated.
 */
const splitName = (file: string) => {
  const whole = utf8.encode(file)
  if (whole.length <= nameLength) return { name: whole, prefix: new Uint8Array(0) }
  for (let index = file.length - 1; index >= 0; index -= 1) {
    if (file[index] !== '/') continue
    const prefix = utf8.encode(file.slice(0, index))
    const name = utf8.encode(file.slice(index + 1))
    if (prefix.length <= prefixLength && name.length <= nameLength) return { name, prefix }
  }
  return undefined
}

const header = (file: PackedFile) => {
  const split = splitName(file.path)
  if (split === undefined) return undefined
  const block = new Uint8Array(blockSize)
  write(block, 0, split.name)
  writeOctal(block, 100, modeLength, 0o644)
  writeOctal(block, 108, modeLength, 0)
  writeOctal(block, 116, modeLength, 0)
  writeOctal(block, 124, sizeLength, file.size)
  // A snapshot's bytes depend on its paths and their content only: no mtime, no owner, no name.
  writeOctal(block, 136, sizeLength, 0)
  block.fill(0x20, checksumOffset, checksumOffset + checksumLength)
  block[156] = 0x30
  write(block, magicOffset, utf8.encode('ustar\0'))
  write(block, magicOffset + 6, utf8.encode('00'))
  write(block, 345, split.prefix)
  const sum = block.reduce((total, byte) => total + byte, 0)
  write(block, checksumOffset, utf8.encode(`${sum.toString(8).padStart(6, '0')}\0 `))
  return block
}

/** The content bytes one entry promises, then a refusal if the file no longer holds exactly that many. */
const content = (file: PackedFile, source: string, fs: FileSystem.FileSystem) =>
  Stream.unwrap(
    Effect.sync(() => {
      let written = 0
      return Stream.concat(
        fs.stream(source).pipe(
          Stream.mapError(() => refusal(file.path, 'the file could not be read while the archive was written', changedHint)),
          Stream.map(chunk => {
            written += chunk.length
            return chunk
          }),
        ),
        // Deferred to the end of the content, not built with it: a file still holds nothing while its stream is created.
        Stream.fromEffect(
          Effect.suspend(() =>
            written === file.size
              ? Effect.void
              : Effect.fail(refusal(file.path, `the file holds ${written} bytes, not the ${file.size} bytes it had when the archive was planned`, changedHint)),
          ),
        ).pipe(Stream.drain),
      )
    }),
  )

const padLength = (size: number) => (blockSize - (size % blockSize)) % blockSize

/** What one entry costs on the wire: its header block, its content, then the padding that rounds that content up. */
const framedBytes = (size: number) => blockSize + size + padLength(size)

/** The two zero blocks that close an archive: a reader receives them, so a byte cap counts them. */
const closingBytes = blockSize * 2

/**
 * The inventory must already name the entry the archive stores: `/`-separated, relative, with no empty, `.` or `..`
 * segment. A name that would need normalizing is refused rather than normalized, so what a server writes is exactly the
 * name the caller asked for, and two spellings of one path cannot become two archive entries.
 */
const nameSegments = (file: string) => {
  const portable = file.replaceAll('\\', '/')
  const segments = portable.split('/')
  return {
    portable,
    segments,
    outside: segments.includes('..'),
    canonical: portable !== '' && !portable.startsWith('/') && !segments.some(segment => segment === '' || segment === '.'),
  }
}

export const isDenied = (file: string) => file.split('/').some(segment => deniedDirectory(segment)) || deniedFile(file.slice(file.lastIndexOf('/') + 1))

/**
 * Packs the workspace's tracked files into one `ustar` archive through Effect streams: a header per file, then its
 * content read off disk, then the padding and the two closing blocks. Refuses rather than guesses — a path that is not
 * the canonical name the archive stores, the same name twice, a path component that is a link, a file that resolves
 * outside the root, one that changes mid-pack, a size over its cap — and does so before any byte exists.
 */
export const packSnapshot = Effect.fn('test-remote snapshot pack')(function* (
  input: PackSnapshotInput,
): Effect.fn.Return<PackedSnapshot, SnapshotPackFailed, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const root = path.resolve(input.root)
  // The canonical root, so containment is proven against the directory a server's files will sit in, not a spelling of it.
  const canonicalRoot = yield* fs
    .realPath(root)
    .pipe(
      Effect.mapError(() =>
        refusal(root, 'the workspace root could not be resolved', 'Pack a workspace root that exists and is readable; run the inventory again.'),
      ),
    )

  const kept: Array<string> = []
  const skipped: Array<string> = []
  const named = new Set<string>()
  for (const file of input.files) {
    const name = nameSegments(file)
    if (name.outside)
      return yield* refusal(
        file,
        'the inventory names a path outside the workspace',
        'Pack only paths relative to the workspace root; a snapshot never carries what sits above or beside it.',
      )
    if (!name.canonical)
      return yield* refusal(
        file,
        'the inventory names a path that is not the canonical name the archive stores',
        'Name a `/`-separated path relative to the workspace root, with no empty, `.` or `..` segment; run the inventory again.',
      )
    if (named.has(name.portable))
      return yield* refusal(file, 'the inventory names the same path twice', 'Pack one entry per path: run the inventory again, or drop the repeated name.')
    named.add(name.portable)
    if (isDenied(name.portable)) skipped.push(name.portable)
    else kept.push(name.portable)
  }
  // Sorted so the same workspace always packs to the same bytes, whatever order the VCS answered in.
  kept.sort()

  const unreadable = (file: string) =>
    refusal(file, 'the inventory names a path the workspace does not hold as a file', 'Run the inventory again; a file deleted since it ran is not packed.')

  const files: Array<PackedFile> = []
  const sources: Array<string> = []
  // A workspace lists many files under one directory, so each ancestor is inspected once rather than per entry.
  const directories = new Set<string>()
  let wire = closingBytes
  for (const file of kept) {
    const { segments } = nameSegments(file)
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join('/')
      if (directories.has(ancestor)) continue
      const info = yield* fs.lstat(path.join(canonicalRoot, ancestor)).pipe(Effect.mapError(() => unreadable(file)))
      if (info.type !== 'Directory')
        return yield* refusal(
          file,
          `the inventory reaches ${ancestor}, which is a ${info.type.toLowerCase()}, not a directory`,
          'Every component of a packed path must be a real directory: a snapshot never follows a link out of the workspace.',
        )
      directories.add(ancestor)
    }
    const source = path.join(canonicalRoot, file)
    // `lstat`, never `stat`: a link is refused as a link instead of being followed to whatever it points at.
    const info = yield* fs.lstat(source).pipe(Effect.mapError(() => unreadable(file)))
    if (info.type !== 'File')
      return yield* refusal(
        file,
        `the inventory names a ${info.type.toLowerCase()}, not a file`,
        'Pack only regular files: a symlink or a directory is never followed.',
      )
    const resolved = yield* fs.realPath(source).pipe(Effect.mapError(() => unreadable(file)))
    if (resolved !== source)
      return yield* refusal(
        file,
        'the file resolves to a path the archive does not name',
        'Pack a workspace whose files sit where its inventory says; a link anywhere on the way out is refused.',
      )
    if (splitName(file) === undefined)
      return yield* refusal(
        file,
        'the path is longer than a tar header holds',
        'Move the file to a path shorter than 100 bytes, or one whose leading directories fit 155 bytes.',
      )
    const size = Number(info.size)
    if (input.maxFileBytes !== undefined && size > input.maxFileBytes)
      return yield* refusal(
        file,
        `the file is ${size} bytes, over the ${input.maxFileBytes}-byte limit`,
        'Raise the limit, or leave the file out of the snapshot.',
      )
    wire += framedBytes(size)
    files.push({ path: file, size })
    sources.push(source)
  }
  if (input.maxBytes !== undefined && wire > input.maxBytes)
    return yield* refusal(
      root,
      `the archive would be ${wire} bytes, over the ${input.maxBytes}-byte limit`,
      'Pack fewer paths, or raise the limit for this run; nothing was sent.',
    )

  let archive: Stream.Stream<Uint8Array, SnapshotPackFailed> = Stream.empty
  for (const [index, file] of files.entries()) {
    const head = header(file)
    // Refused above, so this cannot be absent; the check keeps the writer total rather than casting.
    if (head === undefined) return yield* refusal(file.path, 'the path does not fit a tar header', 'Shorten the path.')
    const source = sources[index] ?? ''
    archive = Stream.concat(
      archive,
      Stream.concat(Stream.make(head), Stream.concat(content(file, source, fs), Stream.make(new Uint8Array(padLength(file.size))))),
    )
  }
  const closing = new Uint8Array(blockSize * 2)
  const chunks = yield* Stream.runCollect(Stream.concat(archive, Stream.make(closing)))

  const written = chunks.reduce((count, chunk) => count + chunk.length, 0)
  const bytes = new Uint8Array(written)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return { bytes, files, skipped: skipped.sort() }
})
