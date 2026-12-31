import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { fsWatch } from '../src/contracts.ts'
import { workspace } from './harness.ts'

/** A platform watcher that installs and then reports nothing, the way macOS can lose an event just after Ready. */
const silentWatch = (real: FileSystem.FileSystem): FileSystem.FileSystem => ({
  ...real,
  watch: (_path, options) =>
    Stream.unwrap(
      Effect.sync(() => {
        options?.onReady?.()
        return Stream.never
      }),
    ),
})

/**
 * `fs.watch` is the Files panel's live refresh (VS Code reloads a file an agent or a build changed under it): one file or
 * one folder, `Ready` once the watcher is installed, then one `Changed` per change. A file is watched through its folder,
 * so a save by rename (most editors write a temporary file and move it over) still reports.
 */
describe('fs.watch', () => {
  it.live('reports a change to the watched file, and a new entry in a watched folder, each after Ready', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'src/a.ts': 'one', 'src/b.ts': 'other' } })
      const events = yield* Queue.unbounded<string>()
      const watchInto = (watched: string) =>
        kernel.stream(fsWatch, { path: watched }).pipe(
          Stream.runForEach(event => Queue.offer(events, `${watched} ${event._tag}`)),
          Effect.forkScoped,
        )
      const file = yield* watchInto('src/a.ts')
      assert.strictEqual(yield* Queue.take(events), 'src/a.ts Ready')
      yield* fs.writeFileString(path.join(root, 'src/b.ts'), 'not watched')
      yield* fs.writeFileString(path.join(root, 'src/a.ts.tmp'), 'two')
      yield* fs.rename(path.join(root, 'src/a.ts.tmp'), path.join(root, 'src/a.ts'))
      assert.strictEqual(yield* Queue.take(events), 'src/a.ts Changed')
      yield* Fiber.interrupt(file)
      yield* Queue.clear(events)
      yield* watchInto('src')
      assert.strictEqual(yield* Queue.take(events), 'src Ready')
      yield* fs.writeFileString(path.join(root, 'src/c.ts'), 'new')
      assert.strictEqual(yield* Queue.take(events), 'src Changed')
      const missing = yield* Effect.flip(kernel.stream(fsWatch, { path: 'gone.ts' }).pipe(Stream.runDrain))
      assert.strictEqual(missing._tag, 'FileNotFound')
    }).pipe(Effect.scoped),
  )

  it.effect('reports a change the platform watcher never announced, for a file and for a new entry in a folder', () =>
    Effect.gen(function* () {
      const { kernel, fs, path, root } = yield* workspace({ files: { 'src/a.ts': 'one', 'src/b.ts': 'other' }, fileSystem: silentWatch })
      const events = yield* Queue.unbounded<string>()
      const watchInto = (watched: string) =>
        kernel.stream(fsWatch, { path: watched }).pipe(
          Stream.runForEach(event => Queue.offer(events, `${watched} ${event._tag}`)),
          Effect.forkScoped,
        )
      const file = yield* watchInto('src/a.ts')
      assert.strictEqual(yield* Queue.take(events), 'src/a.ts Ready')
      yield* fs.writeFileString(path.join(root, 'src/a.ts'), 'two')
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Queue.take(events), 'src/a.ts Changed')
      yield* Fiber.interrupt(file)
      yield* Queue.clear(events)
      yield* watchInto('src')
      assert.strictEqual(yield* Queue.take(events), 'src Ready')
      yield* fs.writeFileString(path.join(root, 'src/c.ts'), 'new')
      yield* TestClock.adjust('1 second')
      assert.strictEqual(yield* Queue.take(events), 'src Changed')
    }).pipe(Effect.scoped),
  )
})
