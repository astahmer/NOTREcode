import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { portalsPanel, portalsStatusItem } from './ui-metadata.ts'
import { KeyIdentities } from '@notrecode/federation/identity'
import { loadInstallationIdentity } from '@notrecode/federation/store'
import { type KeyIdentity } from '@notrecode/federation/identity'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { delegationChain } from '@notrecode/kernel/delegation'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel, type KernelShape, KernelHandle, KernelNotReady } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type Right, threadsAccess } from '@notrecode/members/contracts'
import { fleetTunnel } from '@notrecode/fleet/contracts'
import { processesList, processesScratchList } from '@notrecode/processes/contracts'
import { RelayCarriers } from '@notrecode/relay/carrier'
import { PortalChannelRefused, RelayPortals } from '@notrecode/relay/config'
import { relayStatus } from '@notrecode/relay/contracts'
import { migrate } from '@notrecode/storage'
import { Clock, Context, Effect, Layer, Match, Option, PubSub, Schema, Stream } from 'effect'
import { Digest, SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { attachPortal, PortalLinks } from './attach.ts'
import {
  type Portal,
  type PortalCarrier,
  PortalListed,
  PortalNotFound,
  type PortalsError,
  type PortalRefusedReason,
  PortalRefused,
  PortalStorageFailure,
  portalsAttach,
  portalsAudit,
  portalsClose,
  portalsConnect,
  portalsExtend,
  portalsLink,
  portalsList,
  portalsOpen,
  portalsPublish,
  portalsRoute,
  portalsTicket,
  portalsUnpublish,
  operations,
} from './contracts.ts'
import { type PortalForwardRefused, forwardPortal } from './forward.ts'
import { makePortalGateway, type PortalGatewayShape } from './gateway.ts'
import { type PortalAnswer, serveMux } from './mux.ts'
import { layerLocalAppSocket } from './node.ts'
import { makePortalTunnels } from './publish.ts'
import { PortalsOptions, type PortalsOptions as PortalsOptionsType, settingsOf } from './settings.ts'
import { makePortalsStore, migrations, type NewPortal, type NewPortalEvent } from './store.ts'

/**
 * Portals (VISION §5.13): one local port of a thread owner's machine, reachable by everyone who may read the thread.
 * A portal is always `127.0.0.1` on this installation: a caller names a port, never a host, and opening one probes it
 * first. Rights come from the members plugin when it is loaded (`threads.access` as the caller, which follows an
 * agent's `onBehalfOf` chain); with membership off, only the installation owner may open and connect. Expiry is
 * derived on read, so no sweeper has to run. Nothing is exposed beyond this machine: the carriers arrive in chunks C
 * and E.
 */

/** Every right, in the order `threads.access` reports them; used only while the members plugin is off. */
const allRights: ReadonlyArray<Right> = ['read', 'queue', 'steer', 'approve', 'manage']

/** `ptl_` plus 12 lowercase base32 characters (RFC 4648 alphabet), from 8 random bytes. */
const base32 = (bytes: Uint8Array): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  let buffer = 0
  let bits = 0
  let out = ''
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += alphabet[(buffer >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += alphabet[(buffer << (5 - bits)) & 31]
  return out
}

const refused = (reason: PortalRefusedReason, message: string, hint: string) => new PortalRefused({ reason, message, hint })

/** What a link to another installation waits on: the relay, dialing the address `relay.url` names. */
const relayNeed = { plugin: 'relay', setting: 'relay.url' } as const

const ATTACH_HINT = 'Retry `notre portals attach <link>`; if it keeps failing, open the portal again on the owner installation.'

/** The installation key and the crypto its loader needs, built once per generation for `portals.attach`. */
const attachCrypto = Layer.merge(SecureRandom.layerWebCrypto, Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))).pipe(
  Layer.provideMerge(KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))))),
)

/** A carrier failure's own words, never a path or a header: what a person can act on. */
const FailureMessage = Schema.Struct({ message: Schema.String })
const describeError = (error: unknown): string =>
  error instanceof Error
    ? error.message
    : Option.match(Schema.decodeUnknownOption(FailureMessage)(error), { onNone: () => 'the portal stream failed', onSome: each => each.message })

const storeFailure = (message: string) =>
  new PortalStorageFailure({ message, hint: 'Retry; if it keeps failing, check that the SQLite database file is writable and not locked.' })

const notFound = (id: string) =>
  new PortalNotFound({
    id,
    hint: 'List the portals with `notre portals list <thread>`; the id looks like `ptl_…`.',
  })

/** What a caller sees of a portal: a reader without `manage` never learns the owner's port or process name. */
const listed = (portal: Portal, canManage: boolean): PortalListed =>
  canManage
    ? portal
    : {
        id: portal.id,
        thread: portal.thread,
        owner: portal.owner,
        title: portal.title,
        publicUrl: portal.publicUrl ?? null,
        createdAt: portal.createdAt,
        expiresAt: portal.expiresAt,
        closedAt: portal.closedAt,
        status: portal.status,
      }

