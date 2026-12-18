import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { codeSpan } from '@notrecode/web-plugin/markdown-blocks'
import { chipStyles } from '@notrecode/web-plugin/reference-chip'
import { Effect, Schema } from 'effect'
import { triggersGet } from '../contracts.ts'
import { triggersPanel } from '../ui-metadata.ts'

/**
 * A trigger id a message names (`trg_ae18f58e`, bare or as inline code), drawn as the run and thread chips are: a mark
 * for whether it is on, then the trigger's name, never the raw id, which stays in the tooltip. A click opens the
 * Triggers panel on that trigger's history. A slot item of `markdown.inline:id` and `markdown.inline:code`; an id
 * `triggers.get` finds nothing for stays what it was, text or code.
 */

const Found = Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })
type Found = typeof Found.Type

export const Message = UiSchema.TaggedEnum({
  /** The id the timeline handed over, and whether it was written as code. */
  Params: { triggerId: Schema.String, code: Schema.Boolean },
  Resolved: { found: Found },
  Missing: {},
  Clicked: {},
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
              onSuccess: trigger => Message.Resolved({ found: { name: trigger.name, enabled: trigger.enabled } }),
              onFailure: () => Message.Missing(),
            }),
          ),
    ),
  )
}

const styles = {
  glyph: css.class({ flex: 'none' }),
  off: css.class({ color: 'fg-muted' }),
}

const Model = Schema.Struct({ triggerId: Schema.String, code: Schema.Boolean, found: Schema.NullOr(Found) })

const Def = Html.component({ name: 'TriggerChip', model: Model, message: Message, events: IslandEvents })

export const TriggerChipNoDeps = Def.make({
  init: $ => $.set({ triggerId: '', code: false, found: null }).run(ReadParams.make()),
  update: {
    Params: ($, { triggerId, code }) => (triggerId === '' ? $ : $.evolve({ triggerId, code }).run(Resolve.make({ triggerId }))),
    Resolved: ($, { found }) => $.evolve({ found }),
    Missing: $ => $,
    Clicked: $ => $.emit(IslandEvents.OpenPanel({ kind: triggersPanel.id, params: { triggerId: $.model.triggerId } })),
  },
  view: (h, model) => {
    const found = model.found
    if (found === null) return model.code ? h.code.class(codeSpan).children(model.triggerId) : h.span.children(model.triggerId)
    const state = found.enabled ? 'on' : 'off'
    return h.a
      .attr('role', 'link')
      .attr('tabindex', '0')
      .attr('data-tip', model.triggerId)
      .attr('data-trigger-chip', model.triggerId)
      .attr('data-trigger-state', state)
      .attr('aria-label', `${found.name}, trigger ${state}: open in Triggers`)
      .class(chipStyles.chip)
      .on('click', Message.Clicked())
      .on('keydown', ({ key }) => (key === 'Enter' ? Message.Clicked() : undefined))
      .children(
        h.span
          .class(classes(styles.glyph, !found.enabled && styles.off))
          .attr('aria-hidden', 'true')
          .children('⏱'),
        h.span.class(chipStyles.label).children(found.name),
      )
  },
})

/** The chip on Effect UI: its reads take this instance's id (`local`), never a sibling chip's. */
export const TriggerChip = TriggerChipNoDeps.pipe(Component.provide([ReadParams.layer, Resolve.layer], { local: true }))

export default { component: TriggerChip, events: IslandEvents } satisfies IslandModule
