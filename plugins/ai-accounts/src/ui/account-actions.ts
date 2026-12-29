import type { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import type { PageDialog } from '@notrecode/web-plugin/dialog'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect } from 'effect'
import { accountsQuota, accountsRemove, accountsStatus } from '../contracts.ts'
import { accountsUpdate } from '../panel-contracts.ts'

type Client = KernelClient['Service']
type Dialogs = PageDialog['Service']

type RemoveResult = { readonly _tag: 'Removed'; readonly notice: string } | { readonly _tag: 'Kept' } | { readonly _tag: 'Busy'; readonly message: string }

const toast = (notice: string) => (notice === '' ? Effect.void : Effect.sync(() => toasts.show({ message: notice })))

/** Read the account's sign-in status, then its quota. */
const check = Effect.fn('account check')(function* (client: Client, account: string) {
  yield* client.invoke(accountsStatus, { account })
  yield* client.invoke(accountsQuota, { account })
})

/** Rename the account; answers the notice `Renamed to <name>.` */
const rename = (client: Client, options: { readonly account: string; readonly displayName: string }) =>
  Effect.map(client.invoke(accountsUpdate, { account: options.account, displayName: options.displayName }), () => `Renamed to ${options.displayName}.`)

/** Ask the person, then remove the profile; a yes shows `<name> removed.` and answers `Removed`. */
const remove = (options: { readonly client: Client; readonly dialogs: Dialogs; readonly account: string; readonly name: string }) =>
  askPerson<RemoveResult | 'yes'>(options.dialogs, {
    plugin: 'ai-accounts',
    title: `Remove ${options.name}?`,
    body: 'The route leaves the model picker. Credentials stay on disk.',
    confirmLabel: 'Remove profile',
    tone: 'danger',
    yes: 'yes',
    no: { _tag: 'Kept' },
    busy: message => ({ _tag: 'Busy', message }),
  }).pipe(
    Effect.flatMap(answer => {
      if (answer !== 'yes') return Effect.succeed(answer)

      return options.client.invoke(accountsRemove, { account: options.account, confirm: true }).pipe(
        Effect.as(`${options.name} removed.`),
        Effect.tap(toast),
        Effect.map(notice => ({ _tag: 'Removed' as const, notice })),
      )
    }),
  )

/** Copy the text, show the notice and answer whether it copied. */
const copy = Effect.fn('account copy')(function* (options: { readonly text: string; readonly notice: string }) {
  if (!(yield* copyText(options.text))) return false
  yield* toast(options.notice)

  return true
})

export const AccountActions = { check, rename, remove, copy } as const
