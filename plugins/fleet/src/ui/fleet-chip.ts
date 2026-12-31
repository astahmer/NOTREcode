import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Duration, Effect, Predicate, Schema, Stream } from 'effect'
import { fleetWatch, WatchedHost } from '../contracts.ts'
import { fleetHostsPanel } from '../ui-metadata.ts'
import { statusChip } from '@notrecode/web-plugin/status-chip'

/**
 * `2/3 machines · 1 paused` in the status bar: how much of the fleet is connected and whether a person paused any of it,
 * the way Tailscale's menu bar counts machines. A press opens the Fleet panel. A home with no host yet draws nothing; a
 * caller the read is refused to, or a server that hosts no coordinator, draws nothing and stops asking. It draws what
 * `fleet.watch` pushes and reads nothing itself, and follows it only while the page is shown.
 */

/** A feed that failed is followed again after this wait. */
const retryAfter = Duration.seconds(30)

export const FleetChipMessage = UiSchema.TaggedEnum({
  Seen: { hosts: Schema.Array(WatchedHost) },
  Failed: { blocked: Schema.Boolean },
  Retried: {},
  Opened: {},
})

/** Denied or not served: this page will never read the fleet, so the chip stays away instead of retrying. */
const blockedBy = (error: unknown) => isNotExposed(error) || Predicate.isTagged(error, 'UnknownOperation')

export class RetryLater extends Command.Service<RetryLater>()('fleet-chip/RetryLater', { args: {}, success: FleetChipMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sleep(retryAfter).pipe(Effect.as(FleetChipMessage.Retried()))))
}

const pushed = PageVisibility.follow(Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(fleetWatch, {}))))).pipe(
  Stream.map(({ hosts }) => FleetChipMessage.Seen({ hosts })),
  Stream.catch(error => Stream.make(FleetChipMessage.Failed({ blocked: blockedBy(error) }))),
)

const summaryOf = (hosts: ReadonlyArray<WatchedHost>) => {
  const connected = hosts.filter(host => host.connected).length
  const paused = hosts.filter(host => host.paused).length
  return [`${connected}/${hosts.length} machine${hosts.length === 1 ? '' : 's'}`, ...(paused === 0 ? [] : [`${paused} paused`])].join(' · ')
}

/** A host outside its allowed hours is away on purpose, so it says when it works, as its row in the panel does. */
const wordOf = (host: WatchedHost) => (host.status === 'offline' && host.hours?.open === false ? host.hours.words.toLowerCase() : host.status)

/** `following`: false between a failed feed and its retry, and for good once the feed is refused. */
const FleetChipModel = Schema.Struct({ hosts: Schema.NullOr(Schema.Array(WatchedHost)), following: Schema.Boolean })
type FleetChipModel = typeof FleetChipModel.Type

const FleetChipDef = Html.component({ name: 'FleetChip', model: FleetChipModel, message: FleetChipMessage, events: IslandEvents })

export const FleetChipNoDeps = FleetChipDef.make({
  init: $ => $.set({ hosts: null, following: true }),
  subscriptions: $ => [$.model.following && Subscription.make('hosts', pushed)],
  update: {
    Seen: ($, seen) => $.evolve({ hosts: seen.hosts }),
    Failed: ($, failed) => {
      const stopped = $.set({ hosts: null, following: false })
      return failed.blocked ? stopped : stopped.run(RetryLater.make())
    },
    Retried: $ => $.evolve({ following: true }),
    Opened: $ => $.emit(IslandEvents.OpenPanel({ kind: fleetHostsPanel.id, params: {} })),
  },
  view: (h, model: FleetChipModel) => {
    if (model.hosts === null || model.hosts.length === 0) return h.span.attr('data-fleet-chip', 'hidden')
    const summary = summaryOf(model.hosts)
    return h.button
      .attr('type', 'button')
      .attr('data-fleet-chip', 'shown')
      .attr('aria-label', `Fleet: ${summary}. Open the Fleet panel`)
      .attr('data-tip', model.hosts.map(host => `${host.id} · ${wordOf(host)}`).join('\n'))
      .attr('data-tip-side', 'top')
      .class(statusChip.chip)
      .on('click', FleetChipMessage.Opened())
      .children(summary)
  },
})

export const FleetChip = FleetChipNoDeps.pipe(Component.provide([RetryLater.layer]))

export default { component: FleetChip, events: IslandEvents } satisfies IslandModule
