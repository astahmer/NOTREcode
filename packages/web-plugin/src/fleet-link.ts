import { Effect, Schema, Stream } from 'effect'
import type { AccountRow, AgentRow } from './agent-reads.ts'
import type { KernelClient } from './client.ts'

/**
 * How the link to the machine an open fleet thread (`server:<name>/<id>`) lives on stands. A panel draws "build-box is
 * offline" from it instead of a send that fails, and reads a paired server's catalog through the same link. The page owns
 * the web-app plugin that answers it (`apps/web/src/web/shell/fleet-link.ts` names this view at boot), so the panel moves
 * into `plugins/threads` without depending on a plugin that depends on it (`web-app → threads`).
 */
export const FleetLink = Schema.Struct({ host: Schema.String, status: Schema.String, lastSeenAt: Schema.NullOr(Schema.Number), readAt: Schema.Number })
export type FleetLink = typeof FleetLink.Type

/** The paired machine an open fleet thread (`server:<name>/<id>`) lives on; `''` for a thread of this server. */
export const fleetHostOf = (threadId: string): string => {
  if (!threadId.startsWith('server:')) return ''
  const slash = threadId.indexOf('/')
  return slash === -1 ? '' : threadId.slice('server:'.length, slash)
}

/** One of a machine's models, as a picker names it. */
interface FleetModel {
  readonly id: string
}

/**
 * The link of an open fleet thread, read through that machine's server link while the thread is open: a link drops and
 * comes back on its own, so `watch` re-reads it (the web-app plugin's own module, `@notrecode/paired-servers/fleet-link`).
 */
interface FleetLinksView {
  watch(threadId: string): Stream.Stream<FleetLink | null, never, KernelClient>
  /** The machine stopped answering: its last dial failed, or its link dropped and is redialing. */
  down(link: FleetLink | null): link is FleetLink
  /** "build-box is offline · last answered 3m ago": never "just now", which an offline machine is not. */
  sentence(link: FleetLink): string
}

/**
 * What a paired server's thread can run on: that machine's agents, models and accounts, never this one's (`web.serverInvoke`,
 * decoded with the local contract). An open fleet thread's model picker and its header's route label read them here.
 */
interface FleetCatalogView {
  agents(host: string, input: { readonly model?: string }): Effect.Effect<ReadonlyArray<AgentRow>, unknown, KernelClient>
  models(host: string): Effect.Effect<ReadonlyArray<FleetModel>, unknown, KernelClient>
  accounts(host: string): Effect.Effect<ReadonlyArray<AccountRow>, unknown, KernelClient>
}

/** The page's fleet link as a panel reads it. */
export interface FleetLinkView {
  readonly links: FleetLinksView
  readonly catalog: FleetCatalogView
}

const empty: FleetLinkView = {
  links: { watch: () => Stream.empty, down: (link): link is FleetLink => link !== null, sentence: link => `${link.host} is offline` },
  catalog: {
    agents: () => Effect.succeed([]),
    models: () => Effect.succeed([]),
    accounts: () => Effect.succeed([]),
  },
}

let view: FleetLinkView = empty

/** The page's fleet link and its catalog read, named by the shell at boot (`apps/web/src/web/shell/fleet-link.ts`). */
export const fleetLink = {
  of: (): FleetLinkView => view,
  provide: (next: FleetLinkView): void => {
    view = next
  },
}
