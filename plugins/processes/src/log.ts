import { Effect, FileSystem } from 'effect'
import { ProcessControlFailure } from './contracts.ts'
import { logWindow } from './protocol.ts'

const decoder = new TextDecoder()

const readFailure = (file: string) => (cause: { readonly message: string }) =>
  new ProcessControlFailure({
    operation: 'read log',
    message: `could not read ${file}: ${cause.message}`,
    hint: 'The log is written by the supervisor under NOTRECODE_HOME/processes/logs. Check that the folder is readable.',
  })

/** Reads at most `length` bytes at `offset`. `undefined` at or past EOF. */
const readAt = (fs: FileSystem.FileSystem, file: string, offset: number, length: number): Effect.Effect<Uint8Array | undefined, ProcessControlFailure> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file)
      const chunk = yield* handle.readAlloc(length, { position: BigInt(offset) })

      return chunk._tag === 'None' ? undefined : chunk.value
    }),
  ).pipe(Effect.mapError(readFailure(file)))

const sizeOf = (fs: FileSystem.FileSystem, file: string): Effect.Effect<number | undefined> =>
  Effect.map(fs.stat(file), info => Number(info.size)).pipe(Effect.orElseSucceed((): number | undefined => undefined))

/** Keeps the last `tail` lines of `text`, and says how many lines were dropped by that cut. */
const lastLines = (text: string, tail: number) => {
  if (text === '') return { text: '', dropped: 0 }
  const trailing = text.endsWith('\n')
  const lines = (trailing ? text.slice(0, -1) : text).split('\n')
  const dropped = Math.max(0, lines.length - tail)
  const kept = dropped === 0 ? lines : lines.slice(dropped)
  return { text: kept.join('\n') + (trailing && kept.length > 0 ? '\n' : ''), dropped }
}

export interface LogTail {
  readonly text: string
  /** Byte offset after `text`; pass it to `processes.follow` as `from`. */
  readonly cursor: number
  /** Older output exists that this window does not contain. */
  readonly truncated: boolean
}

/**
 * The last `tail` lines of a log, read from its end: the whole file is never loaded, so a dev server that has been
 * running for days still answers in bounded time.
 */
export const readLogTail = Effect.fn('log tail read')(function* (
  fs: FileSystem.FileSystem,
  file: string,
  tail: number,
): Effect.fn.Return<LogTail, ProcessControlFailure> {
  const size = yield* sizeOf(fs, file)
  if (size === undefined || size === 0) return { text: '', cursor: 0, truncated: false }
  const window = Math.min(size, logWindow.maxTailBytes)
  const bytes = yield* readAt(fs, file, size - window, window)

  if (bytes === undefined) return { text: '', cursor: size, truncated: false }
  let text = decoder.decode(bytes)
  // The window can start mid-line (and mid-character): drop up to the first newline so text starts on a line.
  if (window < size) {
    const newline = text.indexOf('\n')
    text = newline < 0 ? '' : text.slice(newline + 1)
  }
  const kept = lastLines(text, tail)
  return { text: kept.text, cursor: size, truncated: window < size || kept.dropped > 0 }
})

export interface LogChunk {
  readonly text: string
  /** Byte offset after `text`. */
  readonly cursor: number
}

const continuation = (byte: number) => (byte & 0xc0) === 0x80

/** How many bytes the character a lead byte starts occupies; 1 for ASCII and for a byte no sequence can start with. */
const sequenceLength = (lead: number) => {
  if (lead < 0xc0) return 1
  if (lead < 0xe0) return 2
  if (lead < 0xf0) return 3
  return lead < 0xf8 ? 4 : 1
}

/**
 * How many bytes of `bytes` end on a whole character. A sequence the read boundary cut is left out, so the next read
 * decodes it from its start instead of printing a replacement character. Malformed input still counts as complete: a
 * lone continuation byte, or more continuations than any sequence holds, decodes to a replacement character, and
 * stalling on it would stop every later byte of the log.
 */
const wholePrefix = (bytes: Uint8Array): number => {
  const size = bytes.length
  for (let back = 1; back <= Math.min(size, 4); back += 1) {
    const byte = bytes[size - back]!
    if (continuation(byte)) continue
    const expected = sequenceLength(byte)
    if (expected > back) return size - back
    return size
  }
  return size
}

/**
 * New output after `from`. `undefined` means nothing was appended since; a `from` past the file's end (the log was
 * replaced, which the supervisor never does) restarts at zero instead of looping forever.
 */
export const readLogFrom = Effect.fn('log from read')(function* (
  fs: FileSystem.FileSystem,
  file: string,
  from: number,
): Effect.fn.Return<LogChunk | undefined, ProcessControlFailure> {
  const size = yield* sizeOf(fs, file)
  if (size === undefined || size === 0) return undefined
  const start = from > size ? 0 : from
  if (start >= size) return undefined
  const length = Math.min(size - start, logWindow.maxTailBytes)
  const bytes = yield* readAt(fs, file, start, length)

  if (bytes === undefined) return undefined
  // A byte cut can split a multi-byte character; leave its remainder for the next read rather than print a replacement.
  const whole = wholePrefix(bytes)
  const text = decoder.decode(bytes.subarray(0, whole))
  return text === '' ? undefined : { text, cursor: start + whole }
})
