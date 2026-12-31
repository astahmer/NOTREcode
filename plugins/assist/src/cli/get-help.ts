import type { JsonObject } from '@notrecode/runtime-contracts/services'
import {
  type CallerShape,
  Caller,
  type CliPreparation,
  type PrepareServices,
  defineCliCommand,
  failure,
  Output,
  projectPath,
  readTerminalLine,
} from '@notrecode/cli-plugin'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { pairingDecide, pairingOffer, pairingRequests } from '@notrecode/pairing/contracts'
import { describeCarrierPath } from '@notrecode/runtime-contracts/relay-carrier'
import { PairingLinks, pairDevice, RelaySocket, relayCryptoLayer } from '@notrecode/relay/client'
import { RelayOptions } from '@notrecode/relay/config'
import { type Device, devicesConfirm, devicesList, devicesPair, devicesRevoke, relayServe, relayStatus } from '@notrecode/relay/contracts'
import { ConfigStores, runtimePaths } from '@notrecode/runtime'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { connect } from '@notrecode/transport/client'
import { Clock, ConfigProvider, Deferred, Duration, Effect, FileSystem, Layer, Match, Option, Path, Ref, Schedule, Schema, Stdio, Stream } from 'effect'
import { Socket } from 'effect/socket'
import {
  type AssistDelivery,
  type AssistDevice,
  type AssistEvent,
  assistDeliver,
  assistPlugin,
  type AssistPrompt,
  type AssistScope,
  AssistScopes,
  type AssistSessionShape,
  type AssistTool,
  type Invite,
  Invites,
  liveLog,
  makeAssistSession,
} from '../index.ts'

interface GetHelpOptions {
  /** The scope asked for; omitted with `--join` takes the invite's request, and `shell` otherwise. Narrowed, never widened, by `--scope`. */
  readonly scope: AssistScope | undefined
  /** How long the helper's device stays admitted. */
  readonly minutes: number
  /** Answer `a` up front: changes run without asking for the whole session. */
  readonly trustSession: boolean
  /** The consent screen was answered on the command line (`notre get-help --yes` in a script). */
  readonly yes: boolean
  /** `link` prints a one-time pairing link; `code` prints a reusable code the helper `notre join`s and reads out. */
  readonly method: 'link' | 'code'
  /** The `notre-invite-1:` line a helper printed: join through its peer link and deliver this host's pairing over it. */
  readonly join?: string | undefined
  /**
   * With `join`: keep this session's installation in a temporary directory deleted when it ends, never the machine's own
   * home. The no-install one-liner passes it; a host with NOTREcode installed that runs `get-help --join` keeps its home.
   */
  readonly temporaryHome?: boolean | undefined
}

/** The effective options: a join decides the scope and lifetime from the invite, and the host may only narrow them. */
type SessionOptions = GetHelpOptions & { readonly scope: AssistScope }

/** What `prepare` built before the profile booted, and what `run` drives once it did. */
interface PreparedHelp {
  /** The host refused consent, or never answered it: the profile boots and `run` says nothing more. */
  readonly admitted: boolean
  readonly session: AssistSessionShape
  readonly options: SessionOptions
  readonly auditPath: string
  /** The delivered path: the invite whose peer link the host's pairing goes back over. */
  readonly invite: Invite | undefined
}

/** How long the pairing offer stays acceptable: one session's worth, from the consent screen to the helper joining. */
const pairingLinkTtlSeconds = 600

/** How often the `code` method looks for a helper asking at its door. */
const requestPoll = Duration.millis(250)

/** One setting as the running installation resolves it: the plugin's own key, honoring every config layer. */
const settingOf = (caller: CallerShape, key: string) => caller.invoke(configResolve, { key }).pipe(Effect.map(resolved => resolved.value))

