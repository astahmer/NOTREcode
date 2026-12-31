import type { ConfigTarget } from '@notrecode/runtime-contracts/services'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { ConfigStores } from '../src/config-store.ts'
import { platform, scratch } from './harness.ts'

/**
 * A file system whose watchers arm at once and then report only what the test offers. macOS can report a watched
 * directory late or never (plans/17 CW1), so a case that checks what the store does without a platform event owns the
 * signal instead of waiting for the operating system's.
 */
const controlledWatch = (
  listening: ReadonlyMap<string, Queue.Queue<FileSystem.WatchEvent>>,
  onWatch?: (path: string, state: 'acquired' | 'released') => void,
) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, real => ({
      ...real,
      watch: (path: string, options?: { readonly onReady?: (() => void) | undefined }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Effect.sync(() => {
              onWatch?.(path, 'acquired')
              options?.onReady?.()
            })
            const queue = listening.get(path)

            return (queue === undefined ? Stream.never : Stream.fromQueue(queue)).pipe(Stream.ensuring(Effect.sync(() => onWatch?.(path, 'released'))))
          }),
        ),
    })),
  )

/**
 * A store whose directory is not there yet follows that directory's parent, and the parent reports one thing only: an
 * entry with the directory's own name appeared. The document inside it is a file the parent never reports, because
 * watching a directory is not recursive — so unless the store re-arms at the directory itself, the first
 * `.notrecode/config.json` a person or another process writes is never applied: a fresh installation's first
 * configuration waited for a restart.
 */

/** The next target the store publishes, or a failure naming what should have arrived: a bounded watchdog, not a sleep. */
const nextTarget = (events: Queue.Queue<ConfigTarget>, expected: string) =>
  Queue.take(events).pipe(
    Effect.timeoutOption('5 seconds'),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.die(new Error(`no config change arrived: expected ${expected} within 5 s`)),
        onSome: target => Effect.succeed(target),
      }),
    ),
  )

/** What the store published while nothing that belongs to it happened: an empty answer at a bounded deadline. */
const nothingArrived = (events: Queue.Queue<ConfigTarget>) => Effect.map(Queue.take(events).pipe(Effect.timeoutOption('500 millis')), Option.isNone)

/**
 * Waits for the store to go quiet. A target means "this document may have changed", so the file the store was armed on
 * can be published twice — once from the directory's contents and once from the event that created it — and a repeat is
 * not a change. Draining them here keeps the next target the one the test caused.
 */
const settle = (events: Queue.Queue<ConfigTarget>): Effect.Effect<void> =>
  Queue.take(events).pipe(Effect.timeoutOption('500 millis'), Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: () => settle(events) })))

