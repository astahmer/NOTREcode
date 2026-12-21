import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents } from '@notrecode/web-plugin'
import { SyncSnapshot } from '@notrecode/transport/sync-snapshot'
import { Effect, Schema, Stream } from 'effect'
import type { IslandModule } from '../effect-ui/island.ts'
import { KernelClient } from '../kernel-client.ts'

/**
 * The sync inspector (dev builds only, `effect-ui/islands.ts`): every read this page's connection holds, by its canonical
 * key, with its subscribers, the requests open for it, its kernel generation and revision, its bytes over the last
 * minute and the last write or `invalidate` that dropped it. It reads the transport's memory (`TransportClient.inspect`)
 * once a second while it is open and sends nothing to the server, so it adds no traffic open or closed.
 */

export const SyncInspectorMessage = UiSchema.TaggedEnum({
  Loaded: { snapshot: SyncSnapshot },
  /** A client that keeps no cache (a playback) has nothing to list. */
  Unavailable: {},
  Ticked: {},
  Filtered: { value: Schema.String },
})

/** `TransportClient.inspect`: the page's own memory, never a call. */
export class ReadSync extends Command.Service<ReadSync>()('sync-inspector/Read', { args: {}, success: SyncInspectorMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const inspect = client.inspect

      return () =>
        inspect === undefined ? Effect.succeed(SyncInspectorMessage.Unavailable()) : Effect.map(inspect, snapshot => SyncInspectorMessage.Loaded({ snapshot }))
    }),
  )
}

const Model = Schema.Struct({ snapshot: Schema.NullOr(SyncSnapshot), filter: Schema.String })

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', gap: '2', padding: '3', minWidth: 0, overflow: 'auto', fontSize: 'xs' }),
  filter: css.class({ width: 'full', maxWidth: '320px' }),
  table: css.class({ borderCollapse: 'collapse', fontVariantNumeric: 'tabular-nums' }),
  cell: css.class({ paddingInline: '2', paddingBlock: '1', textAlign: 'left', whiteSpace: 'nowrap', borderBottomWidth: '1px', borderColor: 'border-strong' }),
  key: css.class({ fontFamily: 'mono', color: 'fg' }),
  muted: css.class({ color: 'fg-muted' }),
}

const keyText = (key: SyncSnapshot['keys'][number]) => `${key.operation} ${JSON.stringify(key.input)}`

const shown = (model: typeof Model.Type) => {
  const filter = model.filter.trim().toLowerCase()
  const keys = model.snapshot?.keys ?? []
  return filter === '' ? keys : keys.filter(key => keyText(key).toLowerCase().includes(filter))
}

const columns = ['Key', 'Subscribers', 'Streams', 'Generation', 'Revision', 'Bytes/min', 'Answer', 'Last invalidation'] as const

const SyncInspectorDef = Html.component({ name: 'SyncInspector', model: Model, message: SyncInspectorMessage, events: IslandEvents })

export const SyncInspectorNoDeps = SyncInspectorDef.make({
  init: $ => $.set({ snapshot: null, filter: '' }).run(ReadSync.make()),
  subscriptions: () => [Subscription.make('tick', Stream.tick('1 second').pipe(Stream.map(() => SyncInspectorMessage.Ticked())))],
  update: {
    Loaded: ($, { snapshot }) => $.evolve({ snapshot }),
    Unavailable: $ => $,
    Ticked: $ => $.run(ReadSync.make()),
    Filtered: ($, { value }) => $.evolve({ filter: value }),
  },
  view: (h, model) =>
    h.div
      .class(styles.root)
      .attr('data-part', 'sync-inspector')
      .children(
        h.input
          .attr('type', 'search')
          .attr('aria-label', 'Filter keys')
          .attr('placeholder', 'Filter')
          .class(styles.filter)
          .value(model.filter)
          .on('input', ({ value }) => SyncInspectorMessage.Filtered({ value })),
        h.span
          .class(styles.muted)
          .attr('data-part', 'sync-generation')
          .children(model.snapshot === null ? 'No transport cache' : `Generation ${model.snapshot.generation ?? '—'} · ${model.snapshot.keys.length} keys`),
        h.table.class(styles.table).children(
          h.thead.children(h.tr.children(...columns.map(column => h.th.class(styles.cell).children(column)))),
          h.tbody.children(
            ...shown(model).map(key =>
              h.tr
                .key(keyText(key))
                .attr('data-sync-key', keyText(key))
                .attr('data-lingering', key.lingering ? 'true' : 'false')
                .children(
                  h.td.class(styles.cell, styles.key).children(keyText(key)),
                  h.td.class(styles.cell).attr('data-part', 'subscribers').children(String(key.subscribers)),
                  h.td.class(styles.cell).attr('data-part', 'streams').children(String(key.streams)),
                  h.td.class(styles.cell).children(key.generation === null ? '—' : String(key.generation)),
                  h.td.class(styles.cell).attr('data-part', 'revision').children(String(key.revision)),
                  h.td.class(styles.cell).attr('data-part', 'bytes').children(String(key.bytesPerMinute)),
                  h.td.class(styles.cell).children(key.answer ?? '—'),
                  h.td
                    .class(styles.cell, styles.muted)
                    .attr('data-part', 'invalidation')
                    .children(
                      key.lastInvalidation === null ? '—' : `${key.lastInvalidation.by} at ${new Date(key.lastInvalidation.at).toISOString().slice(11, 19)}`,
                    ),
                ),
            ),
          ),
        ),
      ),
})

const SyncInspector = SyncInspectorNoDeps.pipe(Component.provide([ReadSync.layer], { local: true }))

export default { component: SyncInspector, events: IslandEvents } satisfies IslandModule<typeof IslandEvents.Type>
