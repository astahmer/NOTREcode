import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { readableByOtherAccounts } from './owner-only.ts'

/**
 * The credential a worker keeps for itself between boots (VISION §11.31): the rejoin token its last `Welcome` handed out,
 * bound to the exact coordinator origin and worker id it was issued for.
 *
 * F25 keeps the coordinator's half of a rejoin (the hashes in `rejoin-tokens.json`), F26 repairs the session a restart
 * replaces and S17 respects a drain — none of them writes anything on the machine that reboots. A worker that came back
 * from a power cut therefore had no token left to present: its rejoin token lived in the dead process's memory, so the
 * fleet saw `enrollment denied: enrollment token unknown or expired` and the machine stayed out until a person issued a
 * fresh enrollment token (the five reboots and twelve kept-alive gateway losses the owner reported).
 *
 * This file is the operator's own secret on their own machine, written the way the coordinator writes its own registry:
 * owner-only (0600), through a temporary file and a rename, so a reader never sees half a document. It holds one
 * credential for one coordinator and one worker id — a record naming anything else is not this worker's, and `read`
 * refuses it instead of joining with it.
 */
export class JoinCredentialError extends Schema.TaggedError<JoinCredentialError>()('JoinCredentialError', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A record is a handful of characters: one that does not fit is not one this build wrote. */
const maxRecordBytes = 4_096

const field = (limit: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(limit))

/**
 * The record on disk. `version` is what lets a later build recognise a shape it cannot read instead of joining with
 * whatever it happens to parse; every field is bounded, so the file cannot grow into a document this build half-reads.
 */
const JoinCredentialRecord = Schema.Struct({
  version: Schema.Literal(1),
  /** The canonical origin of the coordinator that issued it: `ws://host:port`, never a path or a query. */
  coordinator: field(512),
  /** The id the token is bound to: a record for another id belongs to a worker that is not this one. */
  workerId: field(256),
  /** The rejoin token itself. The coordinator keeps only its hash; this machine is the only holder of the token. */
  token: field(1_024),
})

const JoinCredentialRecordJson = Schema.fromJsonString(JoinCredentialRecord)
const encodeRecord = Schema.encodeSync(JoinCredentialRecordJson)
const decodeRecord = Schema.decodeUnknownOption(JoinCredentialRecordJson)

/** The credential this daemon presents: the one a person handed it, or the one this home already holds. */
export interface WorkerJoinToken {
  readonly token: string
  /** `explicit` for `--token`/`NOTRECODE_ENROLLMENT_TOKEN`, `record` for the credential an earlier boot kept. */
  readonly source: 'explicit' | 'record'
}

const enrollHint = (url: string, workerId: string) =>
  `Ask the coordinator for a fresh enrollment token (notre fleet enroll --worker-id ${workerId}), then run notre worker join ${url} --token <token> --id ${workerId}.`

export class WorkerJoinCredential {
  /** `<worker home>/join-credential.json`: beside the pid file and the blob cache, never inside a profile or an export. */
  static readonly file = (deps: { readonly path: Path.Path; readonly homeDirectory: string }) => deps.path.join(deps.homeDirectory, 'join-credential.json')

  /**
   * The origin a credential is bound to: the scheme, the lower-cased host and the port, with the default port dropped —
   * `ws://Host:7340/` and `ws://host:7340` are one coordinator, `ws://host:7341` is another. A URL carrying credentials of
   * its own, or one that is not `ws://`/`wss://`, names no coordinator this fleet dials.
   */
  static readonly originOf = (url: string): Option.Option<string> =>
    Option.flatMap(Schema.decodeUnknownOption(Schema.URLFromString)(url), parsed => {
      const { href } = parsed
      const scheme = href.slice(0, href.indexOf(':'))
      if (scheme !== 'ws' && scheme !== 'wss') return Option.none<string>()
      const authority = href.slice(href.indexOf('//') + 2).split('/')[0] ?? ''
      if (authority === '' || authority.includes('@')) return Option.none<string>()
      return Option.some(`${scheme}://${authority}`)
    })

  /** The origin `url` names, or the refusal a join has to report before it dials anything. */
  static readonly originFor = (url: string) =>
    Option.match(WorkerJoinCredential.originOf(url), {
      onNone: () =>
        Effect.fail(
          new JoinCredentialError({
            message: `${url} is not a coordinator origin a credential can be bound to`,
            hint: 'Use the ws:// or wss:// URL `notre fleet enroll` printed (no path, no query, no credentials of its own), then run notre worker join with it.',
          }),
        ),
      onSome: (origin: string) => Effect.succeed(origin),
    })

  /**
   * The credential this home keeps for exactly this coordinator and worker id. A missing record is the answer "this
   * machine holds none" — the join then needs an explicit token. A record that cannot be read, is readable by another
   * account, or names another coordinator or id is refused: joining with a credential that is not this worker's would
   * take a session that belongs to another machine, and joining with one a stranger can read would hand them the fleet.
   */
  static readonly read = Effect.fn('fleet worker join-credential read')(function* (input: {
    readonly homeDirectory: string
    readonly url: string
    readonly workerId: string
  }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const origin = yield* WorkerJoinCredential.originFor(input.url)
    const file = WorkerJoinCredential.file({ path, homeDirectory: input.homeDirectory })
    const unreadable = (reason: string) =>
      new JoinCredentialError({
        message: `the join credential in ${file} cannot be used (${reason})`,
        hint: `Delete ${file} and enroll this machine again: ${enrollHint(input.url, input.workerId)}`,
      })
    const text = yield* fs.readFileString(file).pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError(error => unreadable(error.reason._tag)),
    )
    if (Option.isNone(text)) return Option.none<string>()
    if (text.value.length > maxRecordBytes) return yield* Effect.fail(unreadable(`${text.value.length} bytes, past the ${maxRecordBytes} a record may take`))
    const mode = (yield* fs.stat(file).pipe(Effect.mapError(error => unreadable(error.reason._tag)))).mode & 0o777
    if (yield* readableByOtherAccounts(mode))
      return yield* Effect.fail(
        new JoinCredentialError({
          message: `${file} is readable by another account (mode ${mode.toString(8)}), so it is not a credential this worker can use`,
          hint: `Run chmod 600 ${file}, or delete it and enroll this machine again: ${enrollHint(input.url, input.workerId)}`,
        }),
      )
    const record = decodeRecord(text.value)
    if (Option.isNone(record)) return yield* Effect.fail(unreadable('it is not a record this build can read'))
    if (record.value.coordinator !== origin || record.value.workerId !== input.workerId)
      return yield* Effect.fail(
        new JoinCredentialError({
          message: `${file} holds the credential of ${record.value.workerId} at ${record.value.coordinator}, not this worker's`,
          hint: `Join as that worker (notre worker join ${record.value.coordinator} --id ${record.value.workerId}), or enroll this one: ${enrollHint(input.url, input.workerId)}`,
        }),
      )

    return Option.some(record.value.token)
  })

  /**
   * Keeps `token` for this coordinator and worker id, replacing whatever the record held: through `<file>.tmp` and a
   * rename, so a crash mid-write leaves the previous credential whole rather than a truncated one. A write that cannot
   * happen fails the join it belongs to — a session that looks durable and cannot come back is the bug this file fixes.
   */
  static readonly remember = Effect.fn('fleet worker join-credential write')(function* (input: {
    readonly homeDirectory: string
    readonly url: string
    readonly workerId: string
    readonly token: string
  }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const origin = yield* WorkerJoinCredential.originFor(input.url)
    const file = WorkerJoinCredential.file({ path, homeDirectory: input.homeDirectory })
    const temporary = `${file}.tmp`
    const refusal = (reason: string) =>
      new JoinCredentialError({
        message: `the join credential for ${origin} could not be written to ${file} (${reason})`,
        hint: `Make ${input.homeDirectory} writable by this account and run notre worker join again: without that record a rebooted worker cannot rejoin, and ${enrollHint(input.url, input.workerId)} is the only way back.`,
      })
    yield* fs.makeDirectory(input.homeDirectory, { recursive: true }).pipe(Effect.mapError(error => refusal(error.reason._tag)))
    yield* fs
      .writeFileString(temporary, encodeRecord({ version: 1, coordinator: origin, workerId: input.workerId, token: input.token }), { mode: 0o600 })
      .pipe(Effect.mapError(error => refusal(error.reason._tag)))
    yield* fs.rename(temporary, file).pipe(
      Effect.mapError(error => refusal(error.reason._tag)),
      Effect.tapError(() => fs.remove(temporary, { force: true })),
    )
  })

  /**
   * Drops the record this worker owns, and only that one: a drain or a revocation of this coordinator's token must not
   * delete the credential another coordinator or another worker id keeps in the same home. A record this daemon cannot
   * read is left where it is — nothing proves it is ours — and a home with no record is already clear.
   */
  static readonly forget = Effect.fn('fleet worker join-credential clear')(function* (input: {
    readonly homeDirectory: string
    readonly url: string
    readonly workerId: string
  }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = WorkerJoinCredential.file({ path, homeDirectory: input.homeDirectory })
    const origin = WorkerJoinCredential.originOf(input.url)
    if (Option.isNone(origin)) return
    const record = Option.flatMap(yield* fs.readFileString(file).pipe(Effect.option), decodeRecord)
    const owned = Option.exists(record, kept => kept.coordinator === origin.value && kept.workerId === input.workerId)
    if (!owned) return
    yield* fs.remove(file, { force: true }).pipe(Effect.ignore)
  })

  /**
   * The token this daemon presents: an explicit one always wins, because re-enrolling a machine must supersede whatever
   * record an earlier boot left. With no explicit token the record is the only way in, and having none is a refusal that
   * names the command which mints one — never a silent attempt with an empty token.
   */
  static readonly resolve = (input: {
    readonly homeDirectory: string
    readonly url: string
    readonly workerId: string
    readonly token: string | undefined
  }): Effect.Effect<WorkerJoinToken, JoinCredentialError, FileSystem.FileSystem | Path.Path> => {
    if (input.token !== undefined) return Effect.succeed({ token: input.token, source: 'explicit' })
    return Effect.flatMap(
      WorkerJoinCredential.read({ homeDirectory: input.homeDirectory, url: input.url, workerId: input.workerId }),
      Option.match({
        onNone: () =>
          Effect.fail(
            new JoinCredentialError({
              message: `this machine holds no join credential for ${input.workerId} at ${input.url}`,
              hint: enrollHint(input.url, input.workerId),
            }),
          ),
        onSome: (token: string) => Effect.succeed<WorkerJoinToken>({ token, source: 'record' }),
      }),
    )
  }
}
