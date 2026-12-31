import { Host } from '@notrecode/host/host'
import { freeDiskBytes } from '@notrecode/storage/free-disk'
import { Sha256 } from '@notrecode/transport/sha256'
import { Clock, Context, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'

/** The free bytes a conversion leaves on the transcript's file system: 15 GiB, the retention plan's floor. A test sets its own. */
export const TranscriptFreeFloor = Context.Reference<number>('@notrecode/agent-runtimes/TranscriptFreeFloor', { defaultValue: () => 15 * 1024 ** 3 })
class TranscriptUnavailable extends Schema.TaggedError<TranscriptUnavailable>()('TranscriptUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}
const unsafe = () =>
  Effect.fail(
    new TranscriptUnavailable({ message: 'Transcript unavailable or changed.', hint: 'Check the managed profile, its locks and free space before retrying.' }),
  )
const sessionName = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu
const archiveName = /^(.+)\.jsonl\.notre-([0-9]+)-([a-f0-9]{64})\.gz$/u
const lockName = '.notre-retention-lock'
export const readerPrefix = '.notre-reader-'
/** A conversion's temporary folder: a process killed after linking the archive leaves it holding a second link. */
const tempPrefix = '.notre-convert-'
/** Making a marker and writing its `owner` are two steps: one this old with no owner lost its process between them. */
const ownerlessMs = 60_000

/** Whether the process a lock or reader marker names is gone. Whatever cannot be read leaves the marker held. */
export const staleMarker = Effect.fnUntraced(
  function* (marker: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const owner = yield* fs.readFileString(path.join(marker, 'owner')).pipe(Effect.option)
    if (Option.isSome(owner)) {
      const pid = Number(owner.value)
      return Number.isSafeInteger(pid) && pid > 0 && !(yield* (yield* Host).isAlive(pid))
    }
    const now = yield* Clock.currentTimeMillis

    return Option.exists((yield* fs.stat(marker)).mtime, mtime => now - mtime.getTime() > ownerlessMs)
  },
  Effect.orElseSucceed(() => false),
)

const markOwner = Effect.fnUntraced(function* (marker: string) {
  yield* (yield* FileSystem.FileSystem).writeFileString((yield* Path.Path).join(marker, 'owner'), String((yield* Host).pid))
})

export const managedProfile = Effect.fnUntraced(function* (home: string, profile: string) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  if (!path.isAbsolute(home) || path.dirname(profile) !== path.join(home, 'ai-accounts', 'profiles', 'claude')) return false
  const relative = path.relative(home, profile)

  return (yield* fs.realPath(profile)) === path.join(yield* fs.realPath(home), relative)
})

export const transcriptFiles = Effect.fn('transcript files list')(function* (profile: string, only?: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(profile, 'projects')
  const rows: Array<{
    file: string
    session: string
    archive: boolean
    size: number
    time: number
    stamp: string
    mode: number
    originalSize: number
    hash?: string
  }> = []
  if (!(yield* fs.exists(root))) return rows
  if ((yield* fs.lstat(root)).type !== 'Directory') return yield* unsafe()
  yield* Effect.forEach(
    yield* fs.readDirectory(root),
    folder =>
      Effect.gen(function* () {
        const directory = path.join(root, folder)
        if ((yield* fs.lstat(directory)).type !== 'Directory') return
        const names = yield* fs.readDirectory(directory)
        yield* Effect.forEach(
          names,
          name =>
            Effect.gen(function* () {
              const archive = archiveName.exec(name)
              const session = archive?.[1] ?? (name.endsWith('.jsonl') ? name.slice(0, -6) : '')
              if (!sessionName.test(session) || (only !== undefined && session !== only)) return
              const file = path.join(directory, name)
              const info = yield* fs.lstat(file)
              const size = Number(info.size)
              if (info.type !== 'File' || Option.isNone(info.mtime) || Option.isNone(info.ino) || !Option.exists(info.nlink, n => n === 1n))
                return yield* unsafe()
              const time = info.mtime.value.getTime()
              const originalSize = archive ? Number(archive[2]) : size
              if (!Number.isSafeInteger(originalSize)) return yield* unsafe()
              rows.push({
                file,
                session,
                archive: !!archive,
                size,
                time,
                stamp: [info.ino.value, time, size].join('-'),
                mode: info.mode & 0o777,
                originalSize,
                ...(archive?.[3] ? { hash: archive[3] } : {}),
              })
            }),
          { discard: true },
        )
      }),
    { discard: true },
  )

  return rows
})
type Entry = Effect.Success<ReturnType<typeof transcriptFiles>>[number]

const transform = Effect.fn('transcript stream')(function* (file: string, unpack: boolean, limit: number, destination?: FileSystem.File) {
  const fs = yield* FileSystem.FileSystem
  const hash = Sha256.hasher()
  let bytes = 0
  const source = yield* Stream.toReadableStreamEffect(fs.stream(file))
  const codec = unpack ? new DecompressionStream('gzip') : new CompressionStream('gzip')
  // SAFETY: Web codecs accept BufferSource, including the byte chunks the file stream emits.
  const converted = source.pipeThrough(codec as ReadableWritablePair<Uint8Array, Uint8Array>)
  yield* Stream.runForEach(
    Stream.fromReadableStream({
      evaluate: () => converted,
      onError: () => new TranscriptUnavailable({ message: 'Cannot decode transcript.', hint: 'Keep the original and retry.' }),
    }),
    chunk =>
      Effect.gen(function* () {
        bytes += chunk.length
        if (bytes > limit) return yield* unsafe()
        hash.update(chunk)
        if (destination) yield* destination.writeAll(chunk)
      }),
  )

  return { bytes, hash: hash.digestHex() }
})

const fingerprint = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const hash = Sha256.hasher()
  yield* Stream.runForEach(fs.stream(file), chunk => Effect.sync(() => hash.update(chunk)))

  return hash.digestHex()
})