/** The relay's two addresses as this installation's own Schema validates them, so a typo reads exactly as it did when the boot parsed it. */
const relayOptionsOf = Effect.fn('relay options of')(function* (caller: CallerShape) {
  const url = yield* settingOf(caller, 'relay.url')
  const appUrl = yield* settingOf(caller, 'relay.appUrl')

  return Schema.decodeUnknownOption(RelayOptions)({ url, appUrl })
})

const requireRelay = Effect.fn('relay require')(function* (caller: CallerShape) {
  if ((yield* settingOf(caller, 'relay.enabled')) !== true)
    return yield* failure(
      'the relay is not enabled in this installation',
      'A help session pairs the helper through this installation’s own relay. Run `notre plugins enable relay`, set relay.url and relay.appUrl, then retry.',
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

const consentLines = (options: SessionOptions, auditPath: string) => [
  'Help session on this machine',
  `  scope       ${options.scope}: ${AssistScopes.describe(options.scope)}`,
  // `shell` is never the default: the screen says the person asked for it, and what it costs beyond editing code.
  ...(options.scope === 'shell'
    ? [
        '  caution     shell was asked for explicitly (--scope shell): the helper runs commands as you, not only edits in this project. --scope files covers working on code.',
      ]
    : []),
  '  approvals   reads run without asking and are logged; every change waits for your y / a / n (120 s, then refused)',
  `  lifetime    ${options.minutes} minute(s), then the helper’s device expires by itself`,
  `  joining     ${
    options.join === undefined
      ? options.method === 'link'
        ? 'a one-time pairing link it opens'
        : 'a pairing code it pastes into `notre join`, then the code its screen shows'
      : 'the helper ran `notre assist` for this machine: you are on the delivered path, so nothing is printed to share'
  }`,
  `  audit       ${auditPath} (one JSONL line per call; the same lines print here)`,
  '  stop        q then Enter, or Ctrl-C: the helper’s device is revoked and the session ends',
]

/** The host's consent, asked before anything dials: the whole point is that no link exists until the person agrees. */
const consent = Effect.fn('assist consent')(function* (options: SessionOptions, auditPath: string) {
  const out = yield* Output
  yield* out.status(consentLines(options, auditPath).join('\n'))
  if (options.yes) return 'allowed' as const
  const stdio = yield* Stdio.Stdio
  // A piped `notre get-help` must never read EOF as "yes": it says which flag starts the session unattended.
  if (!(yield* stdio.stdinIsTerminal)) return 'unattended' as const
  yield* out.status('Allow a helper to join this session? [Y/n]')

  // The prompt's default answers a closed terminal too; nothing is admitted before the match code is compared below.
  return Option.match(yield* readTerminalLine, {
    onNone: () => 'allowed' as const,
    onSome: answer => (answer === '' || answer === 'y' || answer === 'yes' ? ('allowed' as const) : ('refused' as const)),
  })
})

const promptLine = (prompt: AssistPrompt) =>
  `? ${prompt.operation}${prompt.summary === '' ? '' : ` (${prompt.summary})`} — [y]es / [a]lways this session / [n]o`

const answerOf = (text: string) => (text === 'y' || text === 'yes' ? 'yes' : text === 'a' || text === 'always' ? 'always' : 'no')

const deviceOf = (device: Device): AssistDevice => ({ id: device.id, did: device.did, name: device.name, code: device.sas ?? '' })

/**
 * The one line the person on this machine answers after comparing the helper's screen. `None` is a closed terminal: it
 * never counts as a yes, and each method has its own words for what that leaves behind.
 */
const compareAndAsk = Effect.fn('compare and ask')(function* (name: string, sas: string, scope: AssistScope) {
  const out = yield* Output
  yield* out.status(
    `helper ${name} is joining (${scope}) and shows code ${sas}; its screen printed the same code before you answer. Compare the two, then answer: a different code means someone is between you, so answer n.`,
  )
  const answered = yield* readTerminalLine

  return Option.map(answered, answer => answer === '' || answer === 'y' || answer === 'yes')
})

/** The device a `devices.list` row names, or a failure that says what to do: every admitted helper is a device of ours. */
const deviceById = Effect.fn('device by id')(function* (caller: CallerShape, id: string) {
  const listed = yield* caller.invoke(devicesList, {})
  const device = listed.devices.find(candidate => candidate.id === id)
  if (device === undefined)
    return yield* failure(`device ${id} vanished after confirmation`, 'Run `notre devices list` to see the devices this installation holds, then start again.')

  return device
})

/**
 * Revokes the helper's device. `false` means it is still paired: the failure is printed with the command that revokes it
 * by hand, and the caller must not claim otherwise. It never fails, so stopping never leaves the terminal in an error.
 */
const revokeHelper = Effect.fn('revoke helper')(function* (args: { readonly caller: CallerShape; readonly deviceId: string }) {
  const out = yield* Output
  return yield* args.caller.invoke(devicesRevoke, { id: args.deviceId, confirm: true } as const).pipe(
    Effect.as(true),
    Effect.catch(error =>
      Effect.as(out.status(`the helper’s device could not be revoked: ${error.message} (run notre devices revoke ${args.deviceId} --yes)`), false),
    ),
  )
})

/** Refuses a helper that paired through a link: its device exists already, so refusing it means revoking it. */
export const refuseLinkHelper = Effect.fn('refuse link helper')(function* (args: {
  readonly caller: CallerShape
  readonly deviceId: string
  readonly terminalClosed: boolean
}) {
  const out = yield* Output
  const revoked = yield* revokeHelper(args)
  const why = args.terminalClosed ? 'the terminal closed before you compared the code' : 'refused'
  yield* out.status(
    revoked ? `${why}: the helper’s device is revoked and nothing ran` : `${why}: nothing ran, but the helper’s device stays paired until you revoke it`,
  )
})

/**
 * Waits for the relay to report a device pairing on this session's offer, then compares its code and admits or revokes it.
 * Every method ends here: the link `notre join` opened, the code the owner decided, the pairing a helper delivered.
 */
const awaitHelper = Effect.fn('helper await')(function* (args: {
  readonly caller: CallerShape
  readonly options: SessionOptions
  readonly paired: Deferred.Deferred<{ readonly deviceId: string; readonly name: string; readonly sas: string }>
  readonly serveFailed: Deferred.Deferred<string>
  /** What expired without a join, in the host's words (`the pairing link`, `the delivered pairing`). */
  readonly pending: string
}) {
  const out = yield* Output
  // Nothing links the two before a helper joins: the link or the delivery is all there is, and it expires.
  const joined = yield* Effect.raceFirst(
    Effect.timeoutOption(Deferred.await(args.paired), Duration.seconds(pairingLinkTtlSeconds)),
    Effect.flatMap(Deferred.await(args.serveFailed), message =>
      Effect.fail(
        failure(`the relay host stopped: ${message}`, 'Check that the relay is reachable from here (notre relay status), then run notre get-help again.'),
      ),
    ),
  )
  if (Option.isNone(joined)) {
    yield* out.status(`no helper joined before ${args.pending} expired; nothing was admitted`)
    return Option.none<Device>()
  }
  const helper = joined.value
  const answer = yield* compareAndAsk(helper.name, helper.sas, args.options.scope)
  if (answer._tag === 'None' || answer.value === false) {
    yield* refuseLinkHelper({ caller: args.caller, deviceId: helper.deviceId, terminalClosed: answer._tag === 'None' })
    return Option.none<Device>()
  }
  yield* args.caller.invoke(devicesConfirm, { id: helper.deviceId, code: helper.sas })

  return Option.some(yield* deviceById(args.caller, helper.deviceId))
})

const mintSessionPairing = (caller: CallerShape, options: SessionOptions) =>
  caller.invoke(devicesPair, {
    expose: [...AssistScopes.operations(options.scope)],
    ttlSeconds: pairingLinkTtlSeconds,
    deviceTtlSeconds: options.minutes * 60,
    confirm: true,
  })

/**
 * The `link` method's host side, unchanged behavior: mint a one-time link, wait for the relay to report the device that
 * opened it, compare the code it shows, confirm it.
 */
const admitLink = Effect.fn('admit link')(function* (args: {
  readonly caller: CallerShape
  readonly options: SessionOptions
  readonly paired: Deferred.Deferred<{ readonly deviceId: string; readonly name: string; readonly sas: string }>
  readonly serveFailed: Deferred.Deferred<string>
}) {
  const out = yield* Output
  const pairing = yield* mintSessionPairing(args.caller, args.options)
  yield* out.status(
    `pairing link ready for ${args.options.scope} (${args.options.minutes} min, helper admitted only after you compare its code). Send it to the helper: they join with \`notre join <link>\`.`,
  )
  yield* out.line(pairing.link)
  return yield* awaitHelper({ caller: args.caller, options: args.options, paired: args.paired, serveFailed: args.serveFailed, pending: 'the pairing link' })
})

/** The relay settings a `--join` host needs, from the invite's peer link: a host with nothing installed takes the helper's. */
const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const RelaySection = Schema.Struct({ enabled: Schema.optionalKey(Schema.Boolean), config: Schema.optionalKey(JsonRecord) })
type RelaySection = typeof RelaySection.Type

const jsonRecordOf = (value: Schema.Json | undefined): typeof JsonRecord.Type =>
  Option.getOrElse(Schema.decodeUnknownOption(JsonRecord)(value ?? {}), (): typeof JsonRecord.Type => ({}))

const relaySectionOf = (value: Schema.Json | undefined): RelaySection =>
  Option.getOrElse(Schema.decodeUnknownOption(RelaySection)(value ?? {}), (): RelaySection => ({}))

const prepareJoinRelay = Effect.fn('join relay prepare')(function* (invite: Invite) {
  const out = yield* Output
  const link = PairingLinks.parse(invite.peerLink)
  if (Option.isNone(link))
    return yield* failure(
      'the invite’s peer link is malformed',
      'Ask the helper for a fresh line: each `notre assist` prints one blob, and a paste that lost characters cannot pair.',
    )
  const paths = yield* runtimePaths()
  const store = yield* ConfigStores.file({ home: paths.home })
  const current: JsonObject = Option.getOrElse(yield* store.read({ scope: 'installation' }), () => ({}))
  const plugins = jsonRecordOf(current['plugins'])
  const builtin = jsonRecordOf(plugins['builtin'])
  const relay = relaySectionOf(builtin['relay'])
  // An installation that already runs its own relay keeps it: the helper only needs to reach whichever relay the host
  // mints on, and the peer link already proved it can reach the helper's.
  if (relay.enabled === true && relay.config?.['url'] !== undefined && relay.config['appUrl'] !== undefined) return
  yield* store.write(
    { scope: 'installation' },
    {
      ...current,
      plugins: {
        ...plugins,
        builtin: { ...builtin, relay: { enabled: true, config: { ...relay.config, url: link.value.relay, appUrl: invite.relayAppUrl } } },
      },
    },
  )
  yield* out.status(`this installation had no relay of its own: using ${link.value.relay} (the helper’s) for this session; nothing else in your config changed`)
})

/**
 * The delivered path (a host with nothing installed): mint this machine's scoped pairing, hand its link to the helper's
 * running `notre assist` through the invite's peer pairing, then wait for the helper to join. The link is never printed:
 * only the host and the helper ever see it.
 */
const admitJoined = Effect.fn('admit joined')(function* (args: {
  readonly caller: CallerShape
  readonly options: SessionOptions
  readonly invite: Invite
  readonly paired: Deferred.Deferred<{ readonly deviceId: string; readonly name: string; readonly sas: string }>
  readonly serveFailed: Deferred.Deferred<string>
}) {
  const out = yield* Output
  const pairing = yield* mintSessionPairing(args.caller, args.options)
  // `include` adds the granted ids that no plugin marked; `operations` drops every marked tool the scope does not grant.
  const granted = [...AssistScopes.operations(args.options.scope)]
  const catalog = yield* args.caller.invoke(toolsList, { include: granted, operations: granted })
  const tools: ReadonlyArray<AssistTool> = catalog.tools.map(tool => {
    const base: AssistTool = {
      operation: tool.operation,
      description: tool.description,
      inputSchema: tool.inputSchema,
      readOnly: tool.readOnly,
      destructive: tool.destructive,
    }
    return tool.title === undefined ? base : { ...base, title: tool.title }
  })
  const peerLink = Option.getOrUndefined(PairingLinks.parse(args.invite.peerLink))
  if (peerLink === undefined)
    return yield* failure(
      'the invite’s peer link is malformed',
      'Ask the helper for a fresh line: each `notre assist` prints one blob, and a paste that lost characters cannot pair.',
    )
  const peer = yield* pairDevice({ link: peerLink, name: 'host' }).pipe(
    Effect.provide(Layer.mergeAll(relayCryptoLayer, Socket.layerWebSocketConstructorGlobal)),
    Effect.mapError(error =>
      failure(
        `could not reach ${args.invite.helper} through the invite's peer link: ${error.message}`,
        'The line expires after 10 minutes and works once: ask them to run `notre assist` again and send the new line.',
      ),
    ),
  )
  yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* connect(RelaySocket.url(peer), { token: peer.token })
      const delivery: AssistDelivery = {
        invite: args.invite.id,
        link: pairing.link,
        scope: args.options.scope,
        minutes: args.options.minutes,
        tools,
      }
      const encoded = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(assistDeliver.input))(delivery).pipe(Effect.orDie)
      const delivered = yield* Effect.result(client.invokeById(assistDeliver.id, encoded))
      if (delivered._tag === 'Failure')
        return yield* failure(
          `the helper did not accept the session (${delivered.failure._tag})`,
          `Ask ${args.invite.helper} for a fresh line: an invite is single use and expires in 10 minutes, and the accept happens on their running \`notre assist\`.`,
        )
    }).pipe(Effect.provide(RelaySocket.layer(peer)), Effect.provide(Socket.layerWebSocketConstructorGlobal)),
  )
  yield* out.status(
    `handed the host’s pairing to ${args.invite.helper} (${args.options.scope}, ${args.options.minutes} min); it was not printed and cannot be reused.`,
  )
  return yield* awaitHelper({
    caller: args.caller,
    options: args.options,
    paired: args.paired,
    serveFailed: args.serveFailed,
    pending: 'the delivered pairing',
  })
})

