import { Sha256 } from '@notrecode/transport/sha256'
import { Effect, FileSystem, Path, PlatformError, Stream } from 'effect'
import { ArchiveInvalid } from './backup-archive-error.ts'
import { defaultLevel, pipeThroughGzip } from './compression.ts'

/**
 * A gzipped POSIX tar (ustar, GNU long names), so `tar -tzf backup.tar.gz` lists what a backup holds without notrecode.
 *
 * Both directions stream through the Web `CompressionStream`, which Node, Bun and workerd all provide: a home of
 * hundreds of MB never sits in memory, neither when it is written nor when it is read back. Writing reads each file
 * through the file system's own stream; reading spills the decompressed tar to a scratch file once, then each entry is
 * a byte range of it, so a restore verifies and writes one file at a time.
 */

/** Bytes already in memory: the manifest, and the entries a test writes by hand. */
interface ArchiveEntry {
  readonly path: string
  readonly bytes: Uint8Array
}

/** A file to stream into the archive. `size` comes from its stat; a file that changes under the writer fails the write. */
export interface ArchiveFile {
  readonly path: string
  readonly file: string
  readonly size: number
}

/** Where one entry's bytes sit in the decompressed archive. */
interface ArchiveRange {
  readonly path: string
  readonly offset: number
  readonly size: number
}

/** A decompressed archive on a scratch file, with each entry located by offset. */
interface OpenedArchive {
  /** The decompressed tar. Its directory is scoped to the reader. */
  readonly tar: string
  /** Entries in archive order, by archive path. */
  readonly ranges: ReadonlyMap<string, ArchiveRange>
  /** The bytes of one entry; for the small ones (the manifest). */
  readonly bytesOf: (path: string) => Effect.Effect<Uint8Array, ArchiveInvalid | PlatformError.PlatformError, FileSystem.FileSystem>
  /** The stream of one entry's bytes, never more than a chunk of it in memory. */
  readonly streamOf: (path: string) => Effect.Effect<Stream.Stream<Uint8Array, ArchiveInvalid | PlatformError.PlatformError>, ArchiveInvalid>
}

const block = 512

/**
 * Bytes per chunk on every stream that carries a file's body. A chunk costs heap objects (a Buffer, the stream's and
 * fiber's bookkeeping) whatever its size, and a heap capped near what the kernel already holds pays a mark-compact every
 * few chunks: under `--max-old-space-size=96`, 64 KB reads (the file system's default) and the 16 KB zlib output spent
 * 80-90% of a 256 MB backup or preview in the collector — 48 s and 77 s on 2 cores (a CI host, 2026-12-03); 1 MB chunks
 * take 13 s and 22 s.
 */
