import { Output } from '@notrecode/cli-plugin'
import { Duration, Effect, Option, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { diskConfig } from './disk-config.ts'
import { cliErrors } from './errors.ts'
import { nodeHttp } from './node-http.ts'
import { projectPath } from './project.ts'

/**
 * How a command meets a server this home recorded, `notre serve` and `notre daemon` alike: whether it is the recorded
 * one, whether it is busy or gone, and how long a busy one is waited for. Nothing secret is sent from here.
 */

/** Whether something accepts a TCP connection at `url`. The kernel accepts for a process that is too busy to answer. */
const accepts = (url: string) =>
  Effect.gen(function* () {
    const address = new URL(url)
    // On demand: only a server that stayed silent for a second is asked this.
    const { makeNet } = yield* Effect.promise(() => import('@effect/platform-node/NodeSocket'))
    const socket = yield* makeNet({ host: address.hostname.replace(/^\[|\]$/gu, ''), port: Number(address.port || '80'), openTimeout: 1000 })
    // `makeNet` connects lazily: acquiring the reader is what opens the connection.
    yield* socket.reader

    return true
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  )

const HealthAnswer = Schema.Struct({ proof: Schema.optionalKey(Schema.String) })

/** What `GET /health` answers: its status, and the body when that is the JSON a server writes. */
const asked = (url: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(HttpClientRequest.get(url))
    const answer = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(HealthAnswer)), Effect.option)

    return { ok: response.status === 200, proof: Option.getOrUndefined(answer)?.proof }
  }).pipe(Effect.provide(nodeHttp))

/**
 * What `GET /health` says, asked to prove that it holds `password` when the caller has one to compare; without one it is
 * the plain question. The password is not sent.
 */
const health = Effect.fn('server health')(function* (url: string, password: string | undefined) {
  if (password === undefined) return (yield* asked(`${url}/health`)).ok ? ('unproven' as const) : ('other' as const)
  // On demand, like the digest `buildKey` needs: a command that asks for no proof loads no crypto.
  const { HealthProof } = yield* Effect.promise(() => import('@notrecode/transport/health'))
  const nonce = yield* HealthProof.nonce
  const { ok, proof } = yield* asked(`${url}/health?nonce=${nonce}`)
  if (!ok) return 'other' as const
  if (proof === undefined) return 'unproven' as const

  return (yield* HealthProof.holds({ secret: password, nonce, proof })) ? ('proven' as const) : ('successor' as const)
})

/**
 * What stands at a recorded address. `proven` answers `GET /health` with 200 and shows that it holds the recorded password.
 * `unproven` answers 200 and shows nothing: a server too old to, or another program that got the port. `busy` gave no
 * answer within a second but accepts a connection: a server whose main thread is held, which is still this home's server.
 * A proof that does not fit the record counts as busy too: a successor holds the port a moment before it records itself.
 * `gone` refuses the connection, or answers as something else: the address a killed `notre serve` left behind.
 */
const state = (url: string, password: string | undefined): Effect.Effect<'proven' | 'unproven' | 'busy' | 'gone'> =>
  Effect.gen(function* () {
    const answer = yield* health(url, password).pipe(Effect.timeoutOption('1 second'))
    if (Option.isSome(answer)) {
      if (answer.value === 'successor') return 'busy' as const
      return answer.value === 'other' ? ('gone' as const) : answer.value
    }

    return (yield* accepts(url)) ? ('busy' as const) : ('gone' as const)
  }).pipe(Effect.orElseSucceed(() => 'gone' as const))

/** Whether the server at `url` shows that it holds `secret`. Asked right before the secret is sent, and as patient as that call. */
const proves = (url: string, secret: string) =>
  health(url, secret).pipe(
    Effect.map(answer => answer === 'proven'),
    Effect.orElseSucceed(() => false),
  )

/** Returns once the server at `url` answers anything, refuses the connection, or stayed silent for ten seconds. */
const answered = (url: string) => health(url, undefined).pipe(Effect.timeoutOption('10 seconds'), Effect.ignore)

/** How long a command waits for a busy server: `server.busyWaitMs`, 2 minutes by default. Read only once one is busy. */
const busyWait = Effect.gen(function* () {
  const disk = yield* diskConfig({ project: yield* projectPath })

  return Duration.millis(disk.config.server.busyWaitMs)
}).pipe(Effect.catchCause(() => Effect.succeed(Duration.minutes(2))))

/** Says once, on stderr, that the command waits. Commands run with an `Output`; a caller without one has nobody to tell. */
const sayWaiting = (message: string) =>
  Effect.flatMap(
    Effect.serviceOption(Output),
    Option.match({
      onNone: () => Effect.void,
      onSome: out => out.status(message),
    }),
  )

/**
 * Runs `until`, which ends once a busy server is free or gone, for up to `server.busyWaitMs`. A server that stays silent
 * fails with code `timeout`: the caller passes that on and never does the work itself, because a second program beside a
 * busy server makes it busier.
 */
const waited = Effect.fn('busy server wait')(function* <A, E, R>(options: {
  /** The server as a message names it. */
  readonly server: string
  readonly url: string
  /** The command that replaces it. */
  readonly restart: string
  readonly until: Effect.Effect<A, E, R>
}) {
  const limit = yield* busyWait
  // A limit under ten seconds still says it waits before it stops.
  const quiet = Duration.min(Duration.seconds(5), Duration.divideUnsafe(limit, 2))
  const message = `${options.server} at ${options.url} is busy; this command waits up to ${Duration.format(limit)} for it to answer`
  const waiting = sayWaiting(message).pipe(Effect.delay(quiet), Effect.andThen(Effect.never))
  const settled = yield* options.until.pipe(Effect.raceFirst(waiting), Effect.timeoutOption(limit))
  if (Option.isSome(settled)) return settled.value
  return yield* cliErrors.failure(
    `${options.server} at ${options.url} accepts connections but did not answer for ${Duration.format(limit)}`,
    `Retry, or run \`${options.restart}\` if it stays like this. \`notre config set server.busyWaitMs <ms>\` changes how long a command waits.`,
    'timeout',
  )
})

/** The refusal for a recorded server that runs and did not prove itself. The command does not do the work beside it either. */
const unproven = (options: { readonly server: string; readonly url: string; readonly restart: string }) =>
  cliErrors.failure(
    `what answers at ${options.url} did not prove that it is ${options.server}, so this command sent it no token`,
    `Run \`${options.restart}\`, then retry.`,
    'server_unproven',
  )

export const reach = { state, proves, answered, waited, unproven }
