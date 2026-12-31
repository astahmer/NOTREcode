import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { readSettings } from '@notrecode/web-plugin/setting-reads'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Duration, Effect, Schema, Scope, Stream } from 'effect'
import { type HostStatusReading, hostStatus } from '../contracts.ts'
import { HostFormat } from './format.ts'

/**
 * This machine in the status bar (owner round 35, r35-img7), as Stats and iStat Menus put it in the macOS menu bar: one
 * item per reading — CPU %, memory used and free disk — each a short label and the value, the account chips' 20 px line.
 * The thin meter beside the value is opt-in (`host-monitor.statusMeters`, owner 2026-12-07): the words carry the reading. A press opens the Host panel. Each item is offered hidden (`hiddenByDefault`): while
 * its page is shown it follows `machine.status`, which samples the machine every few seconds on the server (its CPU
 * counters, `vm_stat`, `df` once a minute) and pushes a reading only when the words it shows change; a hidden tab follows nothing. A person adds it
 * from the status bar's items popover.
 */

const Metric = Schema.Literals(['cpu', 'memory', 'disk'])
type Metric = typeof Metric.Type

const Reading = Schema.Struct({
  /** What the label says first: `CPU`, `RAM`, `Disk`. */
  label: Schema.String,
  value: Schema.String,
  /** The meter's fill, 0–100: the share in use (the disk's: the share used, its value the free space). */
  fill: Schema.Number,
  /** The tooltip: the reading in full. */
  detail: Schema.String,
})
type Reading = typeof Reading.Type

const Message = UiSchema.TaggedEnum({
  /** `meters`: the `host-monitor.statusMeters` setting, read once each time the item starts following. */
  Seen: { reading: Schema.NullOr(Reading), meters: Schema.Boolean },
  Failed: {},
  Retried: {},
  Pressed: {},
})

/** A feed that failed (a server without host-monitor, a dropped connection) is followed again after this wait. */
const retryAfter = Duration.seconds(30)

/** The reading one metric shows, or null when its probe did not answer (the item then draws nothing). */
const readingOf = (metric: Metric, metrics: HostStatusReading): Reading | null => {
  if (metric === 'cpu')
    return metrics.cpuPercent === null
      ? null
      : {
          label: 'CPU',
          value: HostFormat.percent(metrics.cpuPercent),
          fill: metrics.cpuPercent,
          detail: `CPU ${HostFormat.percent(metrics.cpuPercent)} of ${metrics.host.cores} cores${metrics.load === null ? '' : ` · load ${metrics.load.one.toFixed(2)}`}`,
        }
  if (metric === 'memory')
    return metrics.memory === null
      ? null
      : {
          label: 'RAM',
          value: HostFormat.bytes(metrics.memory.usedBytes),
          fill: metrics.memory.totalBytes === 0 ? 0 : (metrics.memory.usedBytes / metrics.memory.totalBytes) * 100,
          detail: `Memory ${HostFormat.bytes(metrics.memory.usedBytes)} used of ${HostFormat.bytes(metrics.memory.totalBytes)}`,
        }
  return metrics.disk === null
    ? null
    : {
        label: 'Disk',
        value: `${HostFormat.bytes(metrics.disk.availableBytes)} free`,
        fill: metrics.disk.totalBytes === 0 ? 0 : 100 - (metrics.disk.availableBytes / metrics.disk.totalBytes) * 100,
        detail: `Disk ${HostFormat.bytes(metrics.disk.availableBytes)} free of ${HostFormat.bytes(metrics.disk.totalBytes)} · ${metrics.disk.path}`,
      }
}

const metersKey = 'host-monitor.statusMeters'
/** Whether the meters draw, declared as this module loads: the page reads it with every other view's keys. */
const metersSetting = readSettings([metersKey])
const metersByDefault = false

/**
 * The meters setting once, then each reading the server pushes: one feed per page that every item shares, opened with
 * the first item and closed after the last (each item opening its own was 3 streams and 3 setting reads per page).
 */
const feeds = new WeakMap<KernelClient['Service'], Stream.Stream<{ readonly status: HostStatusReading; readonly meters: boolean }, unknown>>()
const feedScope = Scope.makeUnsafe()
const feedOf = Effect.fn(function* (client: KernelClient['Service']) {
  const known = feeds.get(Connection.of(client))
  if (known !== undefined) return known
  const source = Stream.unwrap(
    // Read by id, so the item needs no dependency on the config plugin; a server without it keeps the default.
    metersSetting.pipe(
      Effect.provideService(KernelClient, client),
      Effect.map(([on]) => on === true),
      Effect.orElseSucceed(() => metersByDefault),
      Effect.map(meters => client.stream(hostStatus, {}).pipe(Stream.map(status => ({ status, meters })))),
    ),
  )
  const shared = yield* Stream.share(source, { capacity: 1, strategy: 'sliding', replay: 1 }).pipe(Scope.provide(feedScope))
  feeds.set(Connection.of(client), shared)

  return shared
})

