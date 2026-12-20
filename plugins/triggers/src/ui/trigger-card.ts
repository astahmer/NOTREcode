import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { Effect, Option, Schema } from 'effect'
import { triggersPanel } from '../ui-metadata.ts'
import { minuteOf } from './trigger-chip.ts'

/**
 * A trigger's wake-up in a thread (`timeline.part:trigger.fire`), drawn as another agent's mail is: a rule down its left,
 * a head naming the trigger (a press opens it in the Triggers panel), what fires it and the instant it fired for, then
 * the prompt as Markdown. The prompt's closing "Scheduled run date" line is what the head already shows, so it is left
 * out. Everything travels with the slot (`IslandParams`: the part's `data` and the message's `text`): it reads nothing.
 */

const FirePart = Schema.Struct({
  triggerId: Schema.String,
  trigger: Schema.String,
  event: Schema.optionalKey(
    Schema.Struct({
      summary: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(Schema.Struct({ due: Schema.optionalKey(Schema.Number) })),
    }),
  ),
})
const decodeFire = Schema.decodeUnknownOption(Schema.fromJsonString(FirePart))

const Card = Schema.Struct({
  triggerId: Schema.String,
  name: Schema.String,
  schedule: Schema.String,
  due: Schema.NullOr(Schema.Number),
  body: Schema.String,
})
type Card = typeof Card.Type

/** The line `triggers` appends to a scheduled wake-up's prompt (`pipeline.ts`). */
const runDateLine = /\n*Scheduled run date: \S+\s*$/u

export const cardFromParams = (params: Readonly<Record<string, string>>): Option.Option<Card> =>
  Option.map(decodeFire(params['data'] ?? ''), fire => {
    const due = fire.event?.data?.due ?? null
    const text = params['text'] ?? ''
    return {
      triggerId: fire.triggerId,
      name: fire.trigger,
      schedule: fire.event?.summary ?? '',
      due,
      body: (due === null ? text : text.replace(runDateLine, '')).trim(),
    }
  })

export const TriggerCardMessage = UiSchema.TaggedEnum({
  Loaded: { card: Card },
  /** A part this card cannot read keeps the message's words. */
  Unreadable: { text: Schema.String },
  PressedName: {},
})

export class ReadCard extends Command.Service<ReadCard>()('trigger-card/Read', { args: {}, success: TriggerCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      IslandParams,
      params => () =>
        Effect.succeed(
          Option.match(cardFromParams(params), {
            onNone: () => TriggerCardMessage.Unreadable({ text: params['text'] ?? '' }),
            onSome: card => TriggerCardMessage.Loaded({ card }),
          }),
        ),
    ),
  )
}

// The mail card's tokens (`timeline-component.ts`): its left rule, its muted head and its 14 px icon.
const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    paddingLeft: 1.5,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'field-edge',
  }),
  head: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    margin: 0,
    marginBottom: 0.25,
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  name: css.class({
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  schedule: css.class({ color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  body: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
}

const Model = Schema.Struct({ card: Schema.NullOr(Card), text: Schema.String })

const Def = Html.component({ name: 'TriggerCard', model: Model, message: TriggerCardMessage, events: IslandEvents })

export const TriggerCardNoDeps = Def.make({
  init: $ => $.set({ card: null, text: '' }).run(ReadCard.make()),
  update: {
    Loaded: ($, { card }) => $.evolve({ card }),
    Unreadable: ($, { text }) => $.evolve({ text }),
    PressedName: $ => ($.model.card === null ? $ : $.emit(IslandEvents.OpenPanel({ kind: triggersPanel.id, params: { triggerId: $.model.card.triggerId } }))),
  },
  view: (h, model) => {
    const card = model.card
    const body = (text: string) =>
      h.div
        .class(classes(prose, styles.body))
        .attr('data-part', 'trigger-body')
        .children(...markdownNodes(h, text, { token: () => null, image: (_image, label) => label, breaks: true }))
    if (card === null) return h.div.class(styles.card).attr('data-part', 'trigger-card').children(body(model.text))
    const schedule = [card.schedule, card.due === null ? '' : minuteOf(card.due)].filter(part => part !== '').join(' · ')
    return h.div
      .class(styles.card)
      .attr('data-part', 'trigger-card')
      .attr('data-trigger', card.triggerId)
      .children(
        h.p
          .class(styles.head)
          .children(
            h.span.class(classes(iconMasks.bolt, styles.icon)).attr('aria-hidden', 'true'),
            h.button
              .attr('type', 'button')
              .class(styles.name)
              .attr('data-part', 'trigger-name')
              .attr('aria-label', `Open ${card.name} in Triggers`)
              .on('click', TriggerCardMessage.PressedName())
              .children(card.name),
            schedule !== '' && h.span.class(styles.schedule).attr('data-part', 'trigger-schedule').children(schedule),
          ),
        card.body !== '' && body(card.body),
      )
  },
})

export const TriggerCard = TriggerCardNoDeps.pipe(Component.provide([ReadCard.layer], { local: true }))

export default { component: TriggerCard, events: IslandEvents } satisfies IslandModule
