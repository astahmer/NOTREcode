import { type FileChangeStamp, FileStamp, isRacyStamp, sameFileStamp } from '@notrecode/host'
import { Clock, Deferred, type Duration, Effect, FileSystem, Layer, Option, Path, PubSub, Ref, Schema, Semaphore, Stream } from 'effect'
import {
  ConfigStore,
  ConfigStoreFailure,
  type ConfigStoreShape,
  type ConfigTarget,
  type ConfigUnwatched,
  type JsonObject,
} from '@notrecode/runtime-contracts/services'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const JsonObjectFromString = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

/** A document read this close to its file's last change is read again: a second write in one clock tick keeps the stamp. */
const racyWindowNanos = 2_000_000_000n

/** A parsed document and the stamp its file had just before it was read. */
interface KeptDocument {
  readonly stamp: FileChangeStamp
  readonly document: JsonObject
}

const encode = (document: JsonObject) => `${JSON.stringify(document, null, 2)}\n`

const profilePrefix = (project: string | null) => `profile:${project ?? '~'}:`

const keyOf = (target: ConfigTarget) => {
  switch (target.scope) {
    case 'installation':
      return 'installation'
    case 'project':
      return `project:${target.project}`
    case 'thread':
      return `thread:${target.thread}`
    case 'profile':
      return `${profilePrefix(target.project)}${target.name}`
  }
}

/**
 * The directory one watcher watches for `directory`, or `none` when there is nothing to watch yet. A directory that does
 * not exist is picked up through its parent (a fresh installation's home appears later); a directory whose parent does
 * not exist either has nothing to watch, and watching a path that is not there only produces a warning: a project
 * without `.notrecode` is the normal case, and `.notrecode/profiles` sits under a parent nobody created.
 */
export const watchTargetOf = (options: {
  readonly directory: string
  readonly parent: string
  readonly exists: boolean
  readonly parentExists: boolean
}): Option.Option<string> => {
  if (options.exists) return Option.some(options.directory)
  if (options.parent === options.directory) return Option.none()
  return options.parentExists ? Option.some(options.parent) : Option.none()
}

/** One reader's view of a watcher: its changes and its stamp look, kept apart from every other reader's. */
interface WatchRead {
  readonly changes: Stream.Stream<ConfigTarget>
  readonly look: Effect.Effect<ReadonlyArray<ConfigTarget>>
}

/** One directory's watcher: the signal that it can buffer them, and a fresh read of its changes for each reader. */
interface Watch {
  readonly ready: Effect.Effect<void>
  readonly read: () => WatchRead
}

/**
 * The writes a store announces to whoever reads its `changes`. A stream subscribes when its reader first pulls, which can
 * be some milliseconds after the reader was started (`Stream.debounce` pulls from a fiber of its own), and a write
 * published before that reaches nobody. `subscribed` completes once a reader is subscribed: every store's `armed` waits
 * for it.
 */
export const makeWriteAnnouncements = Effect.gen(function* () {
  // audit-justified unbounded-queue: one notification per config write, at human speed; a dropped one would leave a scope unreloaded
  const written = yield* PubSub.unbounded<ConfigTarget>()
  const subscribed = yield* Deferred.make<void>()

  return {
    announce: (target: ConfigTarget) => PubSub.publish(written, target),
    changes: Stream.unwrap(
      PubSub.subscribe(written).pipe(
        Effect.tap(() => Deferred.succeed(subscribed, undefined)),
        Effect.map(subscription => Stream.fromSubscription(subscription)),
      ),
    ),
    subscribed: Deferred.await(subscribed),
  }
})

export interface FileConfigStoreOptions {
  readonly home: string
  /** Where thread documents live (`<dataDir>/config/threads`). Default `<home>/data`. */
  readonly dataDir?: string
  /** The project whose `.notrecode/config.json` is watched for outside edits; `null` or omitted watches the installation only. */
  readonly watchProject?: string | null
  /** How often the watched documents' stamps are looked at beside the watcher, for an event that comes late or never. Default: 1 second. */
  readonly lookEvery?: Duration.Input
}

