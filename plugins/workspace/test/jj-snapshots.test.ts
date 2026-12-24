import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Tracer } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { makeJj } from '../src/jj.ts'
import { makeJjSnapshots } from '../src/jj-snapshots.ts'
import { executable, initRepo, jjEnvironment, services } from './harness.ts'

/**
 * On 2026-12-23 the server had 14 `jj status` waiting at once for one folder, on a lock every workspace of the repository
 * shares. However many reads ask, a folder now has one recording running and one waiting, and no read misses an edit made
 * before it asked.
 */

/** A folder whose recordings wait to be let through, counting them; `edits` is what an editor wrote. */
const fakeFolder = Effect.gen(function* () {
  const snapshots = yield* makeJjSnapshots<string>()
  const state = { edits: 0, recorded: 0, recordings: 0 }
  const gate = yield* Deferred.make<void>()
  const started = yield* Deferred.make<void>()
  const record = Effect.gen(function* () {
    state.recordings += 1
    const seen = state.edits
    yield* Deferred.succeed(started, undefined)
    yield* Deferred.await(gate)
    state.recorded = seen
  })
  const answer = Effect.sync(() => state.recorded)
  const read = (snapshot: Effect.Effect<void, string> = record) =>
    snapshots.read({ cwd: '/repo', recording: Effect.andThen(record, answer), snapshot, recorded: answer })

  return { state, gate, started, record, read }
})

/** The real spawner, keeping the arguments of each `jj` started. */
const recordingSpawner = (calls: Array<ReadonlyArray<string>>) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, spawner =>
      ChildProcessSpawner.make(command => {
        if (command._tag === 'StandardCommand') calls.push(command.args.map(String))
        return spawner.spawn(command)
      }),
    ),
  )

const lockFree = (args: ReadonlyArray<string>) => args.includes('--ignore-working-copy')

describe('reads of one folder share its recording', () => {
  it.effect('twenty reads that arrive during a recording wait for one more, and see the edit made before they asked', () =>
    Effect.gen(function* () {
      const folder = yield* fakeFolder
      const first = yield* Effect.forkChild(folder.read())
      yield* Deferred.await(folder.started)
      folder.state.edits = 1
      const later = yield* Effect.forEach(Array.from({ length: 20 }), () => Effect.forkChild(folder.read(), { startImmediately: true }))
      yield* Deferred.succeed(folder.gate, undefined)

      assert.strictEqual(yield* Fiber.join(first), 0, 'the first read recorded before the edit')
      assert.deepStrictEqual(new Set(yield* Effect.forEach(later, Fiber.join)), new Set([1]), 'every later read sees it')
      assert.strictEqual(folder.state.recordings, 2)

      yield* folder.read()
      assert.strictEqual(folder.state.recordings, 3, 'an idle folder records again for the next read')
    }),
  )

  it.effect('a read that waited for another one says for how long, and a read that found the folder idle says nothing', () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.Span> = []
      const tracer = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          spans.push(span)
          return span
        },
      })
      const folder = yield* fakeFolder
      const first = yield* Effect.forkChild(Effect.withTracer(folder.read(), tracer))
      yield* Deferred.await(folder.started)
      const later = yield* Effect.forkChild(Effect.withTracer(folder.read(), tracer), { startImmediately: true })
      yield* TestClock.adjust('6 seconds')
      yield* Deferred.succeed(folder.gate, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(later)

      const reads = spans.filter(span => span.name === 'jj recorded read')
      assert.deepStrictEqual(
        reads.map(span => span.attributes.get('waited.ms')),
        [undefined, 6_000],
      )
    }),
  )

  it.effect('a caller that goes away cuts neither the recording nor the reads behind it', () =>
    Effect.gen(function* () {
      const folder = yield* fakeFolder
      const first = yield* Effect.forkChild(folder.read())
      yield* Deferred.await(folder.started)
      folder.state.edits = 1
      const gone = yield* Effect.forkChild(folder.read(), { startImmediately: true })
      const stays = yield* Effect.forkChild(folder.read(), { startImmediately: true })
      yield* Fiber.interrupt(first)
      yield* Fiber.interrupt(gone)
      yield* Deferred.succeed(folder.gate, undefined)

      assert.strictEqual(yield* Fiber.join(stays), 1)
      assert.strictEqual(folder.state.recordings, 2)
    }),
  )

  it.effect('a shared recording that fails fails the reads that waited for it, and the next read starts afresh', () =>
    Effect.gen(function* () {
      const folder = yield* fakeFolder
      const first = yield* Effect.forkChild(folder.read(Effect.fail('stale')))
      yield* Deferred.await(folder.started)
      const waited = yield* Effect.forkChild(Effect.flip(folder.read(Effect.fail('stale'))), { startImmediately: true })
      yield* Deferred.succeed(folder.gate, undefined)

      yield* Fiber.join(first)
      assert.strictEqual(yield* Fiber.join(waited), 'stale')
      yield* folder.read()
      assert.strictEqual(folder.state.recordings, 2)
    }),
  )
})

