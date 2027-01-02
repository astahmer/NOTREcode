import { Command, Component, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { toasts } from '@notrecode/web-plugin/toast'
import { composerChannels } from '@notrecode/threads/web/composer-facts'
import { Effect, Option, Schema } from 'effect'
import { composerStashPush, composerStashTake, StashAttachment, StashEntry } from '../contracts.ts'
import { stashEvent } from '../ui-metadata.ts'

/**
 * The prompt stash's composer item: a hidden listener in `thread.composer.lead` that hears the stash command's page
 * event for its own panel. Pressed in a non-empty message box, it reads the draft text and attachments from the
 * composer's facts, pushes them to `composerStash.push` and clears the box through `page.composer.restore`; pressed in
 * an empty box, it takes the newest stashed draft with `composerStash.take` and fills the box with it. Never sends.
 */

export const StashBinderMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String, panel: Schema.String },
  Heard: { panel: Schema.String },
  Stashed: { count: Schema.Number },
  Restored: { entry: Schema.NullOr(StashEntry) },
  Failed: { message: Schema.String },
})
type StashBinderMessage = typeof StashBinderMessage.Type

const StashBinderModel = Schema.Struct({
  threadId: Schema.String,
  panel: Schema.String,
  busy: Schema.Boolean,
})
type StashBinderModel = typeof StashBinderModel.Type

const EventDetail = Schema.Struct({ panel: Schema.String })

export class Configure extends Command.Service<Configure>()('notret3-stash/Configure', {
  args: {},
  success: StashBinderMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        Effect.succeed(
          StashBinderMessage.Configured({
            threadId: params['threadId'] ?? '',
            panel: params['panel'] ?? '',
          }),
        )
    }),
  )
}

export class StashNow extends Command.Service<StashNow>()('notret3-stash/StashNow', {
  args: { text: Schema.String, attachments: Schema.Array(StashAttachment) },
  success: StashBinderMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ text, attachments }) =>
        client.invoke(composerStashPush, { text, attachments }).pipe(
          Effect.match({
            onSuccess: answer => StashBinderMessage.Stashed({ count: answer.count }),
            onFailure: error => StashBinderMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class RecallNewest extends Command.Service<RecallNewest>()('notret3-stash/RecallNewest', {
  args: {},
  success: StashBinderMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(composerStashTake, {}).pipe(
          Effect.match({
            onSuccess: answer => StashBinderMessage.Restored({ entry: answer.entry }),
            onFailure: error => StashBinderMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const heard = HtmlSubscription.onCustomEvent(stashEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(EventDetail)(detail), decoded => StashBinderMessage.Heard({ panel: decoded.panel }))),
)

const clearComposer = IslandEvents.RunCommand({ command: 'composer.restore', input: { text: '', files: [] } })

const stashDraft = (
  pending: ReadonlyArray<{ readonly name: string; readonly mediaType: string; readonly size: number; readonly dataUrl: string; readonly imageRef?: string }>,
): ReadonlyArray<StashAttachment> =>
  pending.map(file => ({
    name: file.name,
    mediaType: file.mediaType,
    size: file.size,
    dataUrl: file.dataUrl,
    ...(file.imageRef === undefined ? {} : { imageRef: file.imageRef }),
  }))

export const StashBinderNoDeps = Html.component({
  name: 'PromptStashBinder',
  model: StashBinderModel,
  message: StashBinderMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set({ threadId: '', panel: '', busy: false }).run(Configure.make({})),
  subscriptions: () => [heard],
  update: {
    Configured: ($, { threadId, panel }) => $.evolve({ threadId, panel, busy: false }),
    Heard: ($, { panel }) => {
      if (panel === '' || panel !== $.model.panel || $.model.busy) return $.evolve({})
      const facts = composerChannels.of($.model.panel).current()
      if (facts.draft.trim() === '' && facts.pending.length === 0) {
        return $.evolve({ busy: true }).run(RecallNewest.make({}))
      }
      return $.evolve({ busy: true }).run(StashNow.make({ text: facts.draft, attachments: stashDraft(facts.pending) }))
    },
    Stashed: ($, { count }) => {
      toasts.show({
        message:
          count <= 1
            ? 'Draft stashed. Press Ctrl/⌘+S in an empty message box to restore it.'
            : `Draft stashed (${count} saved). Press Ctrl/⌘+S in an empty message box to restore the newest.`,
      })
      return $.evolve({ busy: false }).emit(clearComposer)
    },
    Restored: ($, { entry }) => {
      if (entry === null) {
        toasts.show({ message: 'No stashed draft to restore: type a message and press Ctrl/⌘+S to stash it.' })
        return $.evolve({ busy: false })
      }
      return $.evolve({ busy: false }).emit(
        IslandEvents.RunCommand({
          command: 'composer.restore',
          input: { text: entry.text, files: entry.attachments },
        }),
      )
    },
    Failed: ($, { message }) => {
      toasts.show({ message })
      return $.evolve({ busy: false })
    },
  },
  view: (h, model) =>
    h.span
      .attr('hidden', '')
      .attr('data-part', 'notret3-stash-binder')
      .attr('data-panel', model.panel)
      .attr('data-thread', model.threadId)
      .attr('data-busy', model.busy ? 'true' : 'false'),
})

export const StashBinder = StashBinderNoDeps.pipe(Component.provide([Configure.layer, StashNow.layer, RecallNewest.layer], { local: true }))

export default {
  component: StashBinder,
  events: IslandEvents,
} satisfies IslandModule
