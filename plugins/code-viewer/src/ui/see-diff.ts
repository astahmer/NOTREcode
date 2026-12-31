import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Effect, Schema } from 'effect'
import { encodeSource } from '../source-param.ts'

/**
 * "See changes" on a review card (`review.card.actions`): a person deciding on a review opens this thread's change set in
 * the code viewer (`viewer` panel kind, `changeset:<thread>` source) without leaving the card. The card hands the
 * review's `threadId` over as `IslandParams`; another source opens another viewer panel.
 */

export const Message = UiSchema.TaggedEnum({
  Params: { threadId: Schema.String },
  Clicked: {},
})

export class ReadParams extends Command.Service<ReadParams>()('see-diff/ReadParams', { args: {}, success: Message }) {
  static readonly layer = this.toLayer(Effect.map(IslandParams, params => () => Effect.succeed(Message.Params({ threadId: params.threadId ?? '' }))))
}

const Model = Schema.Struct({ threadId: Schema.String })

const Def = Html.component({ name: 'SeeDiff', model: Model, message: Message, events: IslandEvents })

export const SeeDiffNoDeps = Def.make({
  init: $ => $.set({ threadId: '' }).run(ReadParams.make()),
  update: {
    Params: ($, { threadId }) => $.evolve({ threadId }),
    Clicked: $ => {
      const threadId = $.model.threadId
      if (threadId === '') return $
      return $.emit(IslandEvents.OpenPanel({ kind: 'viewer', params: { source: encodeSource({ _tag: 'ChangeSet', thread: threadId }) } }))
    },
  },
  view: h =>
    h.button.attr('type', 'button').attr('data-action', 'see-diff').class(buttonClasses.secondarySm).on('click', Message.Clicked()).children('See changes'),
})

/** The button on Effect UI: its params come from the review card it is drawn in (`local`), never a sibling card's. */
export const SeeDiff = SeeDiffNoDeps.pipe(Component.provide([ReadParams.layer], { local: true }))

export default { component: SeeDiff, events: IslandEvents } satisfies IslandModule
