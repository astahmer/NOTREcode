import { Clock, Duration, Effect, Exit, FileSystem, Option, PlatformError, Schedule, Scope, Semaphore, SubscriptionRef } from 'effect'
import { LogNotice } from './log-notice.ts'
import { decodeSpoolEntry, encodeSpoolEntry, type SpoolEntry } from './wire.ts'

/**
 * Every line a keeper's CLI printed, numbered from 1: all of them in the spool on disk, the newest also in memory. A
 * session of a day prints 50 to 100 MB, and a keeper that held it all took twice that (2026-12-25: 27 keepers, 2 GB).
 *
 * A line leaves memory only once the write that holds it succeeded. While the disk refuses, lines stay in memory without
 * a limit, because losing one is worse than the memory: the thread is told at the first refusal, each time the amount
 * doubled, and when all is written. A reader behind the memory gets the older lines from the spool, a piece at a time.
 */

/** What stays in memory: a server that reconnects is behind by what its predecessor had not handled, rarely this much. */
const tailLines = 5_000
const tailBytes = 8 * 1024 * 1024
/** About the most one write or one read of the spool takes. */
const pieceBytes = 512 * 1024
/** How far apart the remembered places in the spool are: a reader skips about this much before the line it needs. */
const markBytes = 256 * 1024
const retryEvery = Duration.seconds(5)
/** How long after a failed copy of a removed spool the next one is tried: a copy writes the whole session again. */
const copyAgainEvery = Duration.minutes(1)
/** From this much unwritten text on, the thread is told again each time it doubled. */
const tellAgainBytes = 32 * 1024 * 1024

interface KeptLine {
  readonly seq: number
  readonly text: string
}
type Reader = (line: KeptLine) => Effect.Effect<void>

