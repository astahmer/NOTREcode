import {
  type CallerShape,
  Caller,
  type CliPreparation,
  CliVersion,
  type PrepareServices,
  defineCliCommand,
  failure,
  Output,
  readTerminalLine,
  render,
} from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { PairingLinks, pairDevice, RelaySocket, relayCryptoLayer } from '@notrecode/relay/client'
import { RelayOptions } from '@notrecode/relay/config'
import { devicesPair, relayServe } from '@notrecode/relay/contracts'
import { loadInstallation, runtimePaths } from '@notrecode/runtime'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { connect } from '@notrecode/transport/client'
import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Queue, Runtime, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import {
  type AssistDelivery,
  assistInvitePlugin,
  assistMcpLayer,
  type AssistScope,
  AssistSessions,
  type Invite,
  Invites,
  oneLiner,
  ReleaseBaseUrl,
  ReleaseSums,
} from '../index.ts'
import type { AssistSessionSummary } from '../sessions.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * `notre assist`: the helper's side of a help session someone else hosts.
 *
 * The helper runs it on their own machine when the person who needs help has nothing installed: `assist` mints a peer
 * pairing, prints one self-verifying line the host pastes into a terminal, waits for the host to deliver its pairing
 * link, then becomes a device of that host for the session. It keeps what it needs for the session — the device
 * credentials and the granted tool list — in one 0600 file under the helper's home (never printed, never in config), so
 * `notre assist list` shows it and `notre assist mcp <session>` serves its tools to any agent. Both go away when it ends.
 */

export interface AssistInviteOptions {
  /** What the host sees next to the request, so they know who is asking. */
  readonly name: string
  readonly scope: AssistScope
  readonly minutes: number
  /** `--release-url`: where the release assets and `SHA256SUMS` live, ahead of `assist.releaseBaseUrl` and the mirror default. */
  readonly releaseUrl: string | undefined
}

/** One setting as the running installation resolves it: the plugin's own key, honoring every config layer. */
const settingOf = (caller: CallerShape, key: string) => caller.invoke(configResolve, { key }).pipe(Effect.map(resolved => resolved.value))

/** The relay's two addresses as this installation's own Schema validates them, so a typo reads exactly as it did when the boot parsed it. */
const relayOptionsOf = Effect.fn('relay options of')(function* (caller: CallerShape) {
  const url = yield* settingOf(caller, 'relay.url')
  const appUrl = yield* settingOf(caller, 'relay.appUrl')

  return Schema.decodeUnknownOption(RelayOptions)({ url, appUrl })
})

/** The invite is minted on the helper's own relay: without one, `devices.pair` has nowhere to meet the host. */
const requireRelay = Effect.fn('relay require')(function* (caller: CallerShape) {
  if ((yield* settingOf(caller, 'relay.enabled')) !== true)
    return yield* failure(
      'the relay is not enabled in this installation',
      'A helper mints its invite on its own relay: enable it (`notre plugins enable relay`) and set relay.url (`notre config set relay.url wss://…`), then run notre assist again.',
    )
  const settings = yield* relayOptionsOf(caller)
  const url = Option.getOrUndefined(Option.flatMap(settings, values => Option.fromUndefinedOr(values.url)))
  const appUrl = Option.getOrUndefined(Option.flatMap(settings, values => Option.fromUndefinedOr(values.appUrl)))
  if (url === undefined || appUrl === undefined)
    return yield* failure(
      'relay.url and relay.appUrl are not set',
      'Set them with `notre config set relay.url wss://…` and `notre config set relay.appUrl https://…`, or deploy the relay (deploy/README.md).',
    )

  return { url, appUrl }
})

