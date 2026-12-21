import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Schema } from 'effect'
import { onboardingStatus } from '../contracts.ts'
import { SetupFirstVisit } from './setup-first-visit.ts'

/**
 * A brand-new installation's first visit (`shell.first-visit`): the island reads `onboarding.status` itself and hands
 * over to the setup page (`?setup`) when this browser may open it, replacing the entry so Back does not return here.
 * It draws nothing: its being mounted is its work.
 */

const FirstVisitMessage = UiSchema.TaggedEnum({ Done: {}, Failed: {} })
type FirstVisitMessage = typeof FirstVisitMessage.Type

class HandOver extends Command.Service<HandOver>()('onboarding-first-visit/HandOver', {
  args: {},
  success: FirstVisitMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(onboardingStatus, {}).pipe(
          Effect.flatMap(report => SetupFirstVisit.handOver(client, { complete: report.complete, remote: viewer.remote, participant: viewer.participant })),
          Effect.match({
            onSuccess: () => FirstVisitMessage.Done(),
            onFailure: () => FirstVisitMessage.Failed(),
          }),
        )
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
  update: { Done: $ => $, Failed: $ => $ },
  view: h => h.span.attr('hidden', '').children(),
})

export default {
  component: FirstVisitNoDeps.pipe(Component.provide([HandOver.layer])),
  events: IslandEvents,
} satisfies IslandModule
