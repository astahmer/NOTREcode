import { Host, OwnChild } from '@notrecode/host'
import { OffThreadReadFailed, OffThreadReads, type RowReader } from '@notrecode/storage/off-thread-reads'
import { Clock, Data, Deferred, Duration, Effect, Exit, Fiber, Layer, Queue, RcRef, Schema, Semaphore, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { databaseReaderEntry, ReaderLine, ReadRequest } from './database-reader-lines.ts'

/** The process gave no answer: it ended, never opened the file, or was still reading at the limit. */
class ReaderBroke extends Data.TaggedError('ReaderBroke')<{ readonly message: string }> {}

export interface DatabaseReaderOptions {
  readonly filename: string
  /** The longest one read may take, and the longest one waits for the reads before it. A read past it ends with the process. */
  readonly readLimit?: Duration.Input
  /** How long the process stays without a read. */
  readonly idle?: Duration.Input
  /** After this many broken processes within `breakWindow`, no new one starts until the oldest of them is out of it. */
  readonly maxBreaks?: number
  readonly breakWindow?: Duration.Input
}

const startLimit = '15 seconds'

const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(ReadRequest))
const decodeLine = Schema.decodeEffect(Schema.fromJsonString(ReaderLine))

const failed = (message: string) =>
  new OffThreadReadFailed({
    message,
    hint: 'Try again. If it keeps failing, set storage.sqlite.readers to 0 and restart the server: such reads then run on the server itself.',
  })

/**
 * One process that runs long reads on its own read-only connection, one at a time. A process and not a worker thread:
 * ending a thread waits for the statement it runs (7.9 s of a 10 s read, Node 24.11.1), a killed process is gone within
 * half a second (2026-12-24). A read it cannot finish fails with what to do next, and is never run again on the server's own
 * connection: what broke or outlasted the reader would then stop the server. `undefined` when this build cannot start one.
 */