/**
 * The default store: installation `<home>/config.json`, project `<project>/.notrecode/config.json`, thread
 * `<dataDir>/config/threads/<thread>.json`, profiles under `<home>/profiles` and `<project>/.notrecode/profiles`. Writes go
 * through a temporary file and a rename, so a reader never sees half a document; `changes` watches the installation and
 * project directories and both profile directories for edits made with any editor.
 */
const makeFileConfigStore = Effect.fn('file config store make')(function* (options: FileConfigStoreOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const written = yield* makeWriteAnnouncements
  const editing = yield* Semaphore.make(1)
  /** The directories whose watcher could not install, with why: read at `armed`, reported by the runtime. */
  const unwatched = yield* Ref.make<ReadonlyArray<ConfigUnwatched>>([])
  const stamps = yield* FileStamp
  const lookEvery = options.lookEvery ?? '1 second'
  /** The documents read so far, by file. One is answered only while its file's stamp, taken at that very read, is the same. */
  const kept = new Map<string, KeptDocument>()
  const dataDir = options.dataDir ?? path.join(options.home, 'data')
  const profileDirectory = (project: string | null) => (project === null ? path.join(options.home, 'profiles') : path.join(project, '.notrecode', 'profiles'))
  const location = (target: ConfigTarget) => {
    switch (target.scope) {
      case 'installation':
        return path.join(options.home, 'config.json')
      case 'project':
        return path.join(target.project, '.notrecode', 'config.json')
      case 'thread':
        return path.join(dataDir, 'config', 'threads', `${target.thread.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
      case 'profile':
        return path.join(profileDirectory(target.project), `${target.name.replace(/[^a-z0-9-]/g, '_')}.json`)
    }
  }
  const failure = (file: string, verb: 'read' | 'write') => (error: { readonly message: string }) =>
    new ConfigStoreFailure({
      location: file,
      reason: verb === 'read' ? 'unreadable' : 'unwritable',
      message: `could not ${verb} ${file}: ${error.message}`,
      hint: `Check that ${file} is readable and writable and holds one JSON object; move it away to start from defaults.`,
    })
  /**
   * One directory's edits, mapped to the target they belong to. When the directory does not exist yet, its parent is
   * watched until the directory's own name appears there and the watcher then re-arms at the directory: a boot of a
   * fresh installation has no home until the first write creates it, and a file inside a directory is not an event in
   * its parent, so a directory only ever "appearing" would leave that first edit waiting for a restart.
   *
   * The parent has to exist too: a project without a `.notrecode` is the normal case, and its `.notrecode/profiles`
   * directory has a parent that is not there yet, so watching it failed and warned about a directory the user now has
   * to wonder about. A directory with nothing to watch stays unwatched and quiet.
   */
  const watchFiles = (directory: string, targetOf: (fileName: string) => Option.Option<ConfigTarget>) =>
    Effect.gen(function* () {
      const exists = yield* Effect.orElseSucceed(fs.exists(directory), () => false)
      const parent = path.dirname(directory)
      const name = path.basename(directory)
      const parentExists = yield* Effect.orElseSucceed(fs.exists(parent), () => false)
      const target = watchTargetOf({ directory, parent, exists, parentExists })
      if (Option.isNone(target)) return { ready: Effect.void, read: () => ({ changes: Stream.empty, look: Effect.succeed([]) }) } satisfies Watch
      // A watcher installs on the first pull and reports when it can buffer (`onReady`): reading `changes` is that
      // pull, so `armed` resolves only once something reads the store, and an edit saved after it is always seen.
      const installed = yield* Deferred.make<void>()
      /** One directory's raw events, whoever ends up watching it. */
      const events = (watching: string) =>
        fs.watch(watching, { onReady: () => Deferred.doneUnsafe(installed, Effect.void) }).pipe(
          Stream.catchTag('PlatformError', error =>
            Stream.drain(
              Stream.fromEffect(
                // A directory that is not there yet has nothing to watch, so its absence is not a fault; a watcher
                // that leaves a directory which exists costs the live edits the user expects.
                error.reason._tag === 'NotFound'
                  ? Effect.void
                  : Ref.update(unwatched, current => [
                      ...current,
                      { directory: watching, reason: error.message, recovery: 'edits apply at the next `notre config set` or restart' },
                    ]),
              ),
            ),
          ),
          // A watcher that ended is not one to wait for: a failed install arms the store instead of hanging boot.
          Stream.ensuring(Deferred.succeed(installed, undefined)),
        )
      const read = (): WatchRead => {
        type StampNow = ReturnType<typeof stamps.stampNow>
        /** The last stamp seen of each document (by file), and of the directory itself. */
        const seen = new Map<string, StampNow>()
        let directorySeen: StampNow | undefined
        let listed: ReadonlyArray<string> | undefined
        /** Unknown never changed; nothing in `seen` reads as Absent, and Present to Present compares the stamps. */
        const differs = (previous: StampNow | undefined, next: StampNow) => {
          if (next._tag === 'Unknown') return false
          const was = previous ?? { _tag: 'Absent' as const }
          if (next._tag === 'Absent') return was._tag === 'Present'
          return was._tag !== 'Present' || !sameFileStamp(was.stamp, next.stamp)
        }
        /** Compares a stamp already taken with the last one seen and stores it: whether the document moved. */
        const moved = (file: string, now: StampNow) => {
          const was = seen.get(file)
          seen.set(file, now)
          return differs(was, now)
        }
        /**
         * The documents whose stamp changed since the last look: a new, a replaced, an edited in place and a removed one
         * are each reported once, and an invalid file only when its stamp changes. A look reads no document, takes each
         * stamp once, and lists the directory again only when its own stamp changed, so an idle look is a few `lstat`
         * calls and no listing. An `Unknown` stamp publishes nothing.
         */
        const look: Effect.Effect<ReadonlyArray<ConfigTarget>> = Effect.gen(function* () {
          const directoryNow = stamps.stampNow(directory)
          if (listed === undefined || differs(directorySeen, directoryNow)) {
            const entries = yield* Effect.orElseSucceed(fs.readDirectory(directory), (): ReadonlyArray<string> => [])
            listed = entries.filter(entry => Option.isSome(targetOf(entry)))
          }
          if (directoryNow._tag !== 'Unknown') directorySeen = directoryNow
          const changed: Array<ConfigTarget> = []
          const candidates = new Set<string>((listed ?? []).map(fileName => path.join(directory, fileName)))
          for (const file of seen.keys()) candidates.add(file)
          for (const file of candidates) {
            const target = targetOf(path.basename(file))
            if (Option.isNone(target)) continue
            const now = stamps.stampNow(file)
            if (now._tag === 'Unknown') continue
            if (moved(file, now)) changed.push(target.value)
          }

          return changed
        })
        /** What the edits of `watching` itself stand for: only that directory's own entries, never a nested file. */
        const targetsIn = (watching: string) =>
          events(watching).pipe(
            Stream.flatMap(event => {
              const fileName = path.basename(event.path)
              return Option.match(targetOf(fileName), {
                onNone: () => Stream.empty,
                // A stamp already in `seen` is dropped: the runtime reads the documents 50 ms after a target is published
                // (`Stream.debounce` in profiles.ts), so it reads what a second write in the same clock tick left.
                onSome: target => {
                  const file = path.join(watching, fileName)
                  return Stream.fromEffect(
                    Effect.sync(() => {
                      const now = stamps.stampNow(file)
                      // An `Unknown` stamp publishes: a host that cannot tell keeps the watcher's word.
                      return now._tag === 'Unknown' || moved(file, now) ? [target] : []
                    }),
                  ).pipe(Stream.flatMap(Stream.fromIterable))
                },
              })
            }),
          )
        /**
         * The documents already inside the directory when its own watcher starts. One write can create the directory and
         * its `config.json`, and that file is there before the watcher on the directory could buffer, so it would never
         * be reported: publishing what is present closes that window. It runs together with the events, so a save that
         * lands between the listing and the install is still seen by one of the two.
         */
        const alreadyThere = Stream.fromEffect(
          Effect.map(
            Effect.orElseSucceed(fs.readDirectory(directory), (): ReadonlyArray<string> => []),
            entries =>
              entries.flatMap(entry =>
                Option.match(targetOf(entry), {
                  onNone: (): ReadonlyArray<ConfigTarget> => [],
                  onSome: target => {
                    const file = path.join(directory, entry)
                    const now = stamps.stampNow(file)
                    return now._tag === 'Unknown' || moved(file, now) ? [target] : []
                  },
                }),
              ),
          ),
        ).pipe(Stream.flatMap(Stream.fromIterable))
        const changes = exists
          ? // The same window the branch below closes: a watcher only buffers once armed, and `onReady` fires after a save
            // can already have landed (`live-config.test.ts` on m1, 2026-12-14: written 1 ms after `armed`, never seen).
            // Publishing what is on disk when it arms costs one listing; a save that lands between the listing and the
            // buffering is still seen by the events beside it. An empty `seen` publishes every document present.
            Stream.merge(alreadyThere, targetsIn(directory))
          : events(parent).pipe(
              // The parent reports that an entry named after the directory appeared, and nothing about the files
              // inside it: that one event is the signal to watch the directory itself from here on.
              Stream.filter(event => path.basename(event.path) === name),
              Stream.take(1),
              Stream.drain,
              Stream.concat(Stream.merge(alreadyThere, targetsIn(directory))),
            )
        return { changes, look }
      }

      return { ready: Deferred.await(installed), read } satisfies Watch
    })
  const watchConfig = (directory: string, target: ConfigTarget) =>
    watchFiles(directory, fileName => (fileName === 'config.json' ? Option.some(target) : Option.none()))
  /** An editor's save of `<dir>/profiles/<name>.json`, so a hand-edited profile applies without a config write. */
  const watchProfiles = (directory: string, project: string | null) =>
    watchFiles(directory, fileName =>
      fileName.endsWith('.json') && !fileName.startsWith('.')
        ? Option.some<ConfigTarget>({ scope: 'profile', name: fileName.slice(0, -'.json'.length), project })
        : Option.none(),
    )
  /** The directories outside edits land in: the installation and its profiles, plus the project's when one is watched. */
  const watches =
    options.watchProject === undefined || options.watchProject === null
      ? [watchConfig(options.home, { scope: 'installation' }), watchProfiles(path.join(options.home, 'profiles'), null)]
      : [
          watchConfig(options.home, { scope: 'installation' }),
          watchProfiles(path.join(options.home, 'profiles'), null),
          watchConfig(path.join(options.watchProject, '.notrecode'), { scope: 'project', project: options.watchProject }),
          watchProfiles(path.join(options.watchProject, '.notrecode', 'profiles'), options.watchProject),
        ]
  const watched = yield* Effect.all(watches)
  /**
   * The stamps beside the watchers, one loop for the whole store: macOS 26.5.1, load 11 to 18 on 10 cores, 2026-12-27,
   * a watcher in another process saw the same edit 0.6 s to 40 s late. It runs only while `changes` is read, so a
   * store nobody watches takes no stamp.
   */
  const looking = (reads: ReadonlyArray<WatchRead>) =>
    Stream.tick(lookEvery).pipe(
      Stream.drop(1),
      Stream.mapEffect(() =>
        Effect.map(
          Effect.forEach(reads, read => read.look),
          all => all.flat(),
        ),
      ),
      Stream.flatMap(targets => Stream.fromIterable(targets)),
    )

  const store: ConfigStoreShape = {
    location,
    // Asked before every tool call of an agent (its thread's approval mode), so the usual answers, no document and an
    // unchanged one, never queue behind other file work for one of Node's four file threads.
    read: target =>
      Effect.gen(function* () {
        const file = location(target)
        const now = stamps.stampNow(file)
        const known = kept.get(file)
        if (now._tag === 'Present' && known !== undefined && sameFileStamp(known.stamp, now.stamp)) return Option.some(known.document)
        kept.delete(file)
        if (now._tag === 'Absent' || !(yield* fs.exists(file))) return Option.none<JsonObject>()
        const text = yield* fs.readFileString(file)

        if (text.trim() === '') return Option.some({})
        const document = yield* Schema.decodeUnknownEffect(JsonObjectFromString)(text).pipe(
          Effect.mapError(
            error =>
              new ConfigStoreFailure({
                location: file,
                reason: 'malformed',
                message: `${file}: not a JSON object (${error.message})`,
                hint: 'Fix the JSON syntax, or move the file away to start from defaults.',
              }),
          ),
        )
        // A link's own stamp says nothing about the file behind it, so a linked document is read every time.
        if (now._tag === 'Present' && now.stamp.kind === 'File' && !isRacyStamp(now.stamp, yield* Clock.currentTimeNanos, racyWindowNanos))
          kept.set(file, { stamp: now.stamp, document })

        return Option.some(document)
      }).pipe(Effect.catchTag('PlatformError', failure(location(target), 'read'))),
    write: (target, document) =>
      Effect.gen(function* () {
        const file = location(target)
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        const temporary = `${file}.${WallClock.randomId()}.tmp`
        yield* fs.writeFileString(temporary, encode(document))
        yield* fs.rename(temporary, file)
        yield* written.announce(target)

        return document
      }).pipe(Effect.mapError(failure(location(target), 'write'))),
    changes: Stream.unwrap(
      Effect.sync(() => {
        const reads = watched.map(watch => watch.read())
        return Stream.mergeAll([written.changes, ...reads.map(read => read.changes), looking(reads)], { concurrency: 'unbounded' })
      }),
    ),
    armed: Effect.andThen(
      written.subscribed,
      Effect.forEach(watched, watch => watch.ready, { discard: true }),
    ),
    unwatched: Ref.get(unwatched),
    listProfiles: where =>
      Effect.gen(function* () {
        const directory = profileDirectory(where.project)
        if (!(yield* fs.exists(directory))) return []
        const entries = yield* fs.readDirectory(directory)

        return entries
          .filter(entry => entry.endsWith('.json'))
          .map(entry => entry.slice(0, -'.json'.length))
          .toSorted()
      }).pipe(Effect.mapError(failure(profileDirectory(where.project), 'read'))),
    remove: target =>
      Effect.gen(function* () {
        const file = location(target)
        if (yield* fs.exists(file)) yield* fs.remove(file)
        yield* written.announce(target)
      }).pipe(Effect.mapError(failure(location(target), 'write'))),
    exclusive: editing.withPermits(1),
  }
  return store
})

/** A store in memory: for tests, previews and hosts without a file system (seed it with `initial`). */
const makeMemoryConfigStore = Effect.fn('memory config store make')(function* (initial: ReadonlyArray<readonly [ConfigTarget, JsonObject]> = []) {
  const documents = yield* Ref.make(new Map(initial.map(([target, document]) => [keyOf(target), document] as const)))
  const written = yield* makeWriteAnnouncements
  const editing = yield* Semaphore.make(1)

  const store: ConfigStoreShape = {
    location: target => `memory:${keyOf(target)}`,
    read: target => Effect.map(Ref.get(documents), map => Option.fromNullishOr(map.get(keyOf(target)))),
    write: (target, document) =>
      Effect.andThen(
        Ref.update(documents, map => new Map([...map, [keyOf(target), document]])),
        Effect.as(written.announce(target), document),
      ),
    changes: written.changes,
    armed: written.subscribed,
    unwatched: Effect.succeed([]),
    listProfiles: where =>
      Effect.map(Ref.get(documents), map =>
        [...map.keys()]
          .filter(key => key.startsWith(profilePrefix(where.project)))
          .map(key => key.slice(profilePrefix(where.project).length))
          .toSorted(),
      ),
    remove: target =>
      Effect.andThen(
        Ref.update(documents, map => new Map([...map].filter(([key]) => key !== keyOf(target)))),
        written.announce(target),
      ),
    exclusive: editing.withPermits(1),
  }
  return store
})

/** The `ConfigStore` implementations shipped here, and the key a SQLite or Durable Object store files a target under (`keyOf`). */
export class ConfigStores {
  static readonly file = makeFileConfigStore
  static readonly fileLayer = (options: FileConfigStoreOptions) => Layer.effect(ConfigStore, makeFileConfigStore(options))
  static readonly memory = makeMemoryConfigStore
  static readonly memoryLayer = (initial: ReadonlyArray<readonly [ConfigTarget, JsonObject]> = []) => Layer.effect(ConfigStore, makeMemoryConfigStore(initial))
  static readonly keyOf = keyOf
  /** The key prefix every profile of the home (`null`) or a project shares. */
  static readonly profilePrefix = profilePrefix
}
