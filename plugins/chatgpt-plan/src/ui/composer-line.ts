import { Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { type ComposerRoute, composerSeat } from '@notrecode/web-plugin/composer-route'
import { externalLink } from '@notrecode/web-plugin/link-nodes'
import { Effect, Schema, Stream } from 'effect'
import { planLimitLink, planProvider } from '../shared.ts'

/**
 * Says by the composer that its messages use the person's ChatGPT plan, with the way to manage it (OpenAI's guidelines
 * for apps that sign in with ChatGPT). It follows the model its own composer shows, so a pick changes it at once and two
 * tabs on one thread each say what theirs runs on.
 */
export const PlanLineMessage = UiSchema.TaggedEnum({
  Shown: { onPlan: Schema.Boolean },
})

/** Whether the composer at `anchor` shows one of the plan's models. */
export const showsPlan = (input: { readonly shown: Readonly<Record<string, ComposerRoute>>; readonly anchor: string | undefined }) =>
  input.shown[input.anchor ?? '']?.model.startsWith(`${planProvider}/`) === true

const shownModel = Stream.unwrap(
  Effect.map(IslandParams, params =>
    composerSeat.shown.changes.pipe(
      Stream.map(shown => showsPlan({ shown, anchor: params.anchor })),
      Stream.changes,
      Stream.map(onPlan => PlanLineMessage.Shown({ onPlan })),
    ),
  ),
)

const styles = {
  line: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
}

export const PlanLine = Html.component({
  name: 'ChatGptPlanLine',
  model: Schema.Struct({ onPlan: Schema.Boolean }),
  message: PlanLineMessage,
  events: IslandEvents,
})
  .make({
    init: $ => $.set({ onPlan: false }),
    subscriptions: () => [Subscription.make('shown-model', shownModel)],
    update: { Shown: ($, { onPlan }) => $.evolve({ onPlan }) },
    view: (h, model) =>
      h.span
        .attr('data-part', 'chatgpt-plan-line')
        .class(model.onPlan ? styles.line : undefined)
        .children(...(model.onPlan ? ['Using ChatGPT plan', externalLink(h, planLimitLink, ['Manage usage'])] : [])),
  })
  .pipe(Component.provide([], { local: true }))

export default { component: PlanLine, events: IslandEvents } satisfies IslandModule
