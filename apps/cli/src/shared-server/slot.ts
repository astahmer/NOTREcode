import { Host } from '@notrecode/host'
import { SecureRandom } from 'effect/crypto'
import { Effect, FileSystem, type PlatformError, Option, Path, Schema } from 'effect'

/**
 * One shared-server slot: `<home>/servers/<buildKey>-<envKey>/` (0700), the files a terminal uses to find the server it
 * may attach to, and the daemon uses to claim it (plans/03-harness.md, "Shared kernel for terminal sessions").
 */
export interface SlotPaths {
  readonly directory: string
  readonly serverFile: string
  readonly token: string
  readonly serverLock: string
  readonly startLock: string
  readonly log: string
  readonly draining: string
}

/** `server.json`: written last, so its presence means the router listens and the token is on disk. Schema 2 is this layout. */
export const ServerFile = Schema.Struct({
  schema: Schema.Literal(2),
  pid: Schema.Int,
  /** Already carries `?project=<absolute path>` for the project the terminal asked for. */
  url: Schema.String,
  build: Schema.String,
  /** `null` when the server runs from a source checkout: there is no build time to compare. */
  builtAt: Schema.NullOr(Schema.Number),
  envKey: Schema.String,
  startedAt: Schema.Number,
})
export type ServerFile = typeof ServerFile.Type

/** `start.lock`: the pid that is spawning the server, and when. Nothing else reads it after `server.json` exists. */
const StartLock = Schema.Struct({ pid: Schema.Int, at: Schema.Number })

/** A lock older than this was left by a starter that died between publishing it and the server's own `server.lock`. */
const startLockStaleMs = 30_000

/**
 * How long a `start.lock` whose body has not landed may still be a starter in flight. A lock is published with `link`
 * (`publish`), so this only covers one an older build wrote in place: an exclusive open shows the name before the body.
 */
const startLockBodyGraceMs = 1_000

export const decodeServerFile = (value: unknown): Option.Option<ServerFile> => Schema.decodeUnknownOption(ServerFile)(value)

/** The slot directory and its files. `home` is the installation home (`NOTRECODE_HOME`, else `$HOME/.notrecode`). */
export const slotPaths = Effect.fn('slot paths')(function* (options: { readonly home: string; readonly build: string; readonly envKey: string }) {
  const path = yield* Path.Path

  const directory = path.join(options.home, 'servers', `${options.build}-${options.envKey}`)
  return {
    directory,
    serverFile: path.join(directory, 'server.json'),
    token: path.join(directory, 'token'),
    serverLock: path.join(directory, 'server.lock'),
    startLock: path.join(directory, 'start.lock'),
    log: path.join(directory, 'server.log'),
    draining: path.join(directory, 'draining'),
  }
})

const isMissing = (error: PlatformError.PlatformError) => error.reason._tag === 'NotFound'
const alreadyExists = (error: PlatformError.PlatformError) => error.reason._tag === 'AlreadyExists'

const readOrUndefined = Effect.fn('or undefined read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(file).pipe(Effect.catchIf(isMissing, () => Effect.succeed(undefined)))
})

/**
 * A `key` file that does not hold 32 bytes: a start was interrupted between publishing the name and its body. The key is
 * never rewritten on someone's behalf (another `notre` from this home may be using it), so the user decides.
 */
export class SharedServerKeyUnusable extends Schema.TaggedError<SharedServerKeyUnusable>()('SharedServerKeyUnusable', {
  file: Schema.String,
  length: Schema.Int,
  hint: Schema.String,
}) {}

/** The whole 32-byte key at `file`, or the reason it is not a key: a name without its body is never used as one. */
const readKey = Effect.fn('slot read home key')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs.readFile(file)
  if (bytes.length === 32) return bytes
  return yield* new SharedServerKeyUnusable({
    file,
    length: bytes.length,
    hint: `${file} holds ${bytes.length} bytes, not the 32 a shared-server key needs: a start was cut off while writing it. If no \`notre\` from this home is running, delete that file and run \`notre\` again; otherwise set cli.sharedServer off to run in-process.`,
  })
})

