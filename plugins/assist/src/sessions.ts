import { DeviceCredentials as DeviceCredentialsSchema } from '@notrecode/relay/client'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { AssistTool } from './contracts.ts'
import { InviteScope } from './invite.ts'

/**
 * Where the helper keeps what it needs for one live session: the device credentials the host's pairing handed it, the
 * scope and tools the host granted, and when the host's device expires.
 *
 * The credentials never go to the config (a config is portable and copied around) and are never printed: each session is
 * one file under `<home>/assist`, mode 0600, named by its session id, and it exists only while its session runs. At the
 * end the file is removed, so a later `ls` finds nothing; a process that crashed leaves it behind for `notre assist list`
 * to prune once it may no longer connect.
 */

/** The credentials the host handed over, as `pairDevice` returned them: the seed and token are the session's secret. */
export const AssistSessionRecord = Schema.Struct({
  /** `sess_<uuid>`: also the file name, and what `notre assist mcp <session>` takes. */
  sessionId: Schema.NonEmptyString,
  credentials: DeviceCredentialsSchema,
  /** What the host actually granted (the invite's request or narrower). */
  scope: InviteScope,
  /** How long the host admitted this helper. */
  minutes: Schema.Int.check(Schema.isGreaterThan(0)),
  startedAt: Schema.Number,
  /** When the host's device expires (`null` never). */
  expiresAt: Schema.NullOr(Schema.Number),
  /** Exactly what the host's pairing exposes, so the bridge lists nothing else. */
  tools: Schema.Array(AssistTool),
})
export type AssistSessionRecord = typeof AssistSessionRecord.Type

/** What `notre assist list` shows: everything about a session but the two fields that would let a reader act as it. */
export const AssistSessionSummary = Schema.Struct({
  sessionId: Schema.String,
  installation: Schema.String,
  name: Schema.String,
  deviceId: Schema.String,
  relay: Schema.String,
  scope: InviteScope,
  minutes: Schema.Int,
  startedAt: Schema.Number,
  expiresAt: Schema.NullOr(Schema.Number),
  tools: Schema.Int,
})
export type AssistSessionSummary = typeof AssistSessionSummary.Type

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(AssistSessionRecord))
const validSessionId = /^sess_[A-Za-z0-9-]+$/u

const summaryOf = (record: AssistSessionRecord): AssistSessionSummary => ({
  sessionId: record.sessionId,
  installation: record.credentials.installation,
  name: record.credentials.name,
  deviceId: record.credentials.deviceId,
  relay: record.credentials.relay,
  scope: record.scope,
  minutes: record.minutes,
  startedAt: record.startedAt,
  expiresAt: record.expiresAt,
  tools: record.tools.length,
})

const expired = (record: AssistSessionRecord, now: number) => record.expiresAt !== null && record.expiresAt <= now

/** Every session file that still decodes, oldest first. */
const records = Effect.fn('assist sessions read')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = AssistSessions.directory(home)
  const none: ReadonlyArray<AssistSessionRecord> = []
  if (!(yield* fs.exists(directory))) return none
  const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.json')).sort()
  const decoded = yield* Effect.forEach(names, name => Effect.map(fs.readFileString(path.join(directory, name)), decodeRecord))

  return decoded.flatMap(Option.toArray).sort((left, right) => left.startedAt - right.startedAt)
})

/** The helper's session store: one 0600 file per live session, nothing else. */
export const AssistSessions = {
  /** `<home>/assist`: created on first write with mode 0700. */
  directory: (home: string) => `${home}/assist`,

  file: (home: string, sessionId: string) => `${home}/assist/${sessionId}.json`,

  /** Writes the session the helper just joined. The file, not the output, is the only place the credentials land. */
  write: (options: { readonly home: string; readonly record: AssistSessionRecord }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(AssistSessions.directory(options.home), { recursive: true, mode: 0o700 })
      const file = AssistSessions.file(options.home, options.record.sessionId)
      yield* fs.writeFileString(file, `${JSON.stringify(options.record, null, 2)}\n`, { mode: 0o600 })
      // `mode` only applies when the file is created: a reused path must not keep wider permissions.
      yield* fs.chmod(file, 0o600)

      return file
    }),

  read: (options: { readonly home: string; readonly sessionId: string }) =>
    Effect.gen(function* () {
      if (!validSessionId.test(options.sessionId)) return Option.none<AssistSessionRecord>()
      const fs = yield* FileSystem.FileSystem
      const file = AssistSessions.file(options.home, options.sessionId)
      if (!(yield* fs.exists(file))) return Option.none<AssistSessionRecord>()

      return decodeRecord(yield* fs.readFileString(file))
    }),

  /** Removes one session's file; a missing one is not an error, so a stopped session can always clean up. */
  remove: (options: { readonly home: string; readonly sessionId: string }) =>
    Effect.gen(function* () {
      if (!validSessionId.test(options.sessionId)) return
      const fs = yield* FileSystem.FileSystem
      yield* fs.remove(AssistSessions.file(options.home, options.sessionId), { force: true })
    }),

  /** The sessions that may still connect, oldest first. Changes nothing: an expired file is skipped and stays for `list` to remove. */
  open: (options: { readonly home: string; readonly now: number }) =>
    Effect.map(records(options.home), all => all.filter(record => !expired(record, options.now)).map(summaryOf)),

  /**
   * The sessions that still exist, oldest first. A file whose expiry passed is removed here: nothing else can end a
   * helper's session from its own side once the process is gone, and a dead credential must not linger.
   */
  list: (options: { readonly home: string; readonly now: number }) =>
    Effect.gen(function* () {
      const all = yield* records(options.home)
      const over = all.filter(record => expired(record, options.now))
      yield* Effect.forEach(over, record => AssistSessions.remove({ home: options.home, sessionId: record.sessionId }), { discard: true })

      return all.filter(record => !expired(record, options.now)).map(summaryOf)
    }),
}
