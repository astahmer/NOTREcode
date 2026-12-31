import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { Effect, Option, Stream } from 'effect'
import { Command, Flag } from 'effect/cli'
import { Socket } from 'effect/socket'

/** `unix:/path` or `tcp:host:port`. */
type Address = { readonly _tag: 'unix'; readonly path: string } | { readonly _tag: 'tcp'; readonly host: string; readonly port: number }

const parseAddress = (value: string): Option.Option<Address> => {
  if (value.startsWith('unix:') && value.length > 5) return Option.some({ _tag: 'unix', path: value.slice(5) })
  const tcp = /^tcp:(.+):(\d{1,5})$/u.exec(value)
  return tcp === null ? Option.none() : Option.some({ _tag: 'tcp', host: tcp[1] ?? '', port: Number(tcp[2]) })
}

const options = (address: Address) => (address._tag === 'unix' ? { path: address.path } : { host: address.host, port: address.port })

/** Copies one direction until it ends. */
const pump = (from: Socket.Socket, to: Socket.Socket) =>
  Effect.scoped(Effect.flatMap(to.writer, writer => Stream.runForEach(Socket.toStream(from), chunk => writer.write(chunk))))

/**
 * Relays every connection accepted on `listen` to a fresh connection to `connect`, both ways; when one side ends both
 * are closed. The `microvm` provider's rootless Firecracker mode runs two of these on the host: one inside the VM's
 * private network namespace (TCP on the tap address → a unix socket), one outside (that unix socket → the
 * coordinator), so the guest reaches the coordinator and nothing else.
 */
const relay = (input: { readonly listen: Address; readonly connect: Address }) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.make(options(input.listen))
    yield* Effect.logInfo(`relay ${input.listen._tag} → ${input.connect._tag} listening`)
    return yield* server.run(incoming =>
      Effect.scoped(
        Effect.flatMap(NodeSocket.makeNet(options(input.connect)), outgoing => Effect.raceFirst(pump(incoming, outgoing), pump(outgoing, incoming))),
      ).pipe(Effect.catchCause(cause => Effect.logWarning('relay connection ended with an error', cause))),
    )
  }).pipe(Effect.scoped, Effect.withSpan('microvm relay', { attributes: { listen: input.listen._tag, connect: input.connect._tag } }))

const addressFlag = (name: string, description: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(description),
    Flag.mapTryCatch(
      value => Option.getOrThrow(parseAddress(value)),
      () => `--${name} takes unix:/path or tcp:machine:port`,
    ),
  )

const command = Command.make(
  'microvm-relay',
  {
    listen: addressFlag('listen', 'Where to accept connections: unix:/path or tcp:machine:port.'),
    connect: addressFlag('connect', 'Where each accepted connection is relayed: unix:/path or tcp:machine:port.'),
  },
  config => relay({ listen: config.listen, connect: config.connect }),
)

if (import.meta.main) Command.run(command, { version: '0.0.0' }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
