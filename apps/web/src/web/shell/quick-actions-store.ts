import { Command } from '@effect/ui'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect, Schema } from 'effect'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { QuickAction } from './quick-actions.ts'
import { ShellMessage } from './shell-model.ts'

/**
 * Writes `web.quickActions` (`config.set`); every open page follows the change back (`shell-subscriptions.ts`). A
 * failure is a toast saying what to do.
 */
export class SaveQuickActions extends Command.Service<SaveQuickActions>()('shell/SaveQuickActions', {
  args: { actions: Schema.Array(QuickAction) },
  success: ShellMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ actions }) =>
        pageSettings
          .of()
          .setInstallation({ key: 'web.quickActions', value: [...actions] })
          .pipe(
            Effect.provideService(KernelClient, client),
            Effect.catch(error =>
              Effect.sync(() => toasts.show({ message: `The quick action was not saved: ${describeError(error)} Add it again once the server answers.` })),
            ),
            Effect.as(ShellMessage.MovedFocus()),
          )
    }),
  )
}
