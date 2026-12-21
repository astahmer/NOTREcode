import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { Effect, Schema } from 'effect'
import { Accounts } from './settings-accounts.ts'

/**
 * The first-run card's account form (`setup.accounts`): the same Accounts view Settings draws, so adopting a login never
 * leaves the card. The slot hands over the id prefix (`scope`), and every write answers the card, which reads its
 * checklist again; the card names nothing of ai-accounts.
 */

const SetupAccountsMessage = UiSchema.TaggedEnum({ Configured: { scope: Schema.String }, Changed: {} })

class Configure extends Command.Service<Configure>()('setup-accounts/Configure', { args: {}, success: SetupAccountsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(SetupAccountsMessage.Configured({ scope: params['scope'] ?? 'setup-accounts' }))
    }),
  )
}

export const SetupAccountsNoDeps = Html.component({
  name: 'SetupAccounts',
  model: Schema.String,
  message: SetupAccountsMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set('').run(Configure.make()),
  update: {
    Configured: ($, { scope }) => $.set(scope),
    Changed: $ => $.emit(IslandEvents.Answered({ value: null })),
  },
  view: (h, scope) => (scope === '' ? h.span : Accounts(h, { key: scope, props: { scope }, onEmit: () => SetupAccountsMessage.Changed() })),
})

export default {
  component: SetupAccountsNoDeps.pipe(Component.provide([Configure.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