const exposures = exposeTools({
  name: 'portals',
  entries: [
    {
      _tag: 'Tool',
      operation: portalsOpen.id,
      title: 'Open a local portal on a thread',
      cli: {
        positional: ['thread'],
        flags: { port: 'port', process: 'process', portName: 'port-name', title: 'title', ttlSeconds: 'ttl-seconds' },
        capabilities: [],
      },
      render: { _tag: 'Text', lines: [{ status: 'opened {id}: 127.0.0.1:{port}' }, 'expires {expiresAt|time}'] },
    },
    {
      _tag: 'Tool',
      operation: portalsList.id,
      title: 'A thread’s portals',
      cli: { positional: ['thread'], capabilities: [] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'id', value: '{id}' },
          { label: 'port', value: '{port}' },
          { label: 'status', value: '{status}' },
          { label: 'expires', value: '{expiresAt|time}' },
        ],
        empty: 'no portal.',
      },
    },
    {
      _tag: 'Tool',
      operation: portalsClose.id,
      destructive: true,
      title: 'Close a portal',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'closed {id}; every open channel ends now.' }] },
    },
    {
      _tag: 'Tool',
      operation: portalsExtend.id,
      title: 'Extend a portal’s lifetime',
      cli: { positional: ['portal'], flags: { ttlSeconds: 'ttl-seconds' }, capabilities: [] },
      render: { _tag: 'Text', lines: ['{id} now expires {expiresAt|time}'] },
    },
    {
      _tag: 'Tool',
      operation: portalsPublish.id,
      destructive: true,
      title: 'Publish a portal at a public URL',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'published {id}: {publicUrl}' }] },
    },
    {
      _tag: 'Tool',
      operation: portalsUnpublish.id,
      destructive: true,
      title: 'Stop a portal’s public link',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'unpublished {id}; the portal stays open for its thread.' }] },
    },
    {
      _tag: 'Tool',
      operation: portalsTicket.id,
      title: 'A gateway ticket for a portal',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{url}'] },
    },
    {
      _tag: 'Tool',
      operation: portalsLink.id,
      title: 'A portal link for another installation',
      cli: { positional: ['id'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{link}'] },
    },
    {
      _tag: 'Tool',
      operation: portalsAudit.id,
      title: 'A thread’s portal activity',
      cli: { positional: ['thread'], capabilities: [] },
      render: {
        _tag: 'Table',
        columns: [
          { label: 'at', value: '{at|time}' },
          { label: 'kind', value: '{kind}' },
          { label: 'participant', value: '{participant}' },
          { label: 'carrier', value: '{carrier}' },
          { label: 'streams', value: '{streams}' },
        ],
        empty: 'no portal activity.',
      },
    },
    {
      _tag: 'Tool',
      operation: portalsRoute.id,
      title: 'Move a portal to the port a moved service answers on',
      destructive: true,
      cli: { positional: ['id'], flags: { receipt: 'receipt' }, capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: 'moved {portal} to 127.0.0.1:{port} under {epoch}' }] },
    },
    {
      _tag: 'Internal',
      operation: portalsConnect.id,
      reason: 'the one access check every carrier runs as the viewer; it is never offered as a tool',
    },
    {
      _tag: 'Internal',
      operation: portalsAttach.id,
      reason:
        'it serves a listener on this machine for as long as its stream runs, which only the local CLI does; a remote or tool caller would serve the wrong loopback',
    },
  ],
})

/** `plugins.builtin.portals.config` plus the seams the host (or a test) needs. */
export interface PortalsPluginOptions extends PortalsOptionsType {
  /** Ports the runtime's own server and its transport listen on: never a portal target. The runtime fills this. */
  readonly reservedPorts?: ReadonlyArray<number> | undefined
  /** The installation owner participant: the only caller that opens or connects while the members plugin is off. */
  readonly owner?: Participant | undefined
  /** Test and host injection: a fixed clock. Omitted uses `Clock.currentTimeMillis`. */
  readonly now?: Effect.Effect<number> | undefined
  /**
   * The browser gateway `notre serve` runs: one listener per open portal. `false` disables it (a CLI process mints no
   * gateway ticket); the runtime passes the served host so a phone or a guest can reach the listener.
   */
  readonly gateway?: { readonly bindHost?: string | undefined; readonly urlHost?: string | undefined } | false | undefined
  /** Test and host injection: the HTTP client the forwarder uses. Omitted builds the platform fetch client. */
  readonly httpClient?: HttpClient.HttpClient | undefined
  /** Test and host injection: the WebSocket constructor. Omitted builds the platform's: one that can pause for the local app. */
  readonly socket?: Socket.WebSocketConstructor['Service'] | undefined
  /** Test and host injection: the installation key `portals.attach` signs a relay channel with. */
  readonly identity?: KeyIdentity | undefined
}

