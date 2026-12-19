import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Predicate, Schema, Stream } from 'effect'
import { FleetHost, fleetHosts, fleetWatch } from '../contracts.ts'
import { fleetHostsPanel } from '../ui-metadata.ts'

/**
 * `2/3 hosts · 1 paused` in the status bar: how much of the fleet is connected and whether a person paused any of it,
 * the way Tailscale's menu bar counts machines. A press opens the Fleet panel. A home with no host yet draws nothing; a
 * caller the read is refused to, or a server that hosts no coordinator, draws nothing and stops asking. It reads the
 * fleet again only when `fleet.watch` says a host moved; a server without that stream gets the old 10 s poll.
 */

const pollMillis = 10_000
const retryMillis = 30_000

export const FleetChipMessage = UiSchema.TaggedEnum({
  Seen: { hosts: Schema.Array(FleetHost) },
  Failed: { blocked: Schema.Boolean },
  Changed: {},
  Opened: {},
})

/** Denied or not served: this page will never read the fleet, so the chip stays away instead of retrying. */
const blockedBy = (error: unknown) => isNotExposed(error) || Predicate.isTagged(error, 'UnknownOperation')

export class PollHosts extends Command.Service<PollHosts>()('fleet-chip/Poll', {
  args: { delayMillis: Schema.Number },
  success: FleetChipMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ delayMillis }) =>
        Effect.sleep(Duration.millis(delayMillis)).pipe(
          Effect.andThen(client.invoke(fleetHosts, {})),
          Effect.match({
            onSuccess: output => FleetChipMessage.Seen({ hosts: output.hosts }),
            onFailure: error => FleetChipMessage.Failed({ blocked: blockedBy(error) }),
          }),
        )
    }),
  )
}

const changes = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(fleetWatch, {})))).pipe(
  Stream.catch(() => Stream.tick(Duration.millis(pollMillis))),
  Stream.map(() => FleetChipMessage.Changed()),
)

const summaryOf = (hosts: ReadonlyArray<FleetHost>) => {
  const connected = hosts.filter(host => host.connected).length
  const paused = hosts.filter(host => host.paused).length
  return [`${connected}/${hosts.length} host${hosts.length === 1 ? '' : 's'}`, ...(paused === 0 ? [] : [`${paused} paused`])].join(' · ')
}

const styles = {
  // The update chip's quiet status segment: 20 px, a hover fill only; the status row gives a finger its 44 px target.
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    boxSizing: 'border-box',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
  }),
}

const FleetChipModel = Schema.Struct({ hosts: Schema.NullOr(Schema.Array(FleetHost)), blocked: Schema.Boolean })
type FleetChipModel = typeof FleetChipModel.Type

const FleetChipDef = Html.component({ name: 'FleetChip', model: FleetChipModel, message: FleetChipMessage, events: IslandEvents })

export const FleetChipNoDeps = FleetChipDef.make({
  init: $ => $.set({ hosts: null, blocked: false }).run(PollHosts.make({ delayMillis: 0 })),
  subscriptions: $ => [$.model.blocked ? false : Subscription.make('changes', changes)],
  update: {
    Seen: ($, seen) => $.set({ hosts: seen.hosts, blocked: false }),
    Failed: ($, failed) =>
      failed.blocked ? $.set({ hosts: null, blocked: true }) : $.set({ hosts: null, blocked: false }).run(PollHosts.make({ delayMillis: retryMillis })),
    Changed: $ => $.run(PollHosts.make({ delayMillis: 0 })),
    Opened: $ => $.emit(IslandEvents.OpenPanel({ kind: fleetHostsPanel.id, params: {} })),
  },
  view: (h, model: FleetChipModel) => {
    if (model.hosts === null || model.hosts.length === 0) return h.span.attr('data-fleet-chip', 'hidden')
    const summary = summaryOf(model.hosts)
    return h.button
      .attr('type', 'button')
      .attr('data-fleet-chip', 'shown')
      .attr('aria-label', `Fleet: ${summary}. Open the Fleet panel`)
      .attr('data-tip', model.hosts.map(host => `${host.id} · ${host.status}`).join('\n'))
      .attr('data-tip-side', 'top')
      .class(styles.chip)
      .on('click', FleetChipMessage.Opened())
      .children(summary)
  },
})

export const FleetChip = FleetChipNoDeps.pipe(Component.provide([PollHosts.layer]))

export default { component: FleetChip, events: IslandEvents } satisfies IslandModule