describe('a config store whose watched directory is not there yet', () => {
  // Live clock: the watchers are real file-system ones, and the watchdog is a real deadline, not a test-clock one.
  it.live(
    're-arms at the project .notrecode directory and reports the config file that appeared with it, then its next edit',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const notrecode = path.join(dirs.project, '.notrecode')
          const configFile = path.join(notrecode, 'config.json')
          const store = yield* ConfigStores.file({ home: dirs.home, watchProject: dirs.project })
          const events = yield* Queue.unbounded<ConfigTarget>()
          yield* Effect.forkScoped(store.changes.pipe(Stream.runForEach(target => Queue.offer(events, target))))
          // The parent is what exists, so it is the watcher that arms; the store buffers outside edits from here.
          yield* store.armed

          // A project that never had `.notrecode` is the normal case: an unrelated file and directory in the same parent
          // are not a configuration change, and the parent event for them names neither `.notrecode` nor `config.json`.
          yield* fs.writeFileString(path.join(dirs.project, 'README.md'), '# project\n')
          yield* fs.makeDirectory(path.join(dirs.project, 'notes'))
          assert.isTrue(yield* nothingArrived(events), 'a sibling file and directory published no config change')

          // The first configuration of this project, written from outside in one go: the directory and its document.
          yield* fs.makeDirectory(notrecode, { recursive: true })
          yield* fs.writeFileString(configFile, JSON.stringify({ approvals: { mode: 'auto-edit' } }))
          assert.deepStrictEqual(yield* nextTarget(events, 'the project target for the first .notrecode/config.json'), {
            scope: 'project',
            project: dirs.project,
          })

          // A second save: only a watcher on `.notrecode` itself sees an edit of a file inside it.
          yield* settle(events)
          yield* fs.writeFileString(configFile, JSON.stringify({ approvals: { mode: 'plan' } }))
          assert.deepStrictEqual(yield* nextTarget(events, 'the project target for the second edit'), {
            scope: 'project',
            project: dirs.project,
          })
        }).pipe(Effect.provide(platform)),
      ),
    // Waits on real file-system events: over 2 s when the full suite saturates the CPU, the same reason the live
    // configuration test states its own budget.
    10_000,
  )

  it.effect(
    'publishes the first project config once when a silent watcher misses the directory and the later file',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = path.join(dirs.project, '.notrecode')
        const store = yield* ConfigStores.file({ home: dirs.home, watchProject: dirs.project, lookEvery: '1 second' }).pipe(
          Effect.provide(Layer.merge(platform, controlledWatch(new Map()).pipe(Layer.provide(platform)))),
        )
        const events = yield* Queue.unbounded<ConfigTarget>()
        yield* Effect.forkScoped(store.changes.pipe(Stream.runForEach(target => Queue.offer(events, target))))
        yield* store.armed

        // The first look caches an empty directory before the writer creates its document.
        yield* fs.makeDirectory(directory, { recursive: true })
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* Queue.size(events), 0)
        yield* dirs.writeJson(path.join(directory, 'config.json'), { approvals: { mode: 'auto-edit' } })
        yield* TestClock.adjust('1 second')
        assert.deepStrictEqual(yield* Queue.take(events), { scope: 'project', project: dirs.project })
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* Queue.size(events), 0)
      }).pipe(Effect.provide(platform)),
  )

  it.effect(
    'picks up a fresh installation home the same way: its first config.json arrives once the home appears',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // The home directory itself does not exist yet; its parent, the temp root, does. The watcher reports nothing:
        // the store's stamp check publishes the new home's first document anyway.
        const store = yield* ConfigStores.file({ home: dirs.home, lookEvery: '1 second' }).pipe(
          Effect.provide(Layer.merge(platform, controlledWatch(new Map()).pipe(Layer.provide(platform)))),
        )
        const events = yield* Queue.unbounded<ConfigTarget>()
        yield* Effect.forkScoped(store.changes.pipe(Stream.runForEach(target => Queue.offer(events, target))))
        yield* store.armed

        yield* dirs.writeJson(dirs.installationFile, { approvals: { mode: 'auto-edit' } })
        yield* TestClock.adjust('1 second')
        assert.deepStrictEqual(yield* Queue.take(events), { scope: 'installation' })
      }).pipe(Effect.provide(platform)),
    10_000,
  )

  it.live(
    'keeps watching a directory that was already there, and publishes nothing for another file inside it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dirs = yield* scratch
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const notrecode = path.join(dirs.project, '.notrecode')
          // This project already has its `.notrecode`, so the store watches it directly: no parent phase at all.
          yield* dirs.writeJson(dirs.projectFile, { approvals: { mode: 'auto-edit' } })
          const store = yield* ConfigStores.file({ home: dirs.home, watchProject: dirs.project })
          const events = yield* Queue.unbounded<ConfigTarget>()
          yield* Effect.forkScoped(store.changes.pipe(Stream.runForEach(target => Queue.offer(events, target))))
          yield* store.armed
          // macOS's FSEvents delivers the config.json write made just before the watcher armed after it armed (macOS 27
          // every time): drain it, so the README write below is the only thing that can publish.
          yield* settle(events)

          yield* fs.writeFileString(path.join(notrecode, 'README.md'), 'not a configuration\n')
          assert.isTrue(yield* nothingArrived(events), 'a file next to config.json published no config change')

          yield* fs.writeFileString(dirs.projectFile, JSON.stringify({ approvals: { mode: 'plan' } }))
          assert.deepStrictEqual(yield* nextTarget(events, 'the project target for an edit of an existing .notrecode'), {
            scope: 'project',
            project: dirs.project,
          })
        }).pipe(Effect.provide(platform)),
      ),
    10_000,
  )

  it.effect(
    'releases both watchers with the store scope: a save afterwards publishes nothing and no finalizer throws',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const notrecode = path.join(dirs.project, '.notrecode')
        const configFile = path.join(notrecode, 'config.json')
        const projectEvents = yield* Queue.unbounded<FileSystem.WatchEvent>()
        const listening = new Map<string, Queue.Queue<FileSystem.WatchEvent>>([
          [dirs.project, projectEvents],
          [notrecode, yield* Queue.unbounded<FileSystem.WatchEvent>()],
        ])
        const acquired: Array<string> = []
        let released = 0
        const store = yield* ConfigStores.file({ home: dirs.home, watchProject: dirs.project, lookEvery: '1 second' }).pipe(
          Effect.provide(
            Layer.merge(
              platform,
              controlledWatch(listening, (watched, state) => {
                if (state === 'acquired') acquired.push(watched)
                else released += 1
              }).pipe(Layer.provide(platform)),
            ),
          ),
        )
        const events = yield* Queue.unbounded<ConfigTarget>()
        // A consumer whose own scope ends: the parent watcher and the one it re-arms into are acquired in it, so both
        // are released here, and the file it was following is nobody's to report after that.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(store.changes.pipe(Stream.runForEach(target => Queue.offer(events, target))))
            yield* store.armed
            yield* fs.makeDirectory(notrecode, { recursive: true })
            yield* fs.writeFileString(configFile, JSON.stringify({ approvals: { mode: 'auto-edit' } }))
            // The platform says the directory appeared; the child watcher arms and lists what is inside.
            yield* Queue.offer(projectEvents, { _tag: 'Update', path: notrecode })
            assert.deepStrictEqual(yield* Queue.take(events), {
              scope: 'project',
              project: dirs.project,
            })
            yield* Queue.clear(events)
          }),
        )

        assert.include(acquired, dirs.project, 'the parent watcher was installed')
        assert.include(acquired, notrecode, 'the watcher re-armed at the directory that appeared')
        assert.strictEqual(released, acquired.length, 'every watcher was released with the scope')
        yield* fs.writeFileString(configFile, JSON.stringify({ approvals: { mode: 'plan' } }))
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* Queue.size(events), 0, 'a save after the scope closed published nothing')
      }).pipe(Effect.provide(platform)),
    10_000,
  )
})
