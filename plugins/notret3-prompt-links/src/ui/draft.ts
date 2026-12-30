import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { Schema, Stream } from 'effect'
import { PromptLinkModel } from '../contracts.ts'
import { pendingDrafts } from './pending.ts'

/**
 * The new-thread composer’s prompt-link applier (`thread.composer.start`, only on a new-thread page): follows the
 * pending draft the landing notice offered, fills the message box through `page.composer.type` and applies the model
 * through the composer’s picker report (`picker.applied`). Nothing sends: the draft waits for the person’s Send.
 */

const PendingDraftSchema = Schema.Struct({
  id: Schema.String,
  prompt: Schema.String,
  project: Schema.String,
  model: Schema.NullOr(PromptLinkModel),
})
type PendingDraft = typeof PendingDraftSchema.Type

export const DraftMessage = UiSchema.TaggedEnum({
  Offered: { draft: Schema.NullOr(PendingDraftSchema) },
})
type DraftMessage = typeof DraftMessage.Type

const DraftModel = Schema.Struct({ applied: Schema.Number })
type DraftModel = typeof DraftModel.Type

const applyEvents = (draft: PendingDraft): ReadonlyArray<IslandEvents> => {
  const events: Array<IslandEvents> = []
  if (draft.model !== null)
    events.push(
      IslandEvents.RunCommand({
        command: 'picker.applied',
        input: {
          agent: draft.model.agent,
          model: draft.model.model,
          effort: '',
          account: '',
          accountName: '',
        },
      }),
    )
  if (draft.prompt !== '') events.push(IslandEvents.RunCommand({ command: 'composer.type', input: { text: draft.prompt } }))
  return events
}

export const DraftNoDeps = Html.component({
  name: 'PromptLinkDraft',
  model: DraftModel,
  message: DraftMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set({ applied: 0 }),
  subscriptions: () => [
    Subscription.make('pending-draft', pendingDrafts.changes.pipe(Stream.map(draft => DraftMessage.Offered({ draft: draft === null ? null : { ...draft } })))),
  ],
  update: {
    Offered: ($, { draft }) => {
      if (draft === null || !pendingDrafts.claim(draft.id)) return $.evolve({})
      const events = applyEvents(draft)
      const step = $.evolve({ applied: $.model.applied + 1 })
      return events.reduce((current, event) => current.emit(event), step)
    },
  },
  view: h => h.span.attr('hidden', '').attr('data-part', 'prompt-link-draft'),
})

export const PromptLinkDraftApplier = DraftNoDeps

export default { component: PromptLinkDraftApplier, events: IslandEvents } satisfies IslandModule
