import { Effect, FileSystem, Path, Schema, type PlatformError } from 'effect'
import * as Digest from 'effect/crypto/Digest'

const encoder = new TextEncoder()

/** Never part of a plugin's content: VCS metadata and installed dependencies. */
const skipped = new Set(['.git', 'node_modules', '.DS_Store'])

/** Relative POSIX paths of every file under `root`, sorted, without `.git` and `node_modules`. */
export const listFiles = Effect.fn('files list')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const out: Array<string> = []
  const walk = (relative: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const entries = yield* fs.readDirectoryEntries(path.join(root, relative))
      for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
        if (skipped.has(entry.name)) continue
        const child = relative === '' ? entry.name : `${relative}/${entry.name}`
        if (entry.type === 'Directory') yield* walk(child)
        else if (entry.type === 'File') out.push(child)
      }
    })
  yield* walk('')

  return out
})

/** `sha256-<hex>` over each file's relative path and content hash: the same tree gives the same integrity anywhere. */
export const contentHash = Effect.fn('content hash')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  const files = yield* listFiles(root)
  const lines = yield* Effect.forEach(
    files,
    file =>
      Effect.map(
        Effect.flatMap(fs.readFile(path.join(root, file)), bytes => digest.digestHex(Digest.sha256, bytes)),
        hash => `${file}\0${hash}`,
      ),
    { concurrency: 16 },
  )

  return `sha256-${yield* digest.digestHex(Digest.sha256, encoder.encode(lines.join('\n')))}`
})

/** Where an installed plugin's files live under its directory: named by the first 16 hex digits of its integrity. */
export const contentDirectory = (integrity: string) => `content/${integrity.slice('sha256-'.length, 'sha256-'.length + 16)}`

const LockIntegrities = Schema.fromJsonString(Schema.Struct({ plugins: Schema.Record(Schema.String, Schema.Struct({ integrity: Schema.String })) }))
const decodeLockIntegrities = Schema.decodeUnknownEffect(LockIntegrities)

/**
 * Admits an installed plugin's shim only while its content directory still hashes to the integrity `plugins.lock.json`
 * pins. Anything else (a file outside `<home>/plugins/<id>/`, a plugin the lock does not list) is not this check's
 * business. A tree is hashed once per integrity per process (a match is remembered, a mismatch is looked at again); the answer is a refusal reason, or `undefined` to load.
 */
export const makeLockAdmit = (home: string) => {
  const hashed = new Set<string>()
  return Effect.fn('lock admit')(function* (file: string) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const relative = path.relative(path.join(home, 'plugins'), file)
    const [id, name, ...rest] = relative.split(path.sep)
    if (relative.startsWith('..') || id === undefined || rest.length > 0 || name !== `${id}.plugin.ts`) return undefined
    const lock = path.join(home, 'plugins.lock.json')
    if (!(yield* fs.exists(lock))) return undefined
    const locked = (yield* decodeLockIntegrities(yield* fs.readFileString(lock))).plugins[id]
    if (locked === undefined) return undefined
    const key = `${id}/${locked.integrity}`
    let ok = hashed.has(key)
    if (!ok) {
      const root = path.join(home, 'plugins', id, contentDirectory(locked.integrity))
      ok = (yield* fs.exists(root)) && (yield* contentHash(root)) === locked.integrity
      // Only a match is remembered: a refused plugin is repaired in place (`notre plugins sync`) and must be looked at again.
      if (ok) hashed.add(key)
    }

    return ok
      ? undefined
      : `${id} was not loaded: its files do not match the integrity ${locked.integrity} in plugins.lock.json. Run \`notre plugins sync\` to fetch them again.`
  })
}