/** The four hashes this version's release published: embedded in the one-liner, never fetched by the host's script. */
const releaseSums = (releaseUrl: string) =>
  Effect.gen(function* () {
    const base = releaseUrl.replace(/\/+$/u, '')
    const response = yield* HttpClient.get(`${base}/SHA256SUMS`).pipe(
      Effect.mapError(() =>
        failure(
          `could not read SHA256SUMS from ${base}`,
          'The one-liner embeds the hashes, so `notre assist` reads them once: check that this machine is online, or set assist.releaseBaseUrl / pass --release-url.',
        ),
      ),
    )
    yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.mapError(() =>
        failure(
          `${base}/SHA256SUMS answered ${response.status}, not 200`,
          'The release may not be published yet: check the version this build names, or set assist.releaseBaseUrl / pass --release-url.',
        ),
      ),
    )
    const text = yield* Stream.mkString(Stream.decodeText(response.stream))
    return yield* Option.match(ReleaseSums.parse(text), {
      onNone: () =>
        Effect.fail(
          failure(
            `${base}/SHA256SUMS does not list the four release binaries`,
            'Point --release-url at a `notre` release with darwin-arm64, darwin-x64, linux-x64 and linux-arm64 assets and their SHA256SUMS.',
          ),
        ),
      onSome: Effect.succeed,
    })
  }).pipe(Effect.provide(FetchHttpClient.layer))

const pairToHost = Effect.fn('pair to host')(function* (link: string, name: string) {
  const parsed = PairingLinks.parse(link)
  if (Option.isNone(parsed))
    return yield* failure(
      'the host sent a pairing link this installation cannot read',
      'Ask them to run the line again; the link is minted for this session and cannot be edited by hand.',
    )
  return yield* pairDevice({ link: parsed.value, name }).pipe(
    Effect.provide(Layer.mergeAll(relayCryptoLayer, Socket.layerWebSocketConstructorGlobal)),
    Effect.mapError(error =>
      failure(
        `the host’s pairing refused this installation: ${error.message}`,
        'The host may have stopped the session or revoked the device: ask them to run the line again.',
      ),
    ),
  )
})

/** The person's terminal until they stop the session: `q` or a closed terminal, exactly like the host's own stop key. */
const waitForStop = Effect.gen(function* () {
  const out = yield* Output
  while (true) {
    const line = yield* readTerminalLine
    if (Option.isNone(line)) {
      yield* out.status('the terminal closed: the session ends and its credentials are removed')
      return
    }
    if (line.value === 'q' || line.value === 'quit' || line.value === 'stop') return
    if (line.value === '') continue
    yield* out.status('nothing to answer on this side: q then Enter ends the session, and the host may stop it too')
  }
})

/**
 * Mints the invite, prints the one line for the host, waits for its delivery, then joins the host's session and keeps the
 * credentials for as long as the session runs.
 */
const assistInvite = Effect.fn('assist invite')(function* (options: AssistInviteOptions, deliveries: Queue.Queue<AssistDelivery>) {
  const caller = yield* Caller
  const version = yield* CliVersion
  const out = yield* Output
  if (!Number.isInteger(options.minutes) || options.minutes < 1 || options.minutes > 525_600)
    return yield* failure(
      `--minutes must be between 1 and 525600 (one year), got ${options.minutes}`,
      'Pass a whole number of minutes, for example --minutes 60.',
    )
  const relay = yield* requireRelay(caller)
  const paths = yield* runtimePaths()
  const installation = yield* loadInstallation({ home: paths.home })
  const releaseUrl = ReleaseBaseUrl.resolve({ version, flag: options.releaseUrl, setting: installation.value.assist?.releaseBaseUrl })
  const sums = yield* releaseSums(releaseUrl)
  const peer = yield* caller.invoke(devicesPair, { peer: true, expose: ['assist.deliver'], ttlSeconds: 600 })
  const invite: Invite = {
    id: `inv_${WallClock.randomId()}`,
    peerLink: peer.link,
    helper: options.name,
    scope: options.scope,
    minutes: options.minutes,
    relayAppUrl: relay.appUrl,
  }
  const line = oneLiner({ invite: Invites.encode(invite), baseUrl: releaseUrl, sums })
  yield* out.status(
    `Assist someone: send them this one line. It downloads nothing permanently, needs no sudo, and asks to start the host side of this session. Your name (${options.name}) and the ${options.scope} scope appear on their consent screen; they may narrow the scope and the lifetime.`,
  )
  yield* out.line(line)
  yield* out.status('Waiting for them to run it. Then compare the 8-character code their screen shows before their machine lets this session in.')

  const serveFailed = yield* Deferred.make<string>()
  yield* caller.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? out.status('relay connected; waiting for the host to run the line') : Effect.void)),
    // A stream failure reaches a command as the CLI renders it (the relay's own message), which is what this prints.
    Effect.catch(error => Deferred.succeed(serveFailed, error.message)),
    Effect.forkScoped,
  )
  const delivery = yield* Queue.take(deliveries).pipe(
    Effect.raceFirst(
      Deferred.await(serveFailed).pipe(
        Effect.flatMap(message =>
          Effect.fail(
            failure(`the relay host stopped: ${message}`, 'Check that the relay is reachable from here (`notre relay status`), then run notre assist again.'),
          ),
        ),
      ),
    ),
  )

  const paired = yield* pairToHost(delivery.link, options.name)
  const now = yield* Clock.currentTimeMillis
  const sessionId = `sess_${WallClock.randomId()}`
  const record = {
    sessionId,
    credentials: {
      relay: paired.relay,
      rendezvous: paired.rendezvous,
      installation: paired.installation,
      deviceId: paired.deviceId,
      name: paired.name,
      seed: paired.seed,
      token: paired.token,
    },
    scope: delivery.scope,
    minutes: delivery.minutes,
    startedAt: now,
    expiresAt: now + delivery.minutes * 60_000,
    tools: delivery.tools,
  } satisfies Parameters<typeof AssistSessions.write>[0]['record']
  const file = yield* AssistSessions.write({ home: paths.home, record })
  yield* Effect.addFinalizer(() =>
    AssistSessions.remove({ home: paths.home, sessionId }).pipe(
      Effect.andThen(out.status(`session ${sessionId} ended; its credentials are removed from ${file}`)),
      Effect.orDie,
    ),
  )
  yield* out.status(
    `session live on ${paired.installation} (${delivery.scope}, ${delivery.minutes} min). Their screen should show code ${paired.sas}: compare it, then answer on their machine. Every call this session makes is logged there; their changes ask them first.`,
  )
  yield* out.status(
    `\`notre assist mcp ${sessionId}\` serves exactly the ${delivery.tools.length} operations they granted to an MCP client; \`notre assist list\` shows this session; q then Enter ends it here.`,
  )
  yield* waitForStop
})