const unchanged = Effect.fnUntraced(function* (entry: Entry) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* fs.lstat(entry.file)
  if (
    info.type !== 'File' ||
    !Option.exists(info.nlink, n => n === 1n) ||
    Option.isNone(info.ino) ||
    Option.isNone(info.mtime) ||
    [info.ino.value, info.mtime.value.getTime(), info.size].join('-') !== entry.stamp
  )
    return yield* unsafe()
})

// A matching filename alone cannot establish that this is a managed archive.
export const expireTranscript = Effect.fn('transcript expire')(function* (entry: Entry) {
  if (!entry.archive || !entry.hash) return yield* unsafe()
  const check = yield* transform(entry.file, true, entry.originalSize)
  if (check.hash !== entry.hash || check.bytes !== entry.originalSize) return yield* unsafe()
  yield* unchanged(entry)
  yield* (yield* FileSystem.FileSystem).remove(entry.file)
})

export const convertTranscript = Effect.fn('transcript convert')(function* (entry: Entry) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = path.dirname(entry.file)
  if ((yield* freeDiskBytes(dir)) < (yield* TranscriptFreeFloor) + entry.originalSize + 1024 * 1024) return yield* unsafe()
  const temp = yield* fs.makeTempFileScoped({ directory: dir, prefix: tempPrefix })
  const expected = entry.hash ?? (yield* fingerprint(entry.file))
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(temp, { flag: 'w' })
      const result = yield* transform(entry.file, entry.archive, entry.originalSize, handle)
      yield* handle.sync

      return result
    }),
  )
  const check = entry.archive ? { bytes: output.bytes, hash: yield* fingerprint(temp) } : yield* transform(temp, true, entry.originalSize)
  if (check.hash !== expected || check.bytes !== entry.originalSize) return yield* unsafe()
  const plain = path.join(dir, entry.session + '.jsonl')
  const target = entry.archive ? plain : plain + '.notre-' + entry.size + '-' + expected + '.gz'
  yield* fs.chmod(temp, entry.mode)
  yield* fs.utimes(temp, entry.time / 1000, entry.time / 1000)
  yield* unchanged(entry)
  if (!entry.archive && (yield* fingerprint(entry.file)) !== expected) return yield* unsafe()
  // An exclusive hard link publishes only a complete file and cannot replace a concurrently created destination.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      yield* fs.link(temp, target)
      yield* fs.remove(entry.file)
    }),
  )
}, Effect.scoped)

