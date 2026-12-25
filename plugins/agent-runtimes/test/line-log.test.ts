import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Option, Path, PlatformError, Stream, SubscriptionRef } from 'effect'
import { KeeperClient } from '../src/keeper/client.ts'
import { makeLineLog } from '../src/keeper/line-log.ts'
import { LogNotice } from '../src/keeper/log-notice.ts'

/** The keeper's lines on real files: a small tail, so most of what is printed is only on disk. */

const lineOf = (seq: number) => `line ${seq} é ${'x'.repeat(seq % 97)}`
const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => lineOf(from + i))
const quiet = () => Effect.void

const open = (options: { readonly file?: (home: string) => string; readonly retryEvery?: '20 millis' | '1 hour'; readonly named?: boolean } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'line-log-' })
    const file = options.file?.(home) ?? path.join(home, 's.jsonl')
    const log = yield* makeLineLog({ file, token: 'token', named: Effect.succeed(options.named ?? true), tailLines: 10, retryEvery: options.retryEvery })

    return { fs, path, home, file, log }
  })
type Log = Effect.Success<ReturnType<typeof open>>['log']

const reading = (log: Log, after: number, through: number) => {
  const got: Array<{ readonly seq: number; readonly text: string }> = []
  return Effect.as(
    log.read(after, through, line => Effect.sync(() => void got.push(line))),
    got,
  )
}
const texts = (lines: ReadonlyArray<{ readonly text: string }>) => lines.map(line => line.text)
const seqs = (lines: ReadonlyArray<{ readonly seq: number }>) => lines.map(line => line.seq)
const counted = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe('the keeper log', () => {
  it.live('gives a reader behind the tail every line from the spool, then from memory, in order and once', () =>
    Effect.gen(function* () {
      const { log } = yield* open()
      // Enough for several pieces and places in the file.
      for (let from = 1; from <= 20_000; from += 100) yield* log.print(numbered(from, from + 99), quiet)
      for (const after of [0, 1, 9_999, 13_337, 19_985, 19_990, 19_999]) {
        const got = yield* reading(log, after, 20_000)
        assert.deepStrictEqual(seqs(got), counted(after + 1, 20_000))
        assert.deepStrictEqual(texts(got), numbered(after + 1, 20_000))
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a reader that catches up while new lines arrive misses none and gets none twice', () =>
    Effect.gen(function* () {
      const { log } = yield* open()
      yield* log.print(numbered(1, 3_000), quiet)
      const got: Array<{ readonly seq: number; readonly text: string }> = []
      const midway = yield* Deferred.make<void>()
      const goOn = yield* Deferred.make<void>()
      let sent = 0
      const follower = yield* SubscriptionRef.changes(log.printed).pipe(
        Stream.takeUntil(count => count === 6_000),
        Stream.runForEach(count =>
          log.read(sent, count, line =>
            Effect.gen(function* () {
              sent = line.seq
              got.push(line)
              // Held in the middle of the old lines until many new ones were printed and left memory again.
              if (line.seq !== 1_000) return
              yield* Deferred.succeed(midway, undefined)
              yield* Deferred.await(goOn)
            }),
          ),
        ),
        Effect.forkScoped,
      )
      yield* Deferred.await(midway)
      yield* log.print(numbered(3_001, 4_500), quiet)
      yield* Deferred.succeed(goOn, undefined)
      for (let seq = 4_501; seq <= 6_000; seq += 1) yield* log.print([lineOf(seq)], quiet)
      yield* Fiber.join(follower)
      assert.deepStrictEqual(seqs(got), counted(1, 6_000))
      assert.deepStrictEqual(texts(got), numbered(1, 6_000))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps in memory what the disk refused, says so, and writes it once the disk takes it', () =>
    Effect.gen(function* () {
      // The folder is not there yet: every write fails until it is.
      const { fs, path, file, log } = yield* open({ file: home => `${home}/later/s.jsonl`, retryEvery: '20 millis' })
      yield* log.print(numbered(1, 50), quiet)
      yield* log.acknowledge(7)
      yield* log.print(numbered(52, 90), quiet)
      assert.isTrue(log.unsafe(7), 'lines no server has are only in memory')
      const kept = yield* reading(log, 0, log.count())
      assert.deepStrictEqual(texts(kept.slice(0, 50)), numbered(1, 50), 'none left memory, past the tail too')
      assert.include(Option.getOrThrow(LogNotice.read(kept[50]?.text ?? '')), '50 lines are kept in memory only')
      assert.lengthOf(kept, 90, 'it is told once')

      yield* fs.makeDirectory(path.dirname(file))
      yield* SubscriptionRef.changes(log.printed).pipe(
        Stream.takeUntil(count => count === 91),
        Stream.runDrain,
      )
      assert.isFalse(log.unsafe(0))
      const spool = Option.getOrThrow(yield* KeeperClient.readSpoolFile(file))
      assert.deepStrictEqual(texts(spool.lines.slice(0, 90)), texts(kept))
      assert.include(Option.getOrThrow(LogNotice.read(spool.lines[90]?.text ?? '')), 'saved to disk again')
      assert.strictEqual(spool.acked, 7)
      assert.strictEqual(spool.token, 'token')
      assert.deepStrictEqual(texts(yield* reading(log, 0, 91)), texts(spool.lines), 'what left memory since is read from the spool')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('while the disk refuses, only the retry writes, not each line and each acknowledgement', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      let writes = 0
      // The real files, but the disk is full.
      const full = FileSystem.FileSystem.of({
        ...real,
        open: (path, options) =>
          Effect.map(real.open(path, options), file => {
            const writeAll: FileSystem.File['writeAll'] = () =>
              Effect.suspend(() => {
                writes += 1
                return Effect.fail(PlatformError.systemError({ _tag: 'Unknown', module: 'FileSystem', method: 'write', description: 'ENOSPC: no space left' }))
              })
            const wrapped: FileSystem.File = Object.create(file, { writeAll: { value: writeAll } })
            return wrapped
          }),
      })
      const { log } = yield* open({ retryEvery: '1 hour' }).pipe(Effect.provideService(FileSystem.FileSystem, full))
      for (let from = 1; from <= 1_000; from += 100) yield* log.print(numbered(from, from + 99), quiet)
      for (let seq = 1; seq <= 1_000; seq += 1) yield* log.acknowledge(seq)
      // The first line's, and the look the timer takes as it starts.
      assert.isAtMost(writes, 2)
      assert.isTrue(log.unsafe(1_000), 'the notice is only here')
      assert.isFalse(log.unsafe(log.count()), 'a server has them all')
      assert.lengthOf(yield* reading(log, 0, log.count()), 1_001)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('writes how the CLI ended when the disk has room again before the next retry', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      let full = true
      const refusing = FileSystem.FileSystem.of({
        ...real,
        open: (path, options) =>
          Effect.map(real.open(path, options), file => {
            const writeAll: FileSystem.File['writeAll'] = bytes =>
              Effect.suspend(() =>
                full
                  ? Effect.fail(PlatformError.systemError({ _tag: 'Unknown', module: 'FileSystem', method: 'write', description: 'ENOSPC: no space left' }))
                  : file.writeAll(bytes),
              )
            const wrapped: FileSystem.File = Object.create(file, { writeAll: { value: writeAll } })
            return wrapped
          }),
      })
      const { file, log } = yield* open({ retryEvery: '1 hour' }).pipe(Effect.provideService(FileSystem.FileSystem, refusing))
      yield* log.print(numbered(1, 3), quiet)
      // The timer's look as it starts is over once a second print had its turn.
      yield* log.print(numbered(4, 5), quiet)
      full = false
      yield* log.ended({ exitCode: 0, signal: null, stderr: [] })
      const spooled = Option.getOrThrow(yield* KeeperClient.readSpoolFile(file))
      assert.strictEqual(spooled.exit?.exitCode, 0)
      assert.deepStrictEqual(texts(spooled.lines).slice(0, 3), numbered(1, 3))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('goes on after half a line in the spool', () =>
    Effect.gen(function* () {
      const { fs, file, log } = yield* open()
      yield* log.print(numbered(1, 30), quiet)
      yield* fs.writeFileString(file, '{"_tag":"Line","seq":31,"te', { flag: 'a' })
      yield* log.print(numbered(31, 60), quiet)
      assert.deepStrictEqual(texts(yield* reading(log, 0, 60)), numbered(1, 60))
      assert.deepStrictEqual(texts(Option.getOrThrow(yield* KeeperClient.readSpoolFile(file)).lines), numbered(1, 60))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a spool somebody removed is put back whole and still read', () =>
    Effect.gen(function* () {
      const { fs, path, home, file, log } = yield* open()
      yield* log.print(numbered(1, 500), quiet)
      yield* log.acknowledge(400)
      yield* fs.remove(file)
      yield* log.print(numbered(501, 600), quiet)
      assert.deepStrictEqual(texts(yield* reading(log, 0, 600)), numbered(1, 600))
      const spool = Option.getOrThrow(yield* KeeperClient.readSpoolFile(file))
      assert.deepStrictEqual(texts(spool.lines), numbered(1, 600))
      assert.strictEqual(spool.token, 'token')
      assert.strictEqual(spool.acked, 400)
      assert.isFalse(log.unsafe(0))
      assert.deepStrictEqual(yield* fs.readDirectory(home), [path.basename(file)])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a removed spool whose name another file has leaves that file alone and says its lines are only here', () =>
    Effect.gen(function* () {
      const { fs, file, log } = yield* open()
      yield* log.print(numbered(1, 500), quiet)
      yield* fs.remove(file)
      yield* fs.writeFileString(file, 'of another keeper')
      yield* log.print(numbered(501, 600), quiet)
      assert.strictEqual(yield* fs.readFileString(file), 'of another keeper')
      assert.isTrue(log.unsafe(499), 'what was written ends with this process too')
      const got = yield* reading(log, 0, log.count())
      assert.deepStrictEqual(texts(got.slice(0, 600)), numbered(1, 600))
      assert.include(Option.getOrThrow(LogNotice.read(got[600]?.text ?? '')), 'its name now belongs to another session')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a removed spool is not put back once another keeper took the name', () =>
    Effect.gen(function* () {
      const { fs, file, log } = yield* open({ named: false })
      yield* log.print(numbered(1, 50), quiet)
      yield* fs.remove(file)
      yield* log.print(numbered(51, 60), quiet)
      assert.isFalse(yield* fs.exists(file), 'the other keeper makes its own')
      assert.isTrue(log.unsafe(49))
      assert.deepStrictEqual(texts((yield* reading(log, 0, 60)).slice(0, 60)), numbered(1, 60))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a read of the spool that fails once is tried again, and no line counts as lost', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem
      let failures = 0
      // The real files, but the second read of the spool fails.
      const failing = FileSystem.FileSystem.of({
        ...real,
        open: (path, options) =>
          Effect.map(real.open(path, options), file => {
            let reads = 0
            const readAlloc: FileSystem.File['readAlloc'] = (...input) =>
              Effect.suspend(() => {
                reads += 1
                if (reads !== 2) return file.readAlloc(...input)
                failures += 1
                return Effect.fail(PlatformError.systemError({ _tag: 'Unknown', module: 'FileSystem', method: 'read', description: 'EIO: i/o error' }))
              })
            const wrapped: FileSystem.File = Object.create(file, { readAlloc: { value: readAlloc } })
            return wrapped
          }),
      })
      const { log } = yield* open({ retryEvery: '20 millis' }).pipe(Effect.provideService(FileSystem.FileSystem, failing))
      for (let from = 1; from <= 20_000; from += 100) yield* log.print(numbered(from, from + 99), quiet)
      const got = yield* reading(log, 0, 20_000)
      assert.strictEqual(failures, 1)
      assert.deepStrictEqual(seqs(got), counted(1, 20_000))
      assert.deepStrictEqual(texts(got), numbered(1, 20_000))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a spool cut to nothing gets its name, its mark and its end again, and a server reads on past what is gone', () =>
    Effect.gen(function* () {
      const { fs, file, log } = yield* open()
      yield* log.print(numbered(1, 100), quiet)
      yield* log.acknowledge(95)
      yield* log.ended({ exitCode: 3, signal: null, stderr: [] })
      yield* fs.truncate(file, 0)
      yield* log.print(numbered(101, 120), quiet)
      const spool = Option.getOrThrow(yield* KeeperClient.readSpoolFile(file))
      assert.strictEqual(spool.token, 'token')
      assert.strictEqual(spool.acked, 95)
      assert.strictEqual(spool.exit?.exitCode, 3)
      assert.deepStrictEqual(seqs(spool.lines), counted(1, 120))
      assert.include(Option.getOrThrow(LogNotice.read(spool.lines[0]?.text ?? '')), '90 lines')
      assert.deepStrictEqual(texts(spool.lines.slice(90)), numbered(91, 120))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a spool somebody cut off says which lines are gone and gives all others', () =>
    Effect.gen(function* () {
      const { fs, file, log } = yield* open()
      for (let from = 1; from <= 20_000; from += 100) yield* log.print(numbered(from, from + 99), quiet)
      // In the middle of a line, far behind the tail.
      yield* fs.truncate(file, 700_000)
      yield* log.print(numbered(20_001, 21_000), quiet)
      const got = yield* reading(log, 0, 21_000)
      assert.deepStrictEqual(seqs(got), counted(1, 21_000), 'the row of numbers stays unbroken')
      const at = got.findIndex(line => Option.isSome(LogNotice.read(line.text)))
      assert.isAbove(at, 1_000)
      assert.deepStrictEqual(texts(got.slice(0, at)), numbered(1, at))
      const back = got.findIndex((line, i) => i > at && line.text !== '')
      // The ten lines of the tail were still in memory when the file was cut, and were written again.
      assert.strictEqual(got[back]?.seq, 19_991)
      assert.deepStrictEqual(texts(got.slice(back)), numbered(19_991, 21_000))
      assert.include(Option.getOrThrow(LogNotice.read(got[at]?.text ?? '')), `${back - at} lines of this session's output could not be read back`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
