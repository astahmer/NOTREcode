import { pageCode } from '@notrecode/web-plugin/page-part'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Clock, Effect, Option, Schedule, Schema, Stream } from 'effect'
import { ServerThreadIds } from '../server-thread-ids.ts'
import type { FleetCatalog } from './fleet-catalog.ts'

/**
 * How the link to the machine an open fleet thread (`server:<name>/<id>`) lives on stands, from `web.servers`: read
 * while such a thread is open, so the composer's place can say the machine is off instead of a send that fails.
 * `readAt`: when the page read it, so the age it draws moves on with each read.
 */
const FleetLink = Schema.Struct({ host: Schema.String, status: Schema.String, lastSeenAt: Schema.NullOr(Schema.Number), readAt: Schema.Number })
type FleetLink = typeof FleetLink.Type

const Servers = Schema.Struct({
  servers: Schema.Array(
    Schema.Struct({ name: Schema.String, status: Schema.optionalKey(Schema.String), lastSeenAt: Schema.optionalKey(Schema.NullOr(Schema.Number)) }),
  ),
})
const decodeServers = Schema.decodeUnknownEffect(Servers)

/** Re-read while the thread is open: a link drops and comes back on its own, and nothing pushes its status. */
const every = Schedule.spaced('5 seconds')

/** The link of `threadId`'s machine, then every change; nothing for a thread of this server or a server without web-app. */
const watch = (threadId: string): Stream.Stream<FleetLink | null, never, KernelClient> => {
  const host = ServerThreadIds.parse(threadId)?.server
  if (host === undefined) return Stream.empty
  const read = KernelClient.use(client => client.invokeById('web.servers', {}, { readOnly: true })).pipe(
    Effect.flatMap(decodeServers),
    Effect.flatMap(answer =>
      Effect.map(Clock.currentTimeMillis, readAt =>
        Option.getOrNull(
          Option.map(Option.fromNullishOr(answer.servers.find(server => server.name === host)), server => ({
            host,
            status: server.status ?? 'unknown',
            lastSeenAt: server.lastSeenAt ?? null,
            readAt,
          })),
        ),
      ),
    ),
    Effect.orElseSucceed(() => null),
  )
  return Stream.fromEffectSchedule(read, every)
}

/** The machine stopped answering: its last dial failed, or its link dropped and is redialing. */
const down = (link: FleetLink | null): link is FleetLink => link !== null && (link.status === 'offline' || link.status === 'connecting')

/** "build-box is offline · last answered 3m ago": never "just now", which an offline machine is not. */
const sentence = (link: FleetLink) => {
  if (link.lastSeenAt === null) return `${link.host} is offline`
  const age = TextKit.age({ now: link.readAt, at: link.lastSeenAt, style: 'row' })
  return `${link.host} is offline · last answered ${age === 'now' ? '<1m' : age} ago`
}

/** The paired server's catalog decodes with the agent, model and account contracts: they load with its first read. */
const loadedCatalog = pageCode(() => import('./fleet-catalog.ts')).pipe(Effect.map(module => module.FleetCatalog))

const catalog = {
  agents: (host: string, input: Parameters<typeof FleetCatalog.agents>[1]) => Effect.flatMap(loadedCatalog, loaded => loaded.agents(host, input)),
  models: (host: string) => Effect.flatMap(loadedCatalog, loaded => loaded.models(host)),
  accounts: (host: string) => Effect.flatMap(loadedCatalog, loaded => loaded.accounts(host)),
}

export class FleetLinks {
  static readonly watch = watch
  static readonly down = down
  static readonly sentence = sentence
  static readonly catalog = catalog
}