export const makeLineLog = Effect.fnUntraced(function* (options: {
  readonly file: string
  readonly token: string
  /** Whether the spool's name is still this keeper's: only then is a spool somebody removed put back. */
  readonly named: Effect.Effect<boolean>
  readonly tailLines?: number | undefined
  readonly tailBytes?: number | undefined
  readonly retryEvery?: Duration.Input | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const scope = yield* Effect.scope
  const encoder = new TextEncoder()
  const maxLines = options.tailLines ?? tailLines
  const maxBytes = options.tailBytes ?? tailBytes

  /** The lines from `first` on, oldest first. */
  const tail: Array<string> = []
  let first = 1
  let tailSize = 0
  /** Every line up to this one is in the spool. */
  let written = 0
  let unwrittenSize = 0
  let opened = false
  /** The highest line a server acknowledged and the CLI's end, and whether the spool still lacks them. */
  let ack: SpoolEntry | undefined
  let exit: SpoolEntry | undefined
  let ackOwed = false
  let exitOwed = false
  /** Kept open from the first write: a spool somebody removes can still be read here while the keeper lives. */
  let file: FileSystem.File | undefined
  /** Where the next write goes, and whether what stands before it may be half a line. */
  let end = 0
  let torn = false
  /** Places in the spool, about `markBytes` apart: no line from `seq` on stands before `at`. */
  const marks: Array<{ readonly seq: number; readonly at: number }> = []
  /** Somebody removed the spool and it is not back yet: what was written ends with this process. */
  let unlinked = false
  let copyFailed: { readonly at: number; readonly error: PlatformError.PlatformError } | undefined
  /** The keeper removed its spool itself: nothing is written any more. */
  let over = false
  /** The unwritten text when the thread was last told; undefined while every write succeeds. */
  let told: number | undefined
  /** Why the last write failed; undefined once one succeeded. */
  let refusal: PlatformError.PlatformError | undefined

  /** The last line shown to the readers. */
  const printed = yield* SubscriptionRef.make(0)
  const lock = yield* Semaphore.make(1)
  // One writer at a time: a line is numbered, kept, written and shown in that order. Uninterruptible: a write cut in its
  // middle would leave half a line nobody knows of.
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(Effect.uninterruptible(effect))

  const last = () => first + tail.length - 1
  const sizeOf = (from: number, through: number) => tail.slice(from - first, through - first + 1).reduce((sum, line) => sum + line.length, 0)
  const allWritten = () => written === last() && !ackOwed && !exitOwed

  const keep = (text: string) => {
    tail.push(text)
    tailSize += text.length
    unwrittenSize += text.length
  }

  const trim = () => {
    let dropped = 0
    while (first + dropped <= written && (tail.length - dropped > maxLines || tailSize > maxBytes)) {
      tailSize -= tail[dropped]?.length ?? 0
      dropped += 1
    }
    tail.splice(0, dropped)
    first += dropped
  }

  const nextPiece = () => {
    const entries: Array<string> = torn ? [''] : []
    if (!opened) entries.push(encodeSpoolEntry({ _tag: 'Opened', token: options.token }))
    let through = written
    let size = 0
    while (through < last() && size < pieceBytes) {
      through += 1
      const entry = encodeSpoolEntry({ _tag: 'Line', seq: through, text: tail[through - first] ?? '' })
      size += entry.length
      entries.push(entry)
    }
    const whole = through === last()
    if (whole && ackOwed && ack !== undefined) entries.push(encodeSpoolEntry(ack))
    if (whole && exitOwed && exit !== undefined) entries.push(encodeSpoolEntry(exit))

    return { through, whole, bytes: encoder.encode(`${entries.join('\n')}\n`) }
  }

  /** The file is not as long as what was written: a write failed halfway, or somebody else changed it. */
  const resumeAt = (size: number) => {
    if (size < end) {
      // Cut off: what memory still holds is written again, and what the file says about them, which may have stood in
      // the part that is gone. A reader takes each number once.
      opened = false
      ackOwed = ack !== undefined
      exitOwed = exit !== undefined
      unwrittenSize += sizeOf(first, written)
      written = first - 1
      while (marks.length > 0 && (marks.at(-1)?.at ?? 0) >= size) marks.pop()
    }
    end = size
    torn = true
  }

  /**
   * Puts a spool somebody removed back in its place, whole: the open handle still has it. Never over a file that is there:
   * that one is another keeper's. The old handle stays open for whoever reads from it now.
   */
  const putBack = Effect.fnUntraced(function* (removed: FileSystem.File) {
    unlinked = true
    const now = yield* Clock.currentTimeMillis
    if (copyFailed !== undefined && now - copyFailed.at < Duration.toMillis(copyAgainEvery)) return yield* Effect.fail(copyFailed.error)
    const staged = `${options.file}.again`
    const copying = yield* Scope.fork(scope)
    const copy = yield* Effect.gen(function* () {
      if (!(yield* options.named) || (yield* fs.exists(options.file)))
        return yield* Effect.fail(
          PlatformError.systemError({
            _tag: 'AlreadyExists',
            module: 'FileSystem',
            method: 'link',
            description: 'the log was removed and its name now belongs to another session',
            pathOrDescriptor: options.file,
          }),
        )
      yield* fs.remove(staged, { force: true })
      const made = yield* fs.open(staged, { flag: 'a+', mode: 0o600 }).pipe(Effect.provideService(Scope.Scope, copying))
      let at = 0
      while (true) {
        const piece = yield* removed.readAlloc(pieceBytes, { position: BigInt(at) })
        if (Option.isNone(piece)) break
        yield* made.writeAll(piece.value)
        at += piece.value.length
      }
      // Fails when the name was taken meanwhile, where a rename would replace that file.
      yield* fs.link(staged, options.file)

      return made
    }).pipe(
      Effect.ensuring(Effect.ignore(fs.remove(staged, { force: true }))),
      Effect.tapError(error => {
        copyFailed = { at: now, error }
        return Scope.close(copying, Exit.void)
      }),
    )
    copyFailed = undefined
    unlinked = false

    return copy
  })

  const write = Effect.gen(function* () {
    if (over || allWritten()) return
    let spool = file ?? (yield* fs.open(options.file, { flag: 'a+', mode: 0o600 }).pipe(Effect.provideService(Scope.Scope, scope)))
    file = spool
    if (Option.contains((yield* spool.stat).nlink, 0n)) {
      spool = yield* putBack(spool)
      file = spool
    }
    const size = Number((yield* spool.stat).size)
    if (size !== end) resumeAt(size)
    while (!allWritten()) {
      const piece = nextPiece()
      yield* spool.writeAll(piece.bytes)
      if (piece.through > written && end - (marks.at(-1)?.at ?? -markBytes) >= markBytes) marks.push({ seq: written + 1, at: end })
      unwrittenSize -= sizeOf(written + 1, piece.through)
      end += piece.bytes.length
      written = piece.through
      torn = false
      opened = true
      if (piece.whole) {
        ackOwed = false
        exitOwed = false
      }
      trim()
    }
  })

  const refused = (error: PlatformError.PlatformError) => {
    if (told !== undefined && unwrittenSize < Math.max(tellAgainBytes, told * 2)) return
    told = unwrittenSize
    const cause = `${error.message} ${String(error.reason.cause)}`
    const reason = /ENOSPC|EDQUOT/u.test(cause) ? 'the disk is full' : error.message
    keep(LogNotice.line({ _tag: 'Unwritten', lines: last() - written, bytes: unwrittenSize, reason }))
  }

  const tryAndShow = write.pipe(
    Effect.andThen(
      Effect.suspend(() => {
        refusal = undefined
        if (told === undefined) return Effect.void
        told = undefined
        keep(LogNotice.line({ _tag: 'Written' }))
        return write
      }),
    ),
    Effect.catch(error =>
      Effect.sync(() => {
        refusal = error
        refused(error)
      }),
    ),
    Effect.andThen(Effect.suspend(() => SubscriptionRef.set(printed, last()))),
  )
  /**
   * While the disk refuses, only the timer below tries it again: a failed write costs a whole piece, and a server that
   * reads 30,000 lines acknowledges each of them.
   */
  const writeAndShow = Effect.suspend(() => {
    if (refusal === undefined) return tryAndShow
    refused(refusal)
    return SubscriptionRef.set(printed, last())
  })

  yield* Effect.forkScoped(
    locked(Effect.suspend(() => (refusal === undefined ? Effect.void : tryAndShow))).pipe(Effect.repeat(Schedule.spaced(options.retryEvery ?? retryEvery))),
  )

  /** Gives `onLine` the lines from `from` on, read from `start` in the spool, until `enough`, its end, or a line is missing. */
  const scan = Effect.fnUntraced(function* (spool: FileSystem.File, start: number, from: number, enough: (next: number) => boolean, onLine: Reader) {
    const decoder = new TextDecoder()
    let at = start
    let next = from
    let begun = ''
    while (!enough(next)) {
      // A read that fails says nothing about the lines: tried again until it works, and only the file's end ends the scan.
      const piece = yield* spool.readAlloc(pieceBytes, { position: BigInt(at) }).pipe(
        Effect.tapError(error => Effect.logWarning('the keeper could not read its spool and tries again', { error: error.message })),
        Effect.retry(Schedule.spaced(options.retryEvery ?? retryEvery)),
      )
      if (Option.isNone(piece)) break
      at += piece.value.length
      const [head = '', ...rest] = decoder.decode(piece.value, { stream: true }).split('\n')
      begun += head
      for (const following of rest) {
        const entry = Option.getOrUndefined(decodeSpoolEntry(begun))
        begun = following
        if (entry?._tag !== 'Line' || entry.seq < next) continue
        if (entry.seq > next) return { next, found: entry.seq }
        yield* onLine({ seq: entry.seq, text: entry.text })
        next += 1
        if (enough(next)) break
      }
    }

    return { next, found: Number.POSITIVE_INFINITY }
  })

  /** Gives `onLine` the lines from `from` on that memory no longer holds, and answers the number of the next one. */
  const readBack = Effect.fnUntraced(function* (from: number, through: number, onLine: Reader) {
    // `first` moves on while the CLI prints: the reader catches up with it and goes on from memory.
    const enough = (next: number) => next > through || next >= first
    let next = from
    let start = marks.findLast(mark => mark.seq <= from)?.at ?? 0
    while (!enough(next)) {
      const read = file === undefined ? { next, found: Number.POSITIVE_INFINITY } : yield* scan(file, start, next, enough, onLine)
      next = read.next
      if (enough(next)) break
      // The places are wrong once somebody else changed the file: looked for from its beginning before it counts as lost.
      if (start > 0) {
        start = 0
        continue
      }
      const gap = { _tag: 'Lost' as const, from: next, to: Math.min(through, first - 1, read.found - 1) }
      // Every number is given, so the row a server acknowledges stays unbroken; the first one says what is missing.
      for (; next <= gap.to; next += 1) yield* onLine({ seq: next, text: next === gap.from ? LogNotice.line(gap) : '' })
    }

    return next
  })

  return {
    /** How many lines there are, for whoever waits for the next. */
    printed,
    count: last,
    /** Whether a line after `acked` would be gone with this process. */
    unsafe: (acked: number) => Math.max(acked, unlinked ? 0 : written) < last(),
    /** Keeps the lines that arrived together, in one write, and shows them to the readers; `each` runs before that. */
    print: (arrived: ReadonlyArray<string>, each: (line: string, seq: number) => Effect.Effect<void>) =>
      locked(
        Effect.gen(function* () {
          for (const line of arrived) {
            keep(line)
            yield* each(line, last())
          }
          yield* writeAndShow
        }),
      ),
    acknowledge: (seq: number) =>
      locked(
        Effect.suspend(() => {
          ack = { _tag: 'Ack', seq }
          ackOwed = true
          return writeAndShow
        }),
      ),
    ended: (how: Omit<Extract<SpoolEntry, { readonly _tag: 'Exit' }>, '_tag'>) =>
      locked(
        Effect.suspend(() => {
          exit = { _tag: 'Exit', ...how }
          exitOwed = true
          // Tried also after a refusal: it comes once, and a helper may leave before the timer looks again.
          return tryAndShow
        }),
      ),
    /** Gives `onLine` each line after `after` up to `through`, in order and once. */
    read: Effect.fnUntraced(function* (after: number, through: number, onLine: Reader) {
      let next = after + 1
      while (next <= through) {
        if (next < first) {
          next = yield* readBack(next, through, onLine)
          continue
        }
        yield* onLine({ seq: next, text: tail[next - first] ?? '' })
        next += 1
      }
    }),
    remove: locked(
      Effect.suspend(() => {
        over = true
        return Effect.ignore(fs.remove(options.file))
      }),
    ),
  }
})