/**
 * The `code` method's host side: a reusable code the helper pastes into `notre join`. The helper's screen then shows the
 * match code its own handshake fixed; this machine shows the same one for the owner to compare, and the decision is what
 * creates the device — nothing exists to admit before it.
 */
const admitCode = Effect.fn('admit code')(function* (args: { readonly caller: CallerShape; readonly options: SessionOptions }) {
  const out = yield* Output
  const offer = yield* args.caller.invoke(pairingOffer, {
    method: 'code',
    grant: { expose: [...AssistScopes.operations(args.options.scope)], deviceTtlSeconds: args.options.minutes * 60 },
    ttlSeconds: pairingLinkTtlSeconds,
  })
  const code = offer.present.find(present => present.kind === 'code')?.value ?? ''
  if (code === '')
    return yield* failure(
      'the pairing code method offered nothing to show',
      'Enable the relay on this installation (`notre plugins enable relay`), then run notre get-help again.',
    )
  yield* out.status(
    `pairing code ready for ${args.options.scope} (${args.options.minutes} min, helper admitted only after you compare its code). Send the helper this line: they run \`notre join <code>\`.`,
  )
  yield* out.line(code)

  const asked = yield* args.caller
    .invoke(pairingRequests, { method: 'code', offer: offer.id })
    .pipe(
      Effect.repeat({ until: requests => requests.length > 0, schedule: Schedule.spaced(requestPoll) }),
      Effect.timeoutOption(Duration.seconds(pairingLinkTtlSeconds)),
    )
  if (Option.isNone(asked)) {
    yield* out.status('no helper joined before the pairing code expired; nothing was admitted')
    return Option.none<Device>()
  }
  const request = asked.value[0]
  if (request === undefined) return Option.none<Device>()
  const answer = yield* compareAndAsk(request.name, request.code ?? '', args.options.scope)
  const admitted = answer._tag === 'Some' && answer.value
  const decided = yield* args.caller.invoke(pairingDecide, { request: request.id, method: 'code', allow: admitted, confirm: true } as const)
  if (!admitted) {
    yield* out.status(
      answer._tag === 'None'
        ? 'the terminal closed before you compared the code: the helper was refused and no device was created'
        : 'refused: the helper was told no and no device was created',
    )
    return Option.none<Device>()
  }
  if (decided.deviceId === null)
    return yield* failure('the pairing decision created no device', 'Ask the helper for a fresh join (`notre join <code>`), then answer again on this screen.')

  return Option.some(yield* deviceById(args.caller, decided.deviceId))
})