describe('jj reads of one folder', () => {
  it.live(
    'thirty reads at once take the lock at most twice per burst, and each sees the file written just before it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* initRepo
        const calls: Array<ReadonlyArray<string>> = []
        const jj = yield* makeJj({ command: yield* executable('jj'), environment: jjEnvironment }).pipe(Effect.provide(recordingSpawner(calls)))
        const kinds = [['status'], ['diff', '--summary', '-r', '@'], ['file', 'list', '-r', '@']] as const

        const missed = yield* Effect.forEach(
          Array.from({ length: 30 }, (_, index) => index),
          index =>
            Effect.gen(function* () {
              const name = `edit-${index}.txt`
              yield* fs.writeFileString(path.join(root, name), `${index}\n`)
              const answer = yield* jj.text(kinds[index % kinds.length] ?? ['status'], { cwd: root })

              return answer.includes(name) ? [] : [name]
            }),
          { concurrency: 'unbounded' },
        )
        assert.deepStrictEqual(missed.flat(), [], 'no read missed its own edit')
        assert.isAtMost(calls.filter(args => !lockFree(args)).length, 4, 'thirty reads, a handful of recordings')

        calls.length = 0
        const answers = yield* Effect.forEach(Array.from({ length: 12 }), () => jj.text(['status'], { cwd: root }), { concurrency: 'unbounded' })
        assert.strictEqual(new Set(answers).size, 1)
        assert.strictEqual(calls.filter(args => !lockFree(args)).length, 2, 'one running, one shared by the eleven behind it')

        calls.length = 0
        assert.strictEqual(yield* jj.text(['status'], { cwd: root }), answers[0], 'a read alone answers the same text')
        assert.strictEqual(calls.length, 1, 'and costs the one process it always did')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a stale working copy refuses every read with the same cause and its own command',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const other = `${root}-threads`
        yield* jj.text(['workspace', 'add', '--name', 'other', other], { cwd: root })
        yield* fs.writeFileString(path.join(other, 'a.txt'), 'a\n')
        yield* jj.text(['status'], { cwd: other })
        // The project's own workspace rewrites the other one's files away: its folder no longer matches its revision.
        yield* jj.text(['restore', '--from', 'main', '--into', 'other@'], { cwd: root })

        const failures = yield* Effect.forEach(Array.from({ length: 6 }), () => Effect.flip(jj.text(['status'], { cwd: other })), {
          concurrency: 'unbounded',
        })
        const said = [...new Set(failures.map(failure => [failure.kind, failure.command, failure.hint, failure.message].join(' | ')))]
        assert.deepStrictEqual(said, [said[0]], 'the read that waited says what the read that recorded says')
        assert.match(said[0] ?? '', /^stale-working-copy \| \S*jj status \|/u)
      }).pipe(Effect.provide(services)),
    30_000,
  )
})