/**
 * Removes a stale lock while holding a second marker, so two launches that both judged it stale cannot remove the lock
 * the first of them took afterwards: the second judges it again under that marker and finds a living owner.
 */
const takeOver = Effect.fnUntraced(function* (lock: string) {
  const fs = yield* FileSystem.FileSystem
  const guard = lock + '.takeover'
  if (yield* staleMarker(guard)) yield* fs.remove(guard, { recursive: true }).pipe(Effect.ignore)

  return yield* Effect.acquireUseRelease(
    fs.makeDirectory(guard),
    () => Effect.tap(staleMarker(lock), gone => (gone ? fs.remove(lock, { recursive: true }) : Effect.void)),
    () => fs.remove(guard).pipe(Effect.ignore),
  ).pipe(Effect.orElseSucceed(() => false))
})

/** Takes the profile's retention lock, then removes what a conversion killed midway left: nobody else converts while it is held. */
export const lockProfile = Effect.fnUntraced(function* (profile: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lock = path.join(profile, lockName)
  const take = fs.makeDirectory(lock)
  yield* Effect.acquireRelease(
    take.pipe(
      Effect.catch(error =>
        error.reason._tag === 'AlreadyExists' ? Effect.flatMap(takeOver(lock), gone => (gone ? take : Effect.fail(error))) : Effect.fail(error),
      ),
    ),
    () => fs.remove(lock, { recursive: true }).pipe(Effect.ignore),
  )
  yield* markOwner(lock)
  const root = path.join(profile, 'projects')
  for (const folder of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed((): string[] => []))) {
    const directory = path.join(root, folder)
    const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []))
    for (const name of names.filter(name => name.startsWith(tempPrefix))) yield* fs.remove(path.join(directory, name), { recursive: true }).pipe(Effect.ignore)
  }
})

/**
 * A conversion killed between linking the new copy and removing the old one leaves both. When the plain file holds exactly
 * what the archive's name records, the archive is the redundant one.
 */
const settleDuplicate = Effect.fnUntraced(function* (matches: ReadonlyArray<Entry>) {
  const path = yield* Path.Path
  const plain = matches.find(entry => !entry.archive)
  const archive = matches.find(entry => entry.archive)
  if (
    matches.length !== 2 ||
    !plain ||
    !archive?.hash ||
    path.dirname(plain.file) !== path.dirname(archive.file) ||
    plain.size !== archive.originalSize ||
    (yield* fingerprint(plain.file)) !== archive.hash
  )
    return yield* unsafe()
  yield* unchanged(archive)
  yield* (yield* FileSystem.FileSystem).remove(archive.file)

  return [plain]
})

export const holdTranscript = Effect.fn('transcript hold')(function* (home: string | null, profile: string | undefined, args: readonly string[]) {
  if (!home || !profile || !(yield* managedProfile(home, profile))) return
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lease = path.join(profile, readerPrefix + globalThis.crypto.randomUUID())
  const index = args.indexOf('--resume')
  const session = index < 0 ? undefined : args[index + 1]
  yield* Effect.acquireRelease(
    Effect.scoped(
      Effect.gen(function* () {
        yield* lockProfile(profile)
        if (session && sessionName.test(session)) {
          const found = (yield* transcriptFiles(profile, session)).filter(entry => entry.session === session)
          const matches = found.length > 1 ? yield* settleDuplicate(found) : found
          if (matches[0]?.archive) yield* convertTranscript(matches[0])
        }
        yield* fs.makeDirectory(lease)
        yield* markOwner(lease)
      }),
    ),
    () => fs.remove(lease, { recursive: true }).pipe(Effect.ignore),
  )
})
