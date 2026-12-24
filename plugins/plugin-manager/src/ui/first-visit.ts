import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'
import { SetupFirstVisit } from './setup-first-visit.ts'

/**
 * A brand-new installation's first visit (`shell.first-visit`): the island asks whether this visit opens setup and hands
 * over to the setup page (`?setup`) when this browser may open it, replacing the entry so Back does not return here.
 * It draws nothing: its being mounted is its work.
 */

const FirstVisitMessage = UiSchema.TaggedEnum({ Done: {} })
type FirstVisitMessage = typeof FirstVisitMessage.Type

class HandOver extends Command.Service<HandOver>()('onboarding-first-visit/HandOver', {
  args: {},
  success: FirstVisitMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => SetupFirstVisit.handOver(client, { remote: viewer.remote, participant: viewer.participant }).pipe(Effect.as(FirstVisitMessage.Done()))
    }),
  )
}

const FirstVisitNoDeps = Html.component({
  name: 'FirstVisit',
  model: Schema.Null,
  message: FirstVisitMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set(null).run(HandOver.make()),
  update: { Done: $ => $ },
  view: h => h.span.attr('hidden', '').children(),
})

export default {
  component: FirstVisitNoDeps.pipe(Component.provide([HandOver.layer])),
  events: IslandEvents,
} satisfies IslandModule