/**
 * The HMAC key every slot name derives from: 32 random bytes in `<home>/servers/key` (0600), created once. A shell that
 * reads the directory learns nothing about the secrets behind an `envKey`. The key is published whole, so a concurrent
 * first attach reads either no file or all 32 bytes.
 */
export const homeKey = Effect.fn('slot home key')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(home, 'servers')
  const file = path.join(directory, 'key')
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
  const bytes = SecureRandom.randomBytesUnsafe(32)
  const mine = yield* publish({ file, data: bytes })

  // Another process published the name first: its bytes are the key, and both of us derive the same slot from them.
  return mine ? bytes : yield* readKey(file)
})

/**
 * Writes `data` at `file` only while the name is free, and whole: a temporary neighbour linked into place. A reader never
 * sees the name without the bytes behind it, which the `wx` an in-place claim used to hand it for the length of a write.
 */
const publish = Effect.fn('slot publish')(function* (options: { readonly file: string; readonly data: string | Uint8Array }) {
  const fs = yield* FileSystem.FileSystem
  const suffix = Array.from(SecureRandom.randomBytesUnsafe(8), byte => byte.toString(16).padStart(2, '0')).join('')
  const temporary = `${options.file}.${suffix}.tmp`
  yield* typeof options.data === 'string'
    ? fs.writeFileString(temporary, options.data, { mode: 0o600 })
    : fs.writeFile(temporary, options.data, { mode: 0o600 })
  const mine = yield* fs.link(temporary, options.file).pipe(
    Effect.as(true),
    Effect.catchIf(alreadyExists, () => Effect.succeed(false)),
  )
  yield* fs.remove(temporary, { force: true })

  return mine
})

/** Who owns this slot's start right now: a whole live lock is `held`, anything a reader may take is `free`. */
const startLockStates = ['free', 'held'] as const
type StartLockState = (typeof startLockStates)[number]

/**
 * Reads `start.lock` as a terminal must: a whole lock whose pid lives and that is young enough is `held`, and so is a
 * name whose body has not landed yet, for as long as `startLockBodyGraceMs` — a starter is writing it. A name holding
 * nothing, one whose starter died, and one over 30 s old are `free`: the next terminal claims it.
 */
const startLockState = Effect.fn('slot start lock state')(function* (options: { readonly paths: SlotPaths; readonly now: number }) {
  const fs = yield* FileSystem.FileSystem
  const host = yield* Host
  const held = yield* readOrUndefined(options.paths.startLock)
  if (held === undefined) return 'free' satisfies StartLockState
  const lock = Schema.decodeUnknownOption(Schema.fromJsonString(StartLock))(held)
  if (Option.isSome(lock)) {
    const live = options.now - lock.value.at <= startLockStaleMs && (yield* host.isAlive(lock.value.pid))
    return (live ? 'held' : 'free') satisfies StartLockState
  }
  const info = yield* fs.stat(options.paths.startLock).pipe(Effect.option)

  const modifiedAt = Option.getOrUndefined(Option.flatMap(info, stat => stat.mtime))?.getTime()
  return (modifiedAt !== undefined && options.now - modifiedAt <= startLockBodyGraceMs ? 'held' : 'free') satisfies StartLockState
})

/**
 * Claims the right to spawn this slot's server: publish `start.lock`, then `owned`. A second terminal sees a live pid and
 * returns `busy` (it waits for `server.json` instead of spawning). A lock whose pid died, or that is over 30 s old, is
 * removed once and claimed.
 */