/**
 * The host's side of a help session: admit one helper with the chosen pairing method, then guard every call it makes
 * until the host stops. The helper's `notre join` is the other side; `notre get-help --invite` (a host with nothing
 * installed) is lane A3.
 */
const runSession = (args: {
  readonly caller: CallerShape
  readonly session: AssistSessionShape
  readonly options: SessionOptions
  readonly auditPath: string
  /** The delivered path: the invite whose peer link the host's pairing goes back over. */
  readonly invite?: Invite | undefined
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { caller, session, options, auditPath, invite } = args
      const out = yield* Output
      yield* requireRelay(caller)
      /** The device paired in this session: cleanup revokes it, so stopping leaves no access behind. */
      const pairedDevice = yield* Ref.make<string | undefined>(undefined)
      const pendingPrompt = yield* Ref.make<AssistPrompt | undefined>(undefined)

      const cleanup = Effect.gen(function* () {
        yield* session.end('stopped')
        const id = yield* Ref.get(pairedDevice)
        if (id !== undefined) yield* revokeHelper({ caller, deviceId: id })
        yield* out.status(`session ended; audit written to ${auditPath}`)
      })

      yield* Effect.gen(function* () {
        const paired = yield* Deferred.make<{ readonly deviceId: string; readonly name: string; readonly sas: string }>()
        const serveFailed = yield* Deferred.make<string>()
        yield* caller.stream(relayServe, {}).pipe(
          Stream.runForEach((event): Effect.Effect<void> => {
            return Match.value(event).pipe(
              Match.tags({
                Connected: () => out.status('relay connected; waiting for the helper to join'),
                Paired: event => Deferred.succeed(paired, { deviceId: event.deviceId, name: event.name, sas: event.sas }),
                Disconnected: event => out.status(`relay connection lost (${event.reason}); reconnecting`),
              }),
              Match.orElse(() => Effect.void),
            )
          }),
          // A stream failure reaches a command as the CLI renders it (the relay's own message), which is what this prints.
          Effect.catch(error => Deferred.succeed(serveFailed, error.message)),
          Effect.forkScoped,
        )

        const admittedDevice =
          invite !== undefined
            ? yield* admitJoined({ caller, options, invite, paired, serveFailed })
            : options.method === 'link'
              ? yield* admitLink({ caller, options, paired, serveFailed })
              : yield* admitCode({ caller, options })
        if (Option.isNone(admittedDevice)) return
        const admitted = admittedDevice.value
        yield* Ref.set(pairedDevice, admitted.id)
        yield* session.open(deviceOf(admitted))
        // The carrier the helper's handshake won on, as its own screen shows it: a direct path or the relay.
        const status = yield* caller.invoke(relayStatus, {})
        const path = status.devicePaths.find(each => each.deviceId === admitted.id)?.path
        yield* out.status(
          `session live for ${admitted.name}${path === undefined ? '' : ` (${describeCarrierPath(path)})`}: reads are logged, every change asks you. Press q then Enter (or Ctrl-C) to stop.`,
        )

        // The live log and the answer loop are separate: a change must not wait for the next log line to be printed.
        yield* liveLog(session).pipe(
          Stream.runForEach((event: AssistEvent) => {
            if (event._tag === 'Call') return out.status(event.line)
            if (event._tag === 'Prompt') return Effect.andThen(Ref.set(pendingPrompt, event.prompt), out.status(promptLine(event.prompt)))
            return Effect.void
          }),
          Effect.forkScoped,
        )

        while (true) {
          const read = yield* readTerminalLine
          // A closed terminal ends the session exactly like `q`: nobody is left to answer, and the helper's access must
          // not outlive the person who granted it. Reading EOF as an empty line here would spin this loop forever.
          if (Option.isNone(read)) {
            yield* out.status('the terminal closed: the session stops and the helper’s device is revoked')
            return
          }
          const line = read.value
          if (line === 'q' || line === 'quit' || line === 'stop') return
          const waiting = yield* Ref.getAndSet(pendingPrompt, undefined)
          if (waiting !== undefined) {
            if (line === '') {
              yield* Ref.set(pendingPrompt, waiting)
              yield* out.status('answer y, a (always this session) or n')
              continue
            }
            yield* session.decide(waiting, answerOf(line))
            continue
          }
          if (line === '') continue
          yield* out.status('nothing is waiting for an answer; q then Enter stops the session')
        }
      }).pipe(Effect.ensuring(cleanup))
    }),
  )

