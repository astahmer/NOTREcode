import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { codeSpan } from '@notrecode/web-plugin/markdown-blocks'
import { refCardChip } from '@notrecode/web-plugin/ref-card-chip'
import { Effect, Schema } from 'effect'
import { triggersGet } from '../contracts.ts'
import { triggersPanel } from '../ui-metadata.ts'

/**
 * A trigger id a message names (`trg_ae18f58e`, bare or as inline code): a mark for whether it is on, then its name,
 * as thread and run chips show theirs. The hover card names the trigger, keeps its id and says what fires it, how often it
 * fired and when last; a click opens the Triggers panel on that trigger's history. A slot item of `markdown.inline:id`
 * and `markdown.inline:code`; an id `triggers.get` finds nothing for stays what it was, text or code.
 */

const Found = Schema.Struct({
  name: Schema.String,
  enabled: Schema.Boolean,
  summary: Schema.String,
  fires: Schema.Number,
  lastFiredAt: Schema.NullOr(Schema.Number),
})
type Found = typeof Found.Type

export const Message = UiSchema.TaggedEnum({
  /** The id the timeline handed over, and whether it was written as code. */
  Params: { triggerId: Schema.String, code: Schema.Boolean },
  Resolved: { found: Found },
  Missing: {},
  Clicked: {},
  RequestedOpen: {},
  RequestedClose: {},
})

export class ReadParams extends Command.Service<ReadParams>()('trigger-chip/ReadParams', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(IslandParams, params => () => Effect.succeed(Message.Params({ triggerId: params['value'] ?? '', code: params['scheme'] === 'code' }))),
  )
}

/** The trigger behind the id (`triggers.get`); any refusal reads as "no such trigger". */
export class Resolve extends Command.Service<Resolve>()('trigger-chip/Resolve', { args: { triggerId: Schema.String }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ triggerId }) =>
          client.invoke(triggersGet, { id: triggerId }).pipe(
            Effect.match({
              onSuccess: trigger =>
                Message.Resolved({
                  found: { name: trigger.name, enabled: trigger.enabled, summary: trigger.summary, fires: trigger.fires, lastFiredAt: trigger.lastFiredAt },
                }),
              onFailure: () => Message.Missing(),
            }),
          ),
    ),
  )
}

const styles = { off: css.class({ color: 'fg-muted' }) }

/** `2026-12-18 13:40`, UTC: the same minute on every screen and in every test. */
export const minuteOf = (epoch: number) => new Date(epoch).toISOString().slice(0, 16).replace('T', ' ')

const Model = Schema.Struct({ triggerId: Schema.String, code: Schema.Boolean, found: Schema.NullOr(Found), open: Schema.Boolean })

const Def = Html.component({ name: 'TriggerChip', model: Model, message: Message, events: IslandEvents })

export const TriggerChipNoDeps = Def.make({
  init: $ => $.set({ triggerId: '', code: false, found: null, open: false }).run(ReadParams.make()),
  update: {
    Params: ($, { triggerId, code }) => (triggerId === '' ? $ : $.evolve({ triggerId, code }).run(Resolve.make({ triggerId }))),
    Resolved: ($, { found }) => $.evolve({ found }),
    Missing: $ => $,
    Clicked: $ => $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: triggersPanel.id, params: { triggerId: $.model.triggerId } })),
    RequestedOpen: $ => $.evolve({ open: true }).run(Resolve.make({ triggerId: $.model.triggerId })),
    RequestedClose: $ => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const found = model.found
    if (found === null) return model.code ? h.code.class(codeSpan).children(model.triggerId) : h.span.children(model.triggerId)
    const state = found.enabled ? 'on' : 'off'
    return refCardChip(h, {
      key: 'trigger-card',
      open: model.open,
      attr: 'data-trigger-chip',
      id: model.triggerId,
      label: found.name,
      state,
      glyph: '⏱',
      ...(found.enabled ? {} : { glyphClass: styles.off }),
      ariaLabel: `Trigger ${model.triggerId}, ${state}: ${found.name}. Open in Triggers`,
      title: found.name,
      facts: [
        { label: 'State', value: state },
        { label: 'Source', value: found.summary },
        { label: 'Fired', value: String(found.fires) },
        ...(found.lastFiredAt === null ? [] : [{ label: 'Last', value: minuteOf(found.lastFiredAt) }]),
      ],
      clicked: Message.Clicked(),
      requestedOpen: Message.RequestedOpen(),
      requestedClose: Message.RequestedClose(),
    })
  },
})

/** The chip on Effect UI: its reads take this instance's id (`local`), never a sibling chip's. */
export const TriggerChip = TriggerChipNoDeps.pipe(Component.provide([ReadParams.layer, Resolve.layer], { local: true }))

export default { component: TriggerChip, events: IslandEvents } satisfies IslandModule