/** One cell per column, each padded to its column in the cells a terminal counts; the last is left as it is. */
const aligned = (rows: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  const widths = rows[0]?.map((_, index) => Math.max(...rows.map(row => presentation.cellWidth(row[index] ?? '')))) ?? []
  return rows.map(row =>
    row
      .map((cell, index) => `${cell}${index === row.length - 1 ? '' : ' '.repeat((widths[index] ?? 0) - presentation.cellWidth(cell) + 2)}`)
      .join('')
      .trimEnd(),
  )
}

/** How long a session still runs, as a row reads it: `in 59m` while it does, `expired` once it does not. */
const remaining = (session: AssistSessionSummary, now: number) =>
  session.expiresAt === null ? 'never' : session.expiresAt <= now ? 'expired' : `in ${Math.max(1, Math.round((session.expiresAt - now) / 60_000))}m`

/** Whether the host still admits it: a session with no expiry runs until either side stops it. */
const liveness = (session: AssistSessionSummary, now: number) => (session.expiresAt === null || session.expiresAt > now ? 'live' : 'expired')

/** `notre assist list`: the live sessions, from the files their own sessions keep. */
const assistList = Effect.fn('assist list')(function* () {
  const out = yield* Output
  const paths = yield* runtimePaths()
  const now = yield* Clock.currentTimeMillis
  const sessions = yield* AssistSessions.list({ home: paths.home, now })
  yield* render(
    sessions,
    sessions.length === 0
      ? Effect.forEach(
          presentation.emptyState({
            subject: 'no live help sessions',
            next: { command: 'notre assist', why: 'starts one; it removes its credentials when it ends' },
          }),
          line => out.line(line),
          { discard: true },
        )
      : Effect.gen(function* () {
          // The session id is the copyable value, so it goes last: a trailing column is never padded, and the row fits the
          // 80 columns a phone terminal gives the CLI. The helper's own name is prose next to it.
          for (const line of aligned([
            ['HELPER', 'SCOPE', 'EXPIRES', 'STATE', 'SESSION'],
            ...sessions.map(session => [session.name, session.scope, remaining(session, now), liveness(session, now), session.sessionId]),
          ]))
            yield* out.line(line)
          yield* out.status('next: notre assist mcp <session> — serves exactly the operations its host granted to an MCP client')
        }),
  )
})