/**
 * Everything `notre get-help` must do while no kernel exists yet: refuse a request that cannot work, ask for consent, build
 * the session the guard plugin protects, and point the boot at a throwaway installation when the helper's line asked for
 * one. `run` then drives the session inside the profile this returns.
 */
const prepareHelp = Effect.fn('help prepare')(function* (requested: GetHelpOptions): Effect.fn.Return<CliPreparation<PreparedHelp>, unknown, PrepareServices> {
  const out = yield* Output
  if (!Number.isInteger(requested.minutes) || requested.minutes < 1 || requested.minutes > 525_600)
    return yield* failure(
      `--minutes must be between 1 and 525600 (one year), got ${requested.minutes}`,
      'Pass a whole number of minutes, for example --minutes 60.',
    )
  const invite =
    requested.join === undefined
      ? undefined
      : (Option.getOrUndefined(Invites.decode(requested.join)) ??
        (yield* failure(
          'this is not a `notre-invite-1:` line `notre assist` printed',
          'Ask the helper to run `notre assist` and send the whole line: it starts with `d=$(mktemp -d)` and ends with `get-help --join notre-invite-1:…`. The blob cannot be repaired by hand.',
        )))
  if (requested.temporaryHome === true && invite === undefined)
    return yield* failure(
      '--temporary-home needs --join',
      'A temporary installation has no relay of its own: pass the line a helper printed with `notre assist` (--join), or drop --temporary-home to use this installation.',
    )
  // A join decides the scope and lifetime: the host may narrow them on the command line, never widen what it was asked.
  const options: SessionOptions = {
    ...requested,
    scope: invite === undefined ? (requested.scope ?? 'files') : AssistScopes.narrow(invite.scope, requested.scope),
    minutes: invite === undefined ? requested.minutes : Math.min(requested.minutes, invite.minutes),
  }
  const path = yield* Path.Path
  const project = yield* projectPath
  const now = yield* Clock.currentTimeMillis
  const auditPath = path.join(project, `notre-get-help-${new Date(now).toISOString().replace(/[:.]/gu, '-')}.log`)
  const session = yield* makeAssistSession({ scope: options.scope, trustSession: options.trustSession, auditPath })
  const plugins = [assistPlugin({ session })]
  const answer = yield* consent(options, auditPath)
  if (answer === 'unattended')
    return yield* failure(
      'no terminal to ask for consent on',
      'A piped or scripted `notre get-help` starts nothing unless you pass --yes, because a help session lets someone else act on this machine.',
    )
  if (answer === 'refused') {
    yield* out.status('nothing started: no pairing link was minted and the helper’s access stays closed')
    return { plugins, value: { admitted: false, session, options, auditPath, invite } }
  }
  // Before the profile boots: the relay the peer link names must be in the config the boot reads.
  const joined = invite === undefined ? Effect.void : prepareJoinRelay(invite)
  if (requested.temporaryHome !== true) {
    yield* joined
    return { plugins, value: { admitted: true, session, options, auditPath, invite } }
  }
  const fs = yield* FileSystem.FileSystem
  // Scoped: the directory (its config, keys and database) is deleted when the session ends, by q, Ctrl-C or a failure.
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-get-help-home-' })
  yield* out.status(`this session runs in a temporary installation at ${home}; it is deleted when the session ends`)
  const environment = { NOTRECODE_HOME: home }
  yield* joined.pipe(Effect.provide(ConfigProvider.layerAdd(ConfigProvider.fromUnknown(environment), { asPrimary: true })))

  return { plugins, environment, value: { admitted: true, session, options, auditPath, invite } }
})