export const claimStartLock = Effect.fn('slot claim start lock')(function* (options: {
  readonly paths: SlotPaths
  readonly pid: number
  readonly now: number
}) {
  const fs = yield* FileSystem.FileSystem
  const claim = () => publish({ file: options.paths.startLock, data: JSON.stringify({ pid: options.pid, at: options.now }) })
  yield* fs.makeDirectory(options.paths.directory, { recursive: true, mode: 0o700 })
  if (yield* claim()) return 'owned'
  if ((yield* startLockState({ paths: options.paths, now: options.now })) === 'held') return 'busy'
  yield* fs.remove(options.paths.startLock, { force: true })

  return (yield* claim()) ? 'owned' : 'busy'
})

/** Writes a small file a reader may see whole or not at all: a temporary neighbour renamed over it, mode 0600. */
export const writeAtomic = Effect.fn('slot write atomic')(function* (options: { readonly file: string; readonly text: string }) {
  const fs = yield* FileSystem.FileSystem
  const temporary = `${options.file}.tmp`
  yield* fs.writeFileString(temporary, options.text, { mode: 0o600 })
  yield* fs.rename(temporary, options.file)
})

type Slot = { readonly paths: SlotPaths; readonly server: ServerFile }

/** What a terminal may do with a slot: connect now, wait for a start in progress, or give up and run in-process. */
const readinessStates = ['ready', 'starting', 'failed'] as const
type SlotReadiness = (typeof readinessStates)[number]

const parseServer = (text: string | undefined): Option.Option<ServerFile> =>
  text === undefined ? Option.none() : Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text).pipe(Option.flatMap(decodeServerFile))

/**
 * How to treat a slot right now. `server.json` is written last, so a decodable one is `ready`. Without it, a `start.lock`
 * a live starter holds (or is still writing) is `starting` (the caller waits for the file); anything else is `failed`, and
 * the caller discards it and runs in-process with a hint instead of waiting for a server nobody is starting.
 */
export const slotReadiness = Effect.fn('slot readiness')(function* (options: { readonly paths: SlotPaths; readonly now: number }) {
  if (Option.isSome(parseServer(yield* readOrUndefined(options.paths.serverFile)))) return 'ready' satisfies SlotReadiness
  if ((yield* startLockState({ paths: options.paths, now: options.now })) === 'held') return 'starting' satisfies SlotReadiness

  // The daemon writes `server.json` before it removes `start.lock`: a lock gone since the first read means it is ready now.
  return Option.isSome(parseServer(yield* readOrUndefined(options.paths.serverFile))) ? ('ready' satisfies SlotReadiness) : ('failed' satisfies SlotReadiness)
})

/**
 * Removes a slot no terminal may attach to: its pid is gone, or `server.info` answered 5xx. Only the caller that saw that
 * evidence discards it; a slot that cannot be read is left alone (the next start claims it again).
 */
export const discardSlot = Effect.fn('slot discard')(function* (paths: SlotPaths) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(paths.directory, { recursive: true, force: true })
})

const slotIn = Effect.fn('slot read')(function* (options: { readonly home: string; readonly envKey: string; readonly build: string }) {
  const paths = yield* slotPaths(options)
  const server = parseServer(yield* readOrUndefined(paths.serverFile))

  return Option.isNone(server) ? undefined : ({ paths, server: server.value } satisfies Slot)
})

/**
 * This home's slots for one secret set (`*-<envKey>`), decoded from their `server.json`. A slot whose file is missing or
 * from another schema is not a candidate: it is either half-written or left by an older layout.
 */
export const listSlots = Effect.fn('slot list')(function* (options: { readonly home: string; readonly envKey: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(path.join(options.home, 'servers')).pipe(Effect.catchIf(isMissing, () => Effect.succeed([])))
  const suffix = `-${options.envKey}`
  const builds = names.filter(name => name.endsWith(suffix)).map(name => name.slice(0, -suffix.length))
  const slots = yield* Effect.forEach(builds, build => slotIn({ home: options.home, build, envKey: options.envKey }), { concurrency: 8 })

  return slots.filter((slot): slot is Slot => slot !== undefined)
})