const chunkSize = 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, '0')}\0`

const header = (options: { readonly name: string; readonly size: number; readonly type: '0' | 'L'; readonly mtime: number }) => {
  const bytes = new Uint8Array(block)
  const put = (text: string, offset: number) => bytes.set(encoder.encode(text), offset)
  put(options.name, 0)
  put(octal(0o644, 8), 100)
  put(octal(0, 8), 108)
  put(octal(0, 8), 116)
  put(octal(options.size, 12), 124)
  put(octal(options.mtime, 12), 136)
  put('        ', 148)
  put(options.type, 156)
  put('ustar\0', 257)
  put('00', 263)
  const sum = bytes.reduce((total, byte) => total + byte, 0)
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return bytes
}

/** The zero bytes that round an entry up to a whole block. */
const padding = (size: number) => {
  const rest = size % block
  return new Uint8Array(rest === 0 ? 0 : block - rest)
}

type Segment = Stream.Stream<Uint8Array, ArchiveInvalid | PlatformError.PlatformError, FileSystem.FileSystem>

/** The long-name entry GNU tar writes ahead of a path that does not fit the header's 100 bytes. */
const longNameOf = (name: Uint8Array, mtime: number): Segment => {
  const body = new Uint8Array(Math.ceil((name.length + 1) / block) * block)
  body.set(name)
  return Stream.make(header({ name: '././@LongLink', size: name.length + 1, type: 'L', mtime }), body)
}

/** The bytes of one entry: its header, its body streamed from the file system, then the padding that rounds it up. */
const segmentsOf = Effect.fn('segments of')(function* (options: { readonly entry: ArchiveEntry | ArchiveFile; readonly mtime: number }) {
  const entry = options.entry
  const name = encoder.encode(entry.path)
  const short = decoder.decode(name.subarray(0, 99))
  const segments: Array<Segment> = name.length >= 100 ? [longNameOf(name, options.mtime)] : []
  if ('bytes' in entry) {
    segments.push(
      Stream.make(header({ name: short, size: entry.bytes.length, type: '0', mtime: options.mtime }), entry.bytes),
      Stream.make(padding(entry.bytes.length)).pipe(Stream.filter(chunk => chunk.length > 0)),
    )
    return segments
  }
  const fs = yield* FileSystem.FileSystem

  let read = 0
  segments.push(
    Stream.make(header({ name: short, size: entry.size, type: '0', mtime: options.mtime })),
    fs.stream(entry.file, { chunkSize }).pipe(
      Stream.map(chunk => {
        read += chunk.length
        return chunk
      }),
    ),
    // The padding is only known once the file ends, and a file that changed size under us would corrupt the tar.
    Stream.fromEffect(
      Effect.suspend(() => {
        if (read !== entry.size)
          return Effect.fail(
            new ArchiveInvalid({
              message: `${entry.path} changed while it was archived (${read} of ${entry.size} bytes)`,
              hint: 'Nothing was written. Run the backup again when nothing is writing to the home.',
            }),
          )
        return Effect.succeed(padding(entry.size))
      }),
    ).pipe(Stream.filter(chunk => chunk.length > 0)),
  )
  return segments
})

const text = (bytes: Uint8Array) => {
  const end = bytes.indexOf(0)
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end))
}

const invalid = (message: string) =>
  new ArchiveInvalid({ message, hint: 'Pass the .tar.gz file `installation.backup` wrote; a truncated or edited copy cannot be restored.' })

/**
 * `pipeThrough` asks for a `WritableStream` of the chunks themselves, while `CompressionStream` and
 * `DecompressionStream` declare a `WritableStream<BufferSource>`: the same bytes, two spellings of the type.
 */
const pipeBytes = (source: ReadableStream<Uint8Array>, transform: CompressionStream | DecompressionStream): ReadableStream<Uint8Array> => {
  // SAFETY: both web transforms pass their input bytes through unchanged once compressed or decompressed; `pipeThrough` only asks for a narrower writable type than the DOM lib declares.
  return source.pipeThrough(transform as ReadableWritablePair<Uint8Array, Uint8Array>)
}

/** Joins the decompressor's small chunks into ones of `chunkSize` bytes before they reach the file system. */
const coalesce = () => {
  let held = new Uint8Array(chunkSize)
  let filled = 0
  return new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, controller) => {
      let offset = 0
      while (offset < chunk.length) {
        const take = Math.min(chunkSize - filled, chunk.length - offset)
        held.set(chunk.subarray(offset, offset + take), filled)
        filled += take
        offset += take
        if (filled < chunkSize) continue
        controller.enqueue(held)
        held = new Uint8Array(chunkSize)
        filled = 0
      }
    },
    flush: controller => {
      if (filled > 0) controller.enqueue(held.subarray(0, filled))
    },
  })
}

const gzipFailure = (cause: unknown) => invalid(`the archive is not gzip data (${cause instanceof Error ? cause.message : String(cause)})`)

/**
 * Writes `entries` to `target` as one `.tar.gz`, every file stamped with `mtime` (seconds), and hashes what it writes.
 * `level` is deflate's: 6 is zlib's default, and a backup passes the level measured in
 * `verification/bench/backup/compression.ts`.
 */
const write = (options: {
  readonly target: string
  readonly mtime: number
  readonly entries: ReadonlyArray<ArchiveEntry | ArchiveFile>
  readonly level?: number | undefined
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const hasher = Sha256.hasher()
      const parts = yield* Effect.forEach(options.entries, entry => segmentsOf({ entry, mtime: options.mtime }))
      // SAFETY: `Stream.empty` is a stream of no bytes, which `concat` widens to the first part's element type.
      const entries = parts.flat().reduce((all, part) => Stream.concat(all, part), Stream.empty as Segment)
      // Two zero blocks close a tar; nothing follows them.
      const tar: Segment = Stream.concat(entries, Stream.make(new Uint8Array(block * 2)))
      const gzipped = pipeThroughGzip({
        source: tar,
        level: options.level ?? defaultLevel,
        use: compressed =>
          Effect.gen(function* () {
            let bytes = 0
            yield* Stream.run(
              Stream.map(compressed, chunk => {
                bytes += chunk.length
                hasher.update(chunk)
                return chunk
              }),
              fs.sink(options.target),
            )

            return bytes
          }),
      })
      const bytes = yield* gzipped

      return { bytes, sha256: hasher.digestHex() }
    }),
  )

/** The SHA-256 of a stream, as lowercase hex: what a file is, computed without holding it. */
const hash = Effect.fn('backup hash')(function* <E>(source: Stream.Stream<Uint8Array, E>) {
  const hasher = Sha256.hasher()
  yield* Stream.runForEach(source, chunk => Effect.sync(() => hasher.update(chunk)))

  return hasher.digestHex()
})

const readAt = Effect.fn('at read')(function* (file: string, offset: number, size: number) {
  const fs = yield* FileSystem.FileSystem
  const chunks = yield* Stream.runCollect(fs.stream(file, { offset, bytesToRead: size }))

  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return at === size ? out : out.subarray(0, at)
})

const sizeOf = (info: { readonly size: number | bigint }) => Number(info.size)

/**
 * Decompresses `archive` onto a scratch tar, then locates every entry in it: readable one entry at a time. The scratch
 * directory lives in the caller's scope, so a restore can keep reading entries after this returns.
 */
const open = Effect.fn('backup open')(function* (archive: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-restore-' })
  const tar = path.join(scratch, 'archive.tar')
  const gunzipped = pipeBytes(yield* Stream.toReadableStreamEffect(fs.stream(archive)), new DecompressionStream('gzip'))
  yield* Stream.fromReadableStream({ evaluate: () => gunzipped.pipeThrough(coalesce()), onError: gzipFailure }).pipe(Stream.run(fs.sink(tar)))
  const total = sizeOf(yield* fs.stat(tar))
  const ranges = new Map<string, ArchiveRange>()
  let longName: string | undefined
  let offset = 0
  let closed = false
  while (offset + block <= total) {
    const head = yield* readAt(tar, offset, block)
    if (head.length < block) break
    if (head.every(byte => byte === 0)) {
      closed = true
      break
    }
    const size = Number.parseInt(text(head.subarray(124, 136)).trim() || '0', 8)
    if (!Number.isFinite(size) || offset + block + size > total) return yield* invalid('the archive is truncated')
    const type = String.fromCharCode(head[156] ?? 0)
    if (type === 'L') longName = text(yield* readAt(tar, offset + block, size))
    else if (type === '0' || type === '\0') {
      const prefix = text(head.subarray(345, 500))
      const short = text(head.subarray(0, 100))
      const name = longName ?? (prefix === '' ? short : `${prefix}/${short}`)
      ranges.set(name, { path: name, offset: offset + block, size })
      longName = undefined
    }
    offset += block + Math.ceil(size / block) * block
  }
  if (!closed) return yield* invalid('the archive has no end marker')

  const rangeOf = (entryPath: string) => {
    const range = ranges.get(entryPath)
    if (range === undefined) return Effect.fail(invalid(`${entryPath} is not in the archive`))
    return Effect.succeed(range)
  }
  return {
    tar,
    ranges,
    bytesOf: (entryPath: string) => Effect.flatMap(rangeOf(entryPath), range => readAt(tar, range.offset, range.size)),
    streamOf: (entryPath: string) => Effect.map(rangeOf(entryPath), range => fs.stream(tar, { offset: range.offset, bytesToRead: range.size, chunkSize })),
  } satisfies OpenedArchive
})

export class BackupArchive {
  static readonly chunkSize = chunkSize
  static readonly write = write
  static readonly hash = hash
  static readonly open = open
}
