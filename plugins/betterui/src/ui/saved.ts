import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'

/** STUB — a swarm task replaces this file with the saved island. Keep the default export's shape (`IslandModule`). */
const StubMessage = UiSchema.TaggedEnum({ Configured: { text: Schema.String } })

class Configure extends Command.Service<Configure>()('betterui/SavedStubConfigure', { args: {}, success: StubMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      return () => Effect.succeed(StubMessage.Configured({ text: params['text'] ?? '' }))
    }),
  )
}

const Stub = Html.component({ name: 'BetterUiSavedStub', model: Schema.String, message: StubMessage, events: IslandEvents }).make({
  init: $ => $.set('').run(Configure.make()),
  update: { Configured: ($, { text }) => $.set(text) },
  view: (h, text) => h.pre.attr('data-betterui-stub', 'saved').children(text),
})

export default {
  component: Stub.pipe(Component.provide([Configure.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