export const portalsPlugin = (options: PortalsPluginOptions = {}) =>
  definePlugin({
    id: 'portals',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = settingsOf(yield* Schema.decodeUnknownEffect(PortalsOptions)(options))
      const reservedPorts = new Set(options.reservedPorts ?? [])
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'portals', migrations })
      const store = makePortalsStore(sql)
      /** The tunnel processes of published portals; they die with this generation and with their portal. */
      const tunnels = yield* makePortalTunnels
      const crypto = yield* Layer.build(Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
      const random = Context.get(crypto, SecureRandom.SecureRandom)
      const now = options.now ?? Clock.currentTimeMillis

      /**
       * The HTTP client and WebSocket constructor the forwarder needs. Built once per generation from the platform, so a
       * kernel without them (a plugin unit test) still loads and only a carrier that forwards pays for them.
       */
      const http = options.httpClient ?? Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient)
      const webSocket = options.socket ?? Context.get(yield* Layer.build(Socket.layerWebSocketConstructorGlobal), Socket.WebSocketConstructor)
      /** The local app's WebSocket is read by a client that can pause, so a slow browser slows the app, not this process. */
      const appSocket = options.socket ?? Context.get(yield* Layer.build(layerLocalAppSocket), Socket.WebSocketConstructor)
      // Attaching signs a relay channel as this installation; the key is the same one every other plugin signs with.
      const attachIdentity = options.identity ?? Option.getOrUndefined(yield* loadInstallationIdentity.pipe(Effect.provide(attachCrypto), Effect.option))
      /**
       * The direct carriers this installation can dial with `notre portals attach` (`carrier-lan`, `carrier-iroh`), read per
       * attach so enabling one applies to the next. Empty when no carrier plugin is part of this kernel: the attach then
       * takes the relay the link names, exactly as before.
       */
      /**
       * The direct carriers this installation can dial with `notre portals attach` (`carrier-lan`, `carrier-iroh`), read per
       * attach from the registry the composition root provides so enabling one applies to the next. `undefined` when no
       * carrier plugin is part of this kernel: the attach then takes the relay the link names, exactly as before.
       */
      const attachCarriers = Option.getOrUndefined(yield* Effect.serviceOption(RelayCarriers))?.current

      /** A portal closing ends its open channels at once, the relay's `revoked` pattern: no carrier polls a dead portal. */
      const ended = yield* PubSub.unbounded<string>()

      const newPortalId = Effect.map(random.randomBytes(8), bytes => `ptl_${base32(bytes).slice(0, 12)}`)

      const record = (event: Omit<NewPortalEvent, 'streams' | 'bytesIn' | 'bytesOut'>): Effect.Effect<void, PortalStorageFailure> =>
        store.recordEvent({ ...event, streams: 0, bytesIn: 0, bytesOut: 0 })

      /** The installation owner, or an agent acting for it: the fallback when the members plugin is not loaded. */
      const ownerId = options.owner?.id
      const ownerHolds = (participant: Participant): boolean => ownerId !== undefined && delegationChain(participant).some(hop => hop.id === ownerId)

      /**
       * The caller's rights on a thread. Members loaded: `threads.access` as the caller decides, so an agent acting for
       * a manager has the manager's rights and a guest the invitation's. Members off: only the installation owner (or
       * its agent) may do anything, and everyone else gets `members-off`.
       */
      const rightsOn = (kernel: KernelShape, thread: string): Effect.Effect<ReadonlyArray<Right>, PortalRefused | PortalStorageFailure> =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          if (!(yield* isLoaded(kernel, threadsAccess.id))) {
            if (ownerHolds(invocation.participant)) return allRights
            return yield* refused(
              'members-off',
              `${invocation.participant.id} is not this installation's owner, and membership is off`,
              'Ask the installation owner to open the portal, or turn membership on with `notre orgs create <id>`.',
            )
          }
          return yield* kernel.invoke(threadsAccess, { thread }).pipe(
            Effect.map(access => access.rights),
            // Each tag keeps its meaning; a failure that is not the members guard's own is not turned into success.
            Effect.mapError(error =>
              Match.value(error).pipe(
                Match.tag('OperationDenied', denied =>
                  refused('forbidden', denied.reason, denied.hint ?? `Ask a thread manager to share the thread with you.`),
                ),
                Match.tag('MembersFailure', failed => refused('invalid', `the thread ${thread} cannot be read: ${failed.message}`, failed.hint)),
                Match.tag('ResolutionError', () =>
                  refused(
                    'members-off',
                    `membership is not answering, so nobody but the owner may open a portal`,
                    'Retry; if it keeps failing, check that the members plugin is healthy (`notre doctor`).',
                  ),
                ),
                Match.orElse(other => storeFailure(`the thread access could not be checked (${other._tag})`)),
              ),
            ),
          )
        })

      const requireRight = (kernel: KernelShape, thread: string, right: Right): Effect.Effect<ReadonlyArray<Right>, PortalRefused | PortalStorageFailure> =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const held = yield* rightsOn(kernel, thread)
          if (held.includes(right)) return held
          const hint =
            right === 'manage'
              ? `Ask a thread manager to do it, or have the thread shared with you: \`notre threads share ${thread} --with ${invocation.participant.id} --rights manage\`.`
              : `Ask a thread manager to share the thread with you: \`notre threads share ${thread} --with ${invocation.participant.id} --rights read\`.`
          return yield* refused('forbidden', `${invocation.participant.id} needs the ${right} right on thread ${thread} to do this`, hint)
        })

      const portalById = (id: string, at: number): Effect.Effect<Portal, PortalNotFound | PortalStorageFailure> =>
        Effect.flatMap(store.byId({ id, now: at }), portal => (portal === null ? Effect.fail(notFound(id)) : Effect.succeed(portal)))

      /** Resolve the port from `port`, or from the named process's exported ports through `processes.list`. */
      const resolvePort = (
        kernel: KernelShape,
        input: { readonly port?: number | undefined; readonly process?: string | undefined; readonly portName?: string | undefined },
      ): Effect.Effect<number, PortalRefused | PortalStorageFailure> =>
        Effect.gen(function* () {
          if (input.port !== undefined) return input.port
          if (input.process === undefined)
            return yield* refused(
              'invalid',
              'no port to open',
              'Pass the dev server port (`notre portals open <thread> --port 5173`), or name a `process` whose exported port carries the portal.',
            )
          if (!(yield* isLoaded(kernel, processesList.id)))
            return yield* refused(
              'invalid',
              `the process ${input.process} cannot be resolved: the processes plugin is not loaded`,
              'Run `notre plugins enable processes`, or pass the port with `--port`.',
            )
          const processes = yield* kernel
            .invoke(processesList, {})
            .pipe(Effect.mapError(error => storeFailure(`the process list could not be read (${error._tag})`)))
          const found = processes.find(process => process.name === input.process)
          if (found === undefined)
            return yield* refused(
              'invalid',
              `no process ${input.process}`,
              'List the processes with `notre processes list`, start it, or pass the port with `--port`.',
            )
          const named = Object.entries(found.ports).find(([name]) => name === input.portName) ?? Object.entries(found.ports)[0]
          if (named === undefined)
            return yield* refused(
              'invalid',
              `the process ${input.process} exports no port${input.portName === undefined ? '' : ` named ${input.portName}`}`,
              'Pass the port it actually listens on with `--port`, or start the process with an exported port.',
            )
          if (found.worker === undefined) return named[1]
          // A process placed on a fleet worker listens there: the portal carries the host end of a tunnel over the
          // worker's own outbound connection, which the probe below then reaches like any local port.
          if (!(yield* isLoaded(kernel, fleetTunnel.id)))
            return yield* refused(
              'invalid',
              `the process ${input.process} runs on worker ${found.worker}, and the fleet plugin is not loaded`,
              'Enable the fleet (fleet.enabled).',
            )
          const tunnel = yield* kernel
            .invoke(fleetTunnel, { worker: found.worker, port: named[1] })
            .pipe(
              Effect.mapError(error =>
                refused(
                  'invalid',
                  `no tunnel to ${named[1]} on worker ${found.worker}: ${error.message}`,
                  'hint' in error ? String(error.hint) : 'Check the worker with `notre fleet workers`.',
                ),
              ),
            )

          return tunnel.localPort
        })

      /**
       * A TCP connection to 127.0.0.1:<port>, closed at once. `makeNet` alone connects lazily: acquiring the reader is
       * what establishes the connection, so that is the check. Any socket failure means nothing usable listens there.
       */
      const probeListening = (port: number): Effect.Effect<void, PortalRefused> =>
        Effect.scoped(
          Effect.gen(function* () {
            const socket = yield* NodeSocket.makeNet({ host: '127.0.0.1', port, openTimeout: 1_000 })
            yield* socket.reader
          }),
        ).pipe(
          Effect.asVoid,
          Effect.catchTag('SocketError', () =>
            Effect.fail(
              refused(
                'not-listening',
                `nothing is listening on 127.0.0.1:${port}`,
                `Start the app on port ${port} and check that it accepts a TCP connection on 127.0.0.1, then retry.`,
              ),
            ),
          ),
        )

      const open = (input: {
        readonly thread: string
        readonly port?: number | undefined
        readonly process?: string | undefined
        readonly portName?: string | undefined
        readonly title?: string | undefined
        readonly ttlSeconds?: number | undefined
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          yield* requireRight(kernel, input.thread, 'manage')
          const port = yield* resolvePort(kernel, input)
          if (reservedPorts.has(port))
            return yield* refused(
              'reserved',
              `port ${port} belongs to NOTREcode's own server or transport`,
              "Open the portal on the app's dev server port instead: `notre portals open <thread> --port <dev port>`.",
            )
          const ttlSeconds = input.ttlSeconds ?? settings.defaultTtlSeconds
          if (ttlSeconds > settings.maxTtlSeconds)
            return yield* refused(
              'invalid',
              `${ttlSeconds} s is past portals.maxTtlSeconds (${settings.maxTtlSeconds} s)`,
              `Open it with at most --ttl-seconds ${settings.maxTtlSeconds}, or raise portals.maxTtlSeconds in the plugin config.`,
            )
          yield* probeListening(port)
          const at = yield* now
          const id = yield* newPortalId
          const stored = {
            id,
            thread: input.thread,
            owner: invocation.participant.id,
            port,
            process: input.process ?? null,
            title: input.title ?? `127.0.0.1:${port}`,
            publicUrl: null,
            createdAt: at,
            expiresAt: at + ttlSeconds * 1_000,
            closedAt: null,
          } satisfies NewPortal
          yield* store.insert(stored)
          yield* record({ portal: id, thread: input.thread, at, kind: 'opened', participant: invocation.participant.id, carrier: null })

          return { ...stored, status: 'open' as const }
        }).pipe(Effect.withSpan('portal open'))

      const close = (input: { readonly id: string; readonly confirm: true }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const portal = yield* portalById(input.id, at)
          yield* requireRight(kernel, portal.thread, 'manage')
          // A closed portal keeps no tunnel: stop it before the idempotent early return.
          yield* tunnels.stop(portal.id)
          if (portal.closedAt !== null) return portal
          const closed = yield* store.close({ id: portal.id, at })
          if (closed === null) return yield* notFound(portal.id)
          yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'closed', participant: invocation.participant.id, carrier: null })
          // Every open channel ends now, and the gateway stops accepting this portal's cookies.
          yield* PubSub.publish(ended, portal.id)
          if (gateway !== undefined) yield* gateway.close(portal.id)

          return closed
        }).pipe(Effect.withSpan('portal close'))

      const extend = (input: { readonly portal: string; readonly ttlSeconds: number }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const portal = yield* portalById(input.portal, at)
          yield* requireRight(kernel, portal.thread, 'manage')
          if (portal.closedAt !== null)
            return yield* refused('closed', `the portal ${portal.id} is closed`, 'Open a new portal for that port; a closed portal cannot be reopened.')
          if (portal.expiresAt <= at)
            return yield* refused('expired', `the portal ${portal.id} expired`, 'Open a new portal for that port; an expired portal cannot be extended.')
          const expiresAt = Math.max(portal.expiresAt, at + input.ttlSeconds * 1_000)
          const extended = yield* store.extend({ id: portal.id, expiresAt, now: at })
          if (extended === null) return yield* notFound(portal.id)
          yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'extended', participant: invocation.participant.id, carrier: null })

          return extended
        }).pipe(Effect.withSpan('portal extend'))

      const list = (input: { readonly thread: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const held = yield* requireRight(kernel, input.thread, 'read')
          const at = yield* now
          const portals = yield* store.list({ thread: input.thread, now: at })

          const canManage = held.includes('manage')
          return portals.map(portal => listed(portal, canManage))
        }).pipe(Effect.withSpan('portal list'))

      const audit = (input: { readonly thread: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* requireRight(kernel, input.thread, 'manage')
          return yield* store.events({ thread: input.thread, limit: 1_000 })
        }).pipe(Effect.withSpan('portal audit'))

      /** Refuse a portal that is no longer open, recording the reason once: a carrier never reaches a dead port. */
      const ensureOpen = (portal: Portal, at: number, participant: string) =>
        Effect.gen(function* () {
          if (portal.closedAt !== null)
            return yield* refused('closed', `the portal ${portal.id} is closed`, 'Ask the thread manager to open a new portal for that port.')
          if (portal.expiresAt <= at) {
            yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'expired', participant, carrier: null })
            return yield* refused('expired', `the portal ${portal.id} expired`, 'Ask the thread manager to open a new portal for that port.')
          }
        })

      /**
       * The browser gateway and a published tunnel only run in the serving process: a short-lived command would hand out
       * a URL whose listener (or child process) dies with it. Refused with the paths that do work, not a dead link.
       */
      const requireServingProcess = (what: string, hint: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (!(yield* isLoaded(kernel, 'runtime.info'))) return
          const info = yield* kernel
            .invokeEncoded('runtime.info', {})
            .pipe(
              Effect.mapError(error =>
                refused(
                  'invalid',
                  `the runtime profile could not be read (${error._tag})`,
                  'Retry; if it keeps failing, restart `notre serve` so the runtime plugin answers `runtime.info`, because a link minted by a process that cannot read it would be dead.',
                ),
              ),
            )
          const profile = typeof info === 'object' && info !== null && 'profile' in info ? info.profile : undefined
          if (profile === 'server') return
          return yield* refused('invalid', `${what} only runs in \`notre serve\`, not in this command’s process`, hint)
        })

      const ticket = (input: { readonly id: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const at = yield* now
          if (gateway === undefined)
            return yield* refused(
              'invalid',
              'the browser gateway is disabled on this installation',
              'Open the portal over the relay instead: `notre portals link <id>` prints the link `notre portals attach` uses.',
            )
          yield* requireServingProcess(
            'the browser gateway',
            'Start `notre serve` and open the portal from the web UI or an agent there (`notre portals ticket <id> --remote` from the CLI), or serve it on a paired installation with `notre portals attach <link>`.',
          )
          const portal = yield* portalById(input.id, at)
          yield* requireRight(kernel, portal.thread, 'read')
          yield* ensureOpen(portal, at, invocation.participant.id)

          return { url: yield* gateway.ticketUrl({ portal: portal.id, participant: invocation.participant }) }
        }).pipe(Effect.withSpan('portal ticket'))

      /**
       * The link another installation attaches with. It carries the owner's `relays://…/<did>` peer URL, so the viewer
       * needs no team record to find it; `relay.status` answers it from config, without a live connection.
       */
      const link = (input: { readonly id: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* now
          const portal = yield* portalById(input.id, at)
          yield* requireRight(kernel, portal.thread, 'read')
          if (!(yield* isLoaded(kernel, relayStatus.id)))
            return yield* new PortalRefused({
              reason: 'invalid',
              message: 'another installation cannot reach this one: the relay plugin is not loaded',
              hint: 'Run `notre plugins enable relay` and set `relay.url`, then mint the link again. A browser viewer can use `notre portals ticket` instead.',
              needs: [relayNeed],
            })
          const status = yield* kernel
            .invokeEncoded(relayStatus.id, {})
            .pipe(
              Effect.mapError(error =>
                refused(
                  'invalid',
                  `the relay status could not be read (${error._tag})`,
                  'Retry; if it keeps failing, check that the relay plugin is healthy (`notre doctor`), then mint the link again.',
                ),
              ),
            )
          const peerUrl = typeof status === 'object' && status !== null && 'peerUrl' in status ? status.peerUrl : null
          if (typeof peerUrl !== 'string' || peerUrl.length === 0)
            return yield* new PortalRefused({
              reason: 'invalid',
              message: 'another installation cannot reach this one: relay.url is not set',
              hint: 'Set `relay.url` in the plugin config (`notre plugins configure relay`) and hold the connection with `notre serve`, then mint the link again.',
              needs: [relayNeed],
            })

          return {
            link: PortalLinks.format({
              portal: portal.id,
              peerUrl,
              // The direct reaches the installation listens on right now: the attach races them before the relay.
              reaches: typeof status === 'object' && status !== null && 'direct' in status && Array.isArray(status.direct) ? status.direct : [],
            }),
          }
        }).pipe(Effect.withSpan('portal link'))

      /** The portal's current route, or a refusal when the portal is gone. */
      const routeOf = (id: string, at: number) =>
        Effect.gen(function* () {
          const route = yield* store.route({ id, now: at })
          if (route === null) return yield* notFound(id)

          return route
        })

      /**
       * Move an open portal to the port a restored service answers on. Only a receipt this installation's own scratch
       * restore wrote is trusted, and only for the epoch it was written under, so a stale source (or a retry of a move
       * that already cut over) never repoints a portal at a port nothing answers on.
       */
      const moveRoute = (input: { readonly id: string; readonly receipt: { readonly epoch: string; readonly port: number }; readonly confirm: true }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const portal = yield* portalById(input.id, at)
          yield* requireRight(kernel, portal.thread, 'manage')
          if (portal.closedAt !== null)
            return yield* refused('closed', `the portal ${portal.id} is closed`, 'Open a new portal for the restored service; a closed portal cannot be moved.')
          if (portal.expiresAt <= at)
            return yield* refused(
              'expired',
              `the portal ${portal.id} expired`,
              'Open a new portal for the restored service; an expired portal cannot be moved.',
            )
          if (!(yield* isLoaded(kernel, processesScratchList.id)))
            return yield* refused(
              'invalid',
              'no restore receipt can be checked: the processes plugin is not loaded',
              'Enable it with `notre plugins enable processes`, restore the service with `processes.scratchRestore`, then move the route with its receipt.',
            )
          const entries = yield* kernel
            .invoke(processesScratchList, {})
            .pipe(Effect.mapError(error => storeFailure(`the scratch receipts could not be read (${error._tag})`)))
          const ready = entries.some(
            entry => entry.restore !== null && entry.restore.epoch === input.receipt.epoch && entry.restore.port === input.receipt.port,
          )
          if (!ready)
            return yield* refused(
              'invalid',
              `nothing on this installation was restored under the epoch ${input.receipt.epoch} on port ${input.receipt.port}`,
              'Pass the receipt `processes.scratchRestore` answered, and restore again if that move was blocked: a route never moves to a port no restore proved.',
            )
          yield* probeListening(input.receipt.port)
          const moved = yield* store.moveRoute({ id: portal.id, epoch: input.receipt.epoch, port: input.receipt.port, since: at })
          if (moved === null)
            return yield* refused(
              'invalid',
              `the portal ${portal.id} moved while this call ran`,
              'Read the portal again (`notre portals list <thread>`) and move the route from the generation it shows.',
            )
          yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'moved', participant: invocation.participant.id, carrier: null })

          // The portal itself stays exactly as it was, gateway listener and browser sessions included: each request
          // resolves the route again, so a viewer that was already connected reaches the new service on its next one.
          return moved
        }).pipe(Effect.withSpan('portal route'))

      /** The one access check, as one explicit viewer: what every carrier, the gateway and the audit use. */
      const connectAs = (viewer: Participant, id: string, carrier?: PortalCarrier | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* now
          const portal = yield* portalById(id, at)
          const before = yield* CurrentInvocation
          yield* requireRight(kernel, portal.thread, 'read').pipe(Effect.provideService(CurrentInvocation, { ...before, participant: viewer }))
          yield* ensureOpen(portal, at, viewer.id)
          yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'connected', participant: viewer.id, carrier: carrier ?? null })
          const route = yield* routeOf(portal.id, at)

          return { port: route.port, epoch: route.epoch, generation: route.generation }
        }).pipe(Effect.withSpan('portal connect'))

      const connect = (input: { readonly id: string }) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          return yield* connectAs(invocation.participant, input.id)
        })

      /** The kernel a setup-forked fiber or a registered carrier serves with; `Kernel` itself arrives per call. */
      const kernelHandle = yield* KernelHandle
      const withKernel = <A, E>(effect: Effect.Effect<A, E, Kernel>): Effect.Effect<A, E | KernelNotReady> =>
        Effect.flatMap(kernelHandle.ready, kernel => effect.pipe(Effect.provideService(Kernel, kernel)))

      /** The kernel is not ready only while the first generation builds; a carrier reads it as a refusal, not a crash. */
      const kernelRefusal = (error: PortalsError | KernelNotReady): PortalChannelRefused => {
        if (error._tag === 'KernelNotReady')
          return new PortalChannelRefused({
            reason: error.message,
            hint: 'Retry in a moment: `notre portals attach` reconnects once the installation is up.',
          })
        const refusal = carrierRefusal(error)
        return new PortalChannelRefused({ reason: refusal.message, hint: refusal.hint })
      }

      /** A carrier sees the portal family's own refusals: a missing row is a closed portal, not a storage answer. */
      const carrierRefusal = (error: PortalsError): PortalRefused =>
        error._tag === 'PortalRefused'
          ? error
          : error._tag === 'PortalNotFound'
            ? refused('closed', `no portal ${error.id} on this installation`, error.hint)
            : refused('invalid', error.message, error.hint)

      const gatewayOptions = options.gateway
      const gateway: PortalGatewayShape | undefined =
        gatewayOptions === undefined || gatewayOptions === false
          ? undefined
          : yield* makePortalGateway({
              bindHost: gatewayOptions.bindHost ?? '127.0.0.1',
              urlHost: gatewayOptions.urlHost ?? '127.0.0.1',
              client: http,
              socket: appSocket,
              connect: (viewer, portal) =>
                withKernel(connectAs(viewer, portal)).pipe(
                  Effect.map(each => ({ port: each.port, epoch: each.epoch })),
                  Effect.mapError(error => (error._tag === 'KernelNotReady' ? refused('invalid', error.message, error.hint) : carrierRefusal(error))),
                ),
              now,
            })

      /**
       * A portal's open channels end when it closes or its expiry passes, and the reason is what the viewer reads; the
       * check re-reads, so `extend` counts.
       */
      const watchEnd = (id: string) =>
        Effect.gen(function* () {
          const closed = Stream.fromPubSub(ended).pipe(
            Stream.filter(endedPortal => endedPortal === id),
            Stream.take(1),
            Stream.runDrain,
            Effect.as('the portal closed'),
          )
          const expiring = Effect.gen(function* () {
            for (;;) {
              const at = yield* now
              // An unreadable row is not an end: the next check asks again, and a close publishes on `ended` above.
              const current = yield* store.byId({ id, now: at }).pipe(Effect.option)
              if (Option.isSome(current)) {
                if (current.value === null || current.value.closedAt !== null) return 'the portal closed'
                if (current.value.expiresAt <= at) return 'the portal expired'
              }
              yield* Effect.sleep('5 seconds')
            }
          })
          return yield* Effect.raceFirst(closed, expiring)
        })

      /**
       * Expose an open portal through `portals.publish.command`: the tunnel's own URL is recorded on the row and audited,
       * and the tunnel is watched, so closing, expiring or unpublishing it stops the child. Publishing twice is a no-op.
       */
      const publishPortal = (input: { readonly id: string; readonly confirm: true }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const command = settings.publishCommand
          if (command === undefined)
            return yield* refused(
              'invalid',
              'public links are off: portals.publish.command is not set',
              'Set `portals.publish.command` in the portals plugin config, for example `cloudflared tunnel --url {url}`, then publish again. A tunnel command exposes the portal beyond this machine.',
            )
          const portal = yield* portalById(input.id, at)
          yield* requireRight(kernel, portal.thread, 'manage')
          yield* ensureOpen(portal, at, invocation.participant.id)
          if (portal.publicUrl !== undefined && portal.publicUrl !== null) return portal
          yield* requireServingProcess(
            'a public link',
            'Start `notre serve` and publish from there, or from an agent in that server: a tunnel started by a one-shot command stops when the command exits.',
          )
          const tunnel = yield* tunnels.start({
            portal: portal.id,
            command,
            target: `http://127.0.0.1:${portal.port}`,
            end: watchEnd(portal.id),
          })
          // A row that cannot take the URL must not leave a live tunnel behind that nothing can find again.
          const published = yield* store.publish({ id: portal.id, publicUrl: tunnel.publicUrl, now: at }).pipe(Effect.onError(() => tunnels.stop(portal.id)))
          if (published === null) {
            yield* tunnels.stop(portal.id)
            return yield* notFound(portal.id)
          }
          yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'published', participant: invocation.participant.id, carrier: null })

          return published
        }).pipe(Effect.withSpan('portal publish'))

      /** Stop a portal's tunnel and forget its public URL; the portal itself stays open for its thread readers. */
      const unpublishPortal = (input: { readonly id: string; readonly confirm: true }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const at = yield* now
          const portal = yield* portalById(input.id, at)
          yield* requireRight(kernel, portal.thread, 'manage')
          yield* tunnels.stop(portal.id)
          if (portal.publicUrl === undefined || portal.publicUrl === null) return portal
          const cleared = yield* store.publish({ id: portal.id, publicUrl: null, now: at })
          if (cleared === null) return yield* notFound(portal.id)
          yield* record({ portal: portal.id, thread: portal.thread, at, kind: 'unpublished', participant: invocation.participant.id, carrier: null })

          return cleared
        }).pipe(Effect.withSpan('portal unpublish'))

      const forwardRefusal = (error: PortalForwardRefused) => refused(error.reason === 'unreachable' ? 'not-listening' : 'invalid', error.message, error.hint)

      /** The local app's refusal, in the portal family's words: what the mux turns into a stream `Reset`. */
      const relayedAnswer = (answer: PortalAnswer<PortalForwardRefused>): PortalAnswer<PortalRefused> => {
        if (answer._tag === 'Http')
          return { _tag: 'Http', status: answer.status, headers: answer.headers, body: answer.body.pipe(Stream.mapError(forwardRefusal)) }
        return {
          _tag: 'Ws',
          headers: answer.headers,
          send: frame => answer.send(frame).pipe(Effect.mapError(forwardRefusal)),
          receive: answer.receive.pipe(Effect.mapError(forwardRefusal)),
        }
      }

      // The relay carries each viewer's raw portal records; one server registered in this setup serves them all. The one
      // access check runs per channel as the paired device, so a closed portal, an expired one or a revoked device stops
      // before the first record, and a channel already open ends when the portal closes.
      const registry = Option.getOrUndefined(yield* Effect.serviceOption(RelayPortals))
      if (registry !== undefined)
        yield* registry.register({
          admit: ({ portal, participant, path }) =>
            withKernel(connectAs({ id: participant, kind: 'human' }, portal, path?.kind)).pipe(Effect.asVoid, Effect.mapError(kernelRefusal)),
          serve: channel =>
            withKernel(
              Effect.scoped(
                Effect.gen(function* () {
                  const at = yield* now
                  const portal = yield* store.byId({ id: channel.portal, now: at })
                  if (portal === null || portal.closedAt !== null || portal.expiresAt <= at) return
                  // The relay's record types are its own; the mux only needs one error to report a reason.
                  const carrier = (error: unknown) => refused('closed', describeError(error), ATTACH_HINT)
                  const duplex = {
                    send: (record: Uint8Array) => channel.send(record).pipe(Effect.mapError(carrier)),
                    receive: channel.receive.pipe(Effect.mapError(carrier)),
                  }
                  yield* serveMux({
                    duplex,
                    open: request =>
                      forwardPortal({ client: http, port: portal.port, origin: `http://${channel.portal}.portal.localhost`, viewer: 'human' })(request).pipe(
                        Effect.map(relayedAnswer),
                        Effect.mapError(forwardRefusal),
                        Effect.provideService(Socket.WebSocketConstructor, appSocket),
                      ),
                    end: watchEnd(channel.portal),
                  })
                }),
              ),
            ).pipe(
              // A device's channel ending is how a portal session ends, not a failure of this installation.
              Effect.catch(error => Effect.logDebug('portal channel ended', describeError(error))),
              Effect.withSpan('portal channel serve'),
            ),
        })

      // The status bar's count of this thread's open portals (`statusbar.items`): off with `plugins.builtin.portals.config.panel`.
      const ui = settings.panel ? [contributeUi({ plugin: 'portals', entries: [portalsStatusItem] })] : []

      return [
        contribute(portalsOpen).impl({ name: 'sqlite-listen', strength: 'default', run: open }),
        contribute(portalsClose).impl({ name: 'sqlite-listen', strength: 'default', run: close }),
        contribute(portalsExtend).impl({ name: 'sqlite-listen', strength: 'default', run: extend }),
        contribute(portalsList).impl({ name: 'sqlite-listen', strength: 'default', run: list }),
        contribute(portalsAudit).impl({ name: 'sqlite-listen', strength: 'default', run: audit }),
        contribute(portalsTicket).impl({ name: 'gateway', strength: 'default', run: ticket }),
        contribute(portalsLink).impl({ name: 'installation', strength: 'default', run: link }),
        contribute(portalsPublish).impl({ name: 'tunnel', strength: 'default', run: publishPortal }),
        contribute(portalsUnpublish).impl({ name: 'tunnel', strength: 'default', run: unpublishPortal }),
        contribute(portalsConnect).impl({ name: 'sqlite-listen', strength: 'default', run: connect }),
        contribute(portalsRoute).impl({ name: 'sqlite-listen', strength: 'default', run: moveRoute }),
        contribute(portalsAttach).impl({
          name: 'relay',
          strength: 'default',
          run: input =>
            attachIdentity === undefined
              ? Stream.fail(
                  refused(
                    'invalid',
                    'this installation has no key yet, so it cannot attach as a paired installation',
                    'Run any notrecode command once so the installation key is created, then retry `notre portals attach`.',
                  ),
                )
              : attachPortal({ socket: webSocket, identity: attachIdentity, carriers: attachCarriers })(input).pipe(
                  Stream.mapError(error => (error._tag === 'PortalRefused' ? error : refused('invalid', describeError(error), ATTACH_HINT))),
                ),
        }),
        // Extending past the configured maximum is the one TTL that needs a person: a longer portal is a longer
        // exposure of this machine's dev server, and the approval keeps that decision with its owner.
        contribute(portalsExtend).admit({
          name: 'ttl-approval',
          guard: input =>
            input.ttlSeconds > settings.maxTtlSeconds
              ? Effect.succeed(
                  Verdict.ask(`extending a portal to ${input.ttlSeconds} s is past portals.maxTtlSeconds (${settings.maxTtlSeconds} s); a person must approve`),
                )
              : Effect.succeed(Verdict.allow),
        }),
        // A public link is the one operation that leaves this machine: the tunnel command is a person's decision, so a
        // configured publish asks before it starts. With no command set the call refuses anyway, so no approval is wasted.
        contribute(portalsPublish).admit({
          name: 'publish-approval',
          guard: () =>
            settings.publishCommand === undefined
              ? Effect.succeed(Verdict.allow)
              : Effect.succeed(Verdict.ask('publishing a portal runs the tunnel command and exposes it at a public URL; a person must approve')),
        }),
        whenLoaded(exposures),
        ...ui,
        // The thread's Portals panel, whatever the status bar shows.
        contributeUi({ plugin: 'portals', entries: [portalsPanel] }),
      ]
    }),
  })