/** The item's feed, only while the page is shown. */
const follow = (metric: Metric) =>
  PageVisibility.follow(
    Stream.unwrap(
      KernelClient.use(client =>
        Effect.map(feedOf(client), shared => shared.pipe(Stream.map(feed => Message.Seen({ reading: readingOf(metric, feed.status), meters: feed.meters })))),
      ),
    ),
  ).pipe(
    // A status bar reports no errors: a machine this page cannot read is an item that is not there.
    Stream.catch(() => Stream.make(Message.Failed())),
  )

class RetryLater extends Command.Service<RetryLater>()('host-monitor-status/RetryLater', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sleep(retryAfter).pipe(Effect.as(Message.Retried()))))
}

const styles = {
  // The account chips' segment: 20 px, a hover fill only, no box at rest.
  item: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '20px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    lineHeight: 'none',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { height: 'auto', minHeight: 'tap' },
    touch: { height: 'auto', minHeight: 'tap' },
  }),
  label: css.class({ color: 'fg-subtle', fontWeight: 'medium' }),
  meter: css.class({
    position: 'relative',
    flex: 'none',
    width: '24px',
    height: '3px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    overflow: 'hidden',
  }),
  fill: css.class({
    position: 'absolute',
    insetBlock: 0,
    left: 0,
    borderRadius: 'full',
    backgroundColor: 'fg-muted',
    '&[data-tone="high"]': { backgroundColor: 'warning-ink' },
    '&[data-tone="full"]': { backgroundColor: 'danger-ink' },
  }),
}

/** Amber past 80% in use, red past 95%: what Stats colours a busy reading. */
const toneOf = (fill: number) => (fill >= 95 ? 'full' : fill >= 80 ? 'high' : 'ok')

const HostStatusDef = Html.component({
  name: 'HostStatus',
  /** `following`: false between a failed feed and its retry. */
  model: Schema.Struct({ metric: Metric, reading: Schema.NullOr(Reading), meters: Schema.Boolean, following: Schema.Boolean }),
  message: Message,
  events: IslandEvents,
})

const make = (metric: Metric) =>
  HostStatusDef.make({
    init: $ => $.set({ metric, reading: null, meters: metersByDefault, following: true }),
    update: {
      Seen: ($, { reading, meters }) => $.evolve({ reading, meters }),
      Failed: $ => $.evolve({ reading: null, following: false }).run(RetryLater.make()),
      Retried: $ => $.evolve({ following: true }),
      Pressed: $ => $.emit(IslandEvents.OpenPanel({ kind: 'host', params: {} })),
    },
    subscriptions: ({ model }) => [model.following && Subscription.make('status', follow(model.metric))],
    view: (h, model) => {
      const reading = model.reading
      if (reading === null) return h.span([])
      return h.button
        .attr('type', 'button')
        .attr('data-host-status', model.metric)
        .attr('aria-label', reading.detail)
        .attr('data-tip', reading.detail)
        .attr('data-tip-side', 'top')
        .class(styles.item)
        .on('click', Message.Pressed())
        .children(
          h.span.class(styles.label).children(reading.label),
          ...(model.meters
            ? [
                h.span
                  .class(styles.meter)
                  .attr('data-part', 'host-status-meter')
                  .attr('aria-hidden', 'true')
                  .children(
                    h.span
                      .class(styles.fill)
                      .attr('data-tone', toneOf(reading.fill))
                      .style({ width: `${Math.max(0, Math.min(100, reading.fill))}%` }),
                  ),
              ]
            : []),
          h.span.attr('data-part', 'host-status-value').children(reading.value),
        )
    },
  })

/** One status item per reading; each module (`./ui/status-cpu`…) draws one of them. */
export class HostStatus {
  static readonly module = (metric: Metric) =>
    ({ component: make(metric).pipe(Component.provide([RetryLater.layer], { local: true })), events: IslandEvents }) satisfies IslandModule
  /** The item before its retry wait is provided: what a scene drives. */
  static readonly scene = make
  static readonly retry = RetryLater
  static readonly message = Message
  static readonly readingOf = readingOf
  static readonly metersKey = metersKey
  static readonly metersByDefault = metersByDefault
}