export const makeDatabaseReader = Effect.fn('database reader make')(function* (options: DatabaseReaderOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const scope = yield* Effect.scope
  const command = yield* OwnChild.of({
    entry: databaseReaderEntry,
    execPath: host.execPath,
    script: globalThis.NOTRE_BUILD_ID === undefined ? undefined : host.script,
    moduleUrl: import.meta.url,
  })
  if (command === undefined) return undefined
  const readLimit = Duration.fromInputUnsafe(options.readLimit ?? '30 seconds')
  const breakWindow = Duration.fromInputUnsafe(options.breakWindow ?? '10 minutes')
  const maxBreaks = options.maxBreaks ?? 3

  const start = Effect.gen(function* () {
    const requests = yield* Queue.unbounded<string>()
    const lines = yield* Queue.unbounded<string>()
    const ended = yield* Deferred.make<never, ReaderBroke>()
    const handle = yield* spawner.spawn(
      ChildProcess.make(command.execPath, [...command.args, options.filename], {
        stdin: Stream.fromQueue(requests).pipe(
          Stream.map(line => `${line}\n`),
          Stream.encodeText,
        ),
        // SIGTERM waits for the child's own handler, which never runs while a statement holds its thread.
        killSignal: 'SIGKILL',
        // The flag the CLI itself starts with. Without it Node keeps up to 68 MB more for short-lived objects (162 against 94 MB
        // after 180 pages of 101 rows), at the same speed (2026-12-25, M4). As a variable: a compiled binary takes no Node flags.
        env: { NODE_OPTIONS: '--max-semi-space-size=2' },
        extendEnv: true,
      }),
    )
    let errors = ''
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach(text =>
        Effect.sync(() => {
          errors = (errors + text).slice(-2_000)
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(line => Queue.offer(lines, line)),
      Effect.ignore,
      Effect.andThen(Effect.suspend(() => Deferred.fail(ended, new ReaderBroke({ message: `it ended early: ${errors.trim() || 'no output'}` })))),
      Effect.forkScoped,
    )
    const answer = Effect.raceFirst(Queue.take(lines), Deferred.await(ended)).pipe(
      Effect.flatMap(line => Effect.mapError(decodeLine(line), error => new ReaderBroke({ message: `it sent a line nobody understands: ${error.message}` }))),
    )
    yield* Effect.timeoutOrElse(answer, {
      duration: startLimit,
      orElse: () => Effect.fail(new ReaderBroke({ message: `it did not open the database within ${startLimit}` })),
    })

    return { ended: Deferred.isDone(ended), ask: (line: string) => Effect.andThen(Queue.offer(requests, line), answer) }
  }).pipe(
    Effect.catch(error => Effect.fail(error._tag === 'ReaderBroke' ? error : new ReaderBroke({ message: `it could not start: ${error.message}` }))),
    Effect.withSpan('database reader start'),
  )

  const child = yield* RcRef.make({ acquire: start, idleTimeToLive: options.idle ?? '1 minute' })
  const turn = yield* Semaphore.make(1)
  let breaks: ReadonlyArray<number> = []

  const replace = Effect.gen(function* () {
    breaks = [...breaks, yield* Clock.currentTimeMillis]
    yield* RcRef.invalidate(child)
  })

  /** The running process. One that ended while nobody read is replaced first: this read never reached it. */
  const live = Effect.gen(function* () {
    const each = yield* RcRef.get(child)
    if (!(yield* each.ended)) return each
    yield* replace

    return yield* RcRef.get(child)
  })

  const ask = Effect.fn('database reader read')(function* (line: string, askedAt: number) {
    const now = yield* Clock.currentTimeMillis
    if (now - askedAt > Duration.toMillis(readLimit)) return yield* failed(`the database reader was busy for ${Duration.format(readLimit)} with other reads`)
    breaks = breaks.filter(at => now - at < Duration.toMillis(breakWindow))
    if (breaks.length >= maxBreaks)
      return yield* failed(`the database reader stopped ${breaks.length} times within ${Duration.format(breakWindow)}, so it is not started again yet`)
    const answer = yield* Effect.scoped(
      Effect.flatMap(live, each =>
        Effect.timeoutOrElse(each.ask(line), {
          duration: readLimit,
          orElse: () => Effect.fail(new ReaderBroke({ message: `the read took longer than ${Duration.format(readLimit)} and was stopped` })),
        }),
      ),
    ).pipe(
      Effect.tapError(() => replace),
      Effect.mapError(error => failed(`the database reader gave no answer: ${error.message}`)),
    )
    if ('rows' in answer) return answer.rows

    return yield* failed('refused' in answer ? `the database refused the read: ${answer.refused}` : 'the database reader answered out of turn')
  })

  const read: RowReader['read'] = (sql, params) =>
    Effect.gen(function* () {
      const line = yield* Effect.mapError(encodeRequest({ sql, params }), error => failed(`the read cannot be sent: ${error.message}`))
      const askedAt = yield* Clock.currentTimeMillis
      let asked = false
      // The read belongs to the reader once it started: a caller that leaves must not leave its answer to the next one.
      const running = yield* turn
        .withPermit(
          Effect.suspend(() => {
            asked = true
            return ask(line, askedAt)
          }),
        )
        .pipe(Effect.forkIn(scope))
      const exit = yield* Fiber.await(running).pipe(Effect.onInterrupt(() => (asked ? Effect.void : Fiber.interrupt(running))))
      if (Exit.hasInterrupts(exit)) return yield* failed('the database reader was stopped')

      return yield* exit
    })

  return { read } satisfies RowReader
})

/** Reads that ask for it on this layer's database go to a reader process of its own (`OffThreadReads`). */
export const databaseReaderLayer = (options: DatabaseReaderOptions) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const reader = yield* makeDatabaseReader(options)
      if (reader !== undefined) yield* OffThreadReads.offer(yield* SqlClient.SqlClient, reader)
    }),
  )
