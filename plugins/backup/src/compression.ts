import { Effect, Exit, Fiber, Option, Sink, Stream } from 'effect'
import { ArchiveInvalid } from './backup-archive-error.ts'
// oxlint-disable-next-line no-restricted-imports -- a gzip level: the Web `CompressionStream` ignores `level` (measured, `verification/bench/backup/compression.ts`), and no Effect service compresses. Loaded lazily, so a worker keeps the Web encoder.
const zlib = () => import('node:zlib')

/**
 * Gzip, at a level, without changing what an archive is: one gzip member, so every reader of the container keeps working
 * — `DecompressionStream('gzip')` (the restore), `gunzip`, `tar -tzf`. A level is a cost choice, never a format one.
 *
 * The Web `CompressionStream` takes no level in Node: `{ level: 1 }` and `{ level: 9 }` write the same bytes as the
 * default (measured on a 12-core Linux host, 2026-12-22: 37 198 527 bytes at every level, 6.4 s for a 219 MB database).
 * zlib does take one, and its level 3 is 2.9× fewer milliseconds for a 12 % larger archive — the trade a gate backup of a
 * multi-gigabyte database wants (`verification/bench/backup/compression.ts`). A host with no zlib — a worker, a browser —
 * keeps the Web encoder and its own default, which is what the archive did before a level existed.
 */

/** Deflate 1 is the fastest and the largest, 9 the smallest and the slowest, 6 zlib's default. */
export const defaultLevel = 3

/**
 * The Web encoder. It takes no level: `new CompressionStream('gzip', { level })` is a type error in the DOM lib and a
 * no-op in Node anyway (measured), so a host without zlib writes the same bytes this archive always wrote.
 */
const webEncoder = () => new CompressionStream('gzip')

/**
 * `pipeThrough` asks for a `WritableStream` of the chunks themselves, while `CompressionStream` declares
 * `WritableStream<BufferSource>`: the same bytes, two spellings of the type.
 */
const pipeBytes = (source: ReadableStream<Uint8Array>, transform: CompressionStream): ReadableStream<Uint8Array> => {
  // SAFETY: both sides carry the same bytes; `pipeThrough` only asks for a narrower writable type than the DOM lib declares.
  return source.pipeThrough(transform as ReadableWritablePair<Uint8Array, Uint8Array>)
}

/** The part of `zlib.Gzip` this module drives: a writable async-iterable of the compressed bytes. */
interface ZlibGzip extends AsyncIterable<Uint8Array> {
  readonly write: (chunk: Uint8Array) => boolean
  readonly once: (event: 'drain', listener: () => void) => void
  readonly end: () => void
  readonly destroy: () => void
}

const compressionFailed = (message: string) => new ArchiveInvalid({ message, hint: 'Free disk space, then retry the backup.' })

/**
 * Pushes chunks into the zlib member, waiting for `drain` when it is full: a multi-gigabyte archive never sits in memory,
 * and the tar's own backpressure reaches the files it reads.
 */
const pushInto = (gzip: ZlibGzip) =>
  Sink.forEach((chunk: Uint8Array) =>
    Effect.callback<void>((resume, signal) => {
      if (gzip.write(chunk)) {
        resume(Effect.void)
        return
      }
      gzip.once('drain', () => resume(Effect.void))
      signal.addEventListener('abort', () => resume(Effect.void))
    }),
  )

/**
 * Sends `source` through one gzip member at `level` and hands the compressed bytes to `use`, which must consume them
 * before it returns: the zlib path writes the source in a child fiber and can only report that fiber's failure once `use`
 * is done — a source that failed halfway must fail the archive, never truncate it quietly.
 */
export const pipeThroughGzip = <A, E, R>(input: {
  readonly source: Stream.Stream<Uint8Array, E, R>
  readonly level: number | undefined
  readonly use: (compressed: Stream.Stream<Uint8Array, E | ArchiveInvalid, R>) => Effect.Effect<A, E | ArchiveInvalid, R>
}): Effect.Effect<A, E | ArchiveInvalid, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const loaded = yield* Effect.tryPromise(zlib).pipe(Effect.option)
      if (Option.isNone(loaded)) {
        const web = yield* Stream.toReadableStreamEffect(input.source)
        return yield* input.use(
          Stream.fromReadableStream({
            evaluate: () => pipeBytes(web, webEncoder()),
            onError: cause => compressionFailed(`the archive is not gzip data (${cause instanceof Error ? cause.message : String(cause)})`),
          }),
        )
      }
      // SAFETY: `ZlibGzip` names the four members of a Node `zlib.Gzip` this module drives — `write` answering backpressure,
      // `drain` clearing it, `end`, `destroy` — and iteration yields its compressed chunks.
      const gzip = (input.level === undefined ? loaded.value.createGzip() : loaded.value.createGzip({ level: input.level })) as ZlibGzip
      const writer = yield* Effect.forkScoped(
        Stream.run(input.source, pushInto(gzip)).pipe(
          Effect.ensuring(Effect.sync(() => gzip.end())),
          Effect.onInterrupt(() => Effect.sync(() => gzip.destroy())),
        ),
      )
      const consumed = yield* Effect.exit(
        input.use(Stream.fromAsyncIterable(gzip, cause => compressionFailed(`the archive could not be compressed: ${String(cause)}`))),
      )
      // Whatever the reader did, the source is settled first: a file that changed under the writer fails the archive.
      const pushed = yield* Exit.isSuccess(consumed) ? Effect.exit(Fiber.join(writer)) : Effect.exit(Fiber.interrupt(writer))
      if (Exit.isFailure(pushed)) return yield* Effect.failCause(pushed.cause)
      return yield* consumed
    }),
  )
