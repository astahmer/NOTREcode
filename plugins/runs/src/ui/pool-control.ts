import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { bandSlider } from '@notrecode/web-plugin/slider'
import { Effect, Schema, Stream } from 'effect'
import { bounds, PoolRange } from './pool-range.ts'

// Settings already provides the row inset. Only the running list needs gutters.
const control = css.class({
  '[data-status-rows] &': { paddingInline: 1.5 },
  paddingBlock: 1,
  display: 'flex',
  flexDirection: 'column',
  gap: 0.25,
  fontSize: 'sm',
})
const labels = css.class({
  display: 'flex',
  height: '24px',
  alignItems: 'center',
  justifyContent: 'space-between',
  fontWeight: 'medium',
  fontVariantNumeric: 'tabular-nums',
})
const track = css.class({ '[data-status-rows] &': { paddingInline: 1, phone: { paddingInline: 1.5 }, touch: { paddingInline: 1.5 } } })
const Pair = Schema.Tuple([Schema.Int, Schema.NullOr(Schema.Int)])
const Saved = Schema.Struct({ minimum: Schema.optionalKey(Schema.Int), maximum: Schema.optionalKey(Schema.NullOr(Schema.Int)) })
export const Message = UiSchema.TaggedEnum({
  Read: { saved: Schema.NullOr(Saved) },
  Moved: { values: Pair },
  Commit: { write: Schema.Struct({ low: Schema.optionalKey(Schema.Number), high: Schema.optionalKey(Schema.NullOr(Schema.Number)) }) },
  Finished: { failed: Schema.Boolean },
})
const Model = Schema.Struct({
  saved: Schema.NullOr(Saved),
  draft: Schema.NullOr(Pair),
  dragStart: Schema.NullOr(Pair),
  pending: Schema.NullOr(Saved),
  failed: Schema.Boolean,
  read: Schema.Boolean,
})

export class Save extends Command.Service<Save>()('RunningRange/Save', {
  args: { key: Schema.String, value: Schema.NullOr(Schema.Number) },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, value }) =>
        client
          .invokeById('config.set', { key, value, scope: 'installation' })
          .pipe(Effect.match({ onSuccess: () => Message.Finished({ failed: false }), onFailure: () => Message.Finished({ failed: true }) }))
    }),
  )
}

export const PoolControl = Html.component({ name: 'RunningRange', model: Model, message: Message, events: IslandEvents })
  .make({
    init: $ => $.set({ saved: null, draft: null, dragStart: null, pending: null, failed: false, read: false }),
    subscriptions: () => [
      Subscription.make(
        'bounds',
        Stream.map(bounds, saved => Message.Read({ saved })),
      ),
    ],
    update: {
      Read: ($, { saved }) => $.evolve({ saved: () => saved, read: true }),
      Moved: ($, { values }) =>
        $.evolve({
          draft: () => values,
          // A settings update during the drag must not change its scale or turn a peer's change into a second write.
          dragStart: start => start ?? PoolRange.read($.model.saved ?? {}, null).stored,
        }),
      Commit: ($, { write }) => {
        const setting = PoolRange.setting(write)
        if (!setting) return $.evolve({ dragStart: () => null, draft: () => null })
        const patch = write.low !== undefined ? { minimum: write.low } : { maximum: write.high ?? null }
        return $.evolve({ pending: () => patch, failed: false }).run(Save.make(setting))
      },
      Finished: ($, { failed }) =>
        $.evolve({
          saved: saved => (failed ? saved : { ...saved, ...$.model.pending }),
          pending: () => null,
          dragStart: () => null,
          draft: () => null,
          failed,
        }),
    },
    view: (h, model) => {
      if (!model.saved) return h.p.children(model.read ? 'Could not read the limits. Reopen to retry.' : 'Reading limits…')
      const { values, stored } = PoolRange.read(model.saved, model.draft)
      return h.div
        .class(control)
        .attr('data-running-range', '')
        .attr('data-drafting', model.draft ? '' : undefined)
        .attr('aria-busy', String(model.pending !== null))
        .children(
          h.div.class(labels).children(h.span.children('Agents at once'), h.span.attr('data-running-value', '').children(PoolRange.summary(values))),
          h.div.class(track).children(
            bandSlider(h, {
              key: 'running',
              values,
              stored: model.dragStart ?? stored,
              disabled: model.pending !== null,
              onMove: values => Message.Moved({ values }),
              onCommit: write => Message.Commit({ write }),
            }),
          ),
          model.failed && h.p.attr('role', 'alert').children('Could not save the limit. Try again.'),
        )
    },
  })
  .pipe(Component.provide([Save.layer]))

export default { component: PoolControl, events: IslandEvents }