/**
 * A stdio MCP client stops its server by closing stdin. The transport then interrupts the server's fiber and annotates
 * that interruption with exit code 0 (`Runtime.InterruptExitCode`): the normal end of the server, not a Ctrl-C, which
 * stays an interruption (130).
 */
const closedStdin = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) && cause.reasons.every(reason => Context.getOrUndefined(Cause.reasonAnnotations(reason), Runtime.InterruptExitCode) === 0)

/**
 * `notre assist mcp <session>`: the host's granted operations as an MCP server on stdin/stdout. The session file is the
 * only source of tool names and of the device credential, so a name the host did not grant is not listed, and the host's
 * refusal of one call is an MCP error result, never a silent success.
 */
const assistMcp = Effect.fn('assist mcp')(function* (options: { readonly session: string }) {
  const paths = yield* runtimePaths()
  const record = yield* AssistSessions.read({ home: paths.home, sessionId: options.session })
  if (Option.isNone(record))
    return yield* failure(
      `no live help session ${options.session}`,
      'Run `notre assist list`; a session removes its credentials when it ends, so start a new one with `notre assist` if the list is empty.',
    )
  const session = record.value
  // The transport interrupts the fiber that built it (the one reading stdin), so the server gets its own fiber: its EOF
  // interruption ends that fiber, never the command.
  const served = yield* Effect.forkChild(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connect(RelaySocket.url(session.credentials), { token: session.credentials.token })
        yield* Layer.launch(assistMcpLayer({ record: session, client }))
      }),
    ).pipe(Effect.provide(RelaySocket.layer(session.credentials)), Effect.provide(Socket.layerWebSocketConstructorGlobal)),
  )
  const exit = yield* Fiber.await(served)
  if (Exit.isFailure(exit) && !closedStdin(exit.cause)) return yield* Effect.failCause(exit.cause)
})

const noFields = Schema.Struct({})

/**
 * What `notre assist` needs booted before it can mint anything: the plugin that delivers the host's pairing into this
 * session, and the queue the host's delivery lands in. Neither exists in a profile this command does not boot.
 */
const prepareInvite = Effect.fn('invite prepare')(function* (): Effect.fn.Return<CliPreparation<Queue.Queue<AssistDelivery>>, never, PrepareServices> {
  const deliveries = yield* Queue.unbounded<AssistDelivery>()

  return { plugins: [assistInvitePlugin({ deliveries })], pluginLoad: 'off', value: deliveries }
})

/**
 * `notre assist`: a contribution of `@notrecode/assist`, so help, completion and the typo guard read it from the manifest and
 * the module loads only when someone runs it. `list` and `mcp` are its subcommands, the two ways to use a live session.
 */
export const assistCommand = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    name: Schema.optionalKey(
      Schema.String.annotate({ description: 'What the host’s consent screen shows next to the request, so they know who is asking. Default helper.' }),
    ),
    scope: Schema.optionalKey(
      Schema.Literals(['read', 'files', 'shell']).annotate({
        description: 'What the host is asked to allow: read (default), files, or shell. They may narrow it on their screen.',
      }),
    ),
    minutes: Schema.optionalKey(Schema.Int.annotate({ description: 'How long the host is asked to admit this session, in minutes (1–525600). Default 60.' })),
    releaseUrl: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'Where the one-liner downloads `notre` and where this command reads SHA256SUMS: `assist.releaseBaseUrl` when set, else this version’s public mirror; this flag wins over both.',
      }),
    ),
  }),
  prepare: prepareInvite,
  run: ({ flags, prepared }) =>
    assistInvite(
      {
        name: flags.name ?? 'helper',
        scope: flags.scope ?? 'read',
        minutes: flags.minutes ?? 60,
        releaseUrl: flags.releaseUrl,
      },
      prepared,
    ),
})

/** `notre assist list`: a local read of the session files, so it declares no operations and no profile. */
export const assistListCommand = defineCliCommand({ args: noFields, flags: noFields, run: () => assistList() })

/** `notre assist mcp <session>`: a stdio transport this process owns, not a kernel call. */
export const assistMcpCommand = defineCliCommand({
  args: Schema.Struct({
    session: Schema.String.annotate({
      description: 'The session id `notre assist` printed and `notre assist list` shows, e.g. sess_…',
    }),
  }),
  flags: noFields,
  run: ({ args }) => assistMcp({ session: args.session }),
})