/** The host's session, once the profile that guards it is up: nothing at all when the host refused consent. */
const helpSession = (prepared: PreparedHelp) =>
  prepared.admitted
    ? Effect.gen(function* () {
        const caller = yield* Caller
        yield* runSession({
          caller,
          session: prepared.session,
          options: prepared.options,
          auditPath: prepared.auditPath,
          invite: prepared.invite,
        })
      })
    : Effect.void

const noFields = Schema.Struct({})

/** The scopes a session can ask for, in the order the help lists them. */
const scopes = ['read', 'files', 'shell'] as const
const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))

/**
 * `notre get-help`: the host's side of a help session. It is a contribution of `@notrecode/assist`, so help, completion and the
 * typo guard read it from the manifest and the module loads only when someone runs it.
 */
export const getHelpCommand = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    scope: Schema.optionalKey(
      Schema.Literals(scopes).annotate({
        description:
          'What the helper may reach: read (reads only), files (reads and file changes), shell (the whole account: commands too). Default files, or the invite’s request with --join (never wider than it). shell is only used when asked for: it runs commands as you.',
      }),
    ),
    minutes: Schema.optionalKey(Schema.Int.annotate({ description: 'How long the helper’s device stays admitted, in minutes (1–525600). Default 60.' })),
    trustSession: toggle('Answer "always this session" up front: changes run without asking. Every call is still logged.'),
    yes: toggle('Accept the consent screen on the command line (scripts); a piped run without it starts nothing.'),
    method: Schema.optionalKey(
      Schema.Literals(['link', 'code']).annotate({
        description:
          'How the helper joins: link (one-time pairing link, today) or code (the reusable match-code door, with the relay’s pairing method). Ignored with --join: the invite decides.',
      }),
    ),
    join: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'The `notre-invite-1:` line a helper printed with `notre assist`: join through its pairing link, deliver this machine’s pairing back, and let the helper in (nothing is printed to share).',
      }),
    ),
    temporaryHome: toggle(
      'With --join: run the session in a temporary installation deleted when it ends, not this machine’s notrecode home. The line `notre assist` prints passes it.',
    ),
  }),
  prepare: ({ flags }) =>
    prepareHelp({
      scope: flags.scope,
      minutes: flags.minutes ?? 60,
      trustSession: flags.trustSession === true,
      yes: flags.yes === true,
      method: flags.method ?? 'link',
      join: flags.join,
      temporaryHome: flags.temporaryHome,
    }),
  run: ({ prepared }) => helpSession(prepared),
})
