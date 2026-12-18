import { askPerson } from '@notrecode/web-plugin/ask-person'
import type { KernelClient } from '@notrecode/web-plugin/client'
import type { PageDialog } from '@notrecode/web-plugin/dialog'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect } from 'effect'
import { installationDropLocalChanges, installationFetchUpdates, installationKeepLocalChanges, installationUpdate, installationUpdates } from '../contracts.ts'
import { UpdateSignal } from './update-signal.ts'

/**
 * The calls Update NOTREcode makes, shared by its panel and the status bar's popover: every answer also tells the chip
 * (`UpdateSignal`), so `Update · N` follows a check or an update made from either.
 */
export class UpdateCalls {
  /** `installation.updates`: what the checkout is behind, as last fetched. */
  static readonly read = (client: typeof KernelClient.Service) =>
    client.invoke(installationUpdates, {}).pipe(Effect.tap(status => UpdateSignal.publish(status.behind)))

  /** `installation.fetchUpdates`: only a person's press fetches. */
  static readonly check = (client: typeof KernelClient.Service) =>
    client.invoke(installationFetchUpdates, {}).pipe(Effect.tap(status => UpdateSignal.publish(status.behind)))

  /** `installation.update`: the fast-forward the person confirmed. */
  static readonly apply = (client: typeof KernelClient.Service) =>
    client.invoke(installationUpdate, { confirm: true }).pipe(Effect.tap(applied => UpdateSignal.publish(applied.status.behind)))

  /** `installation.keepLocalChanges`: the checkout's local changes set aside, never dropped. */
  static readonly keep = (client: typeof KernelClient.Service) =>
    client.invoke(installationKeepLocalChanges, {}).pipe(Effect.tap(kept => UpdateSignal.publish(kept.status.behind)))

  /** `installation.dropLocalChanges`: the drop the person confirmed. */
  static readonly drop = (client: typeof KernelClient.Service) =>
    client.invoke(installationDropLocalChanges, { confirm: true }).pipe(Effect.tap(dropped => UpdateSignal.publish(dropped.status.behind)))

  /** Drop asks first, in the page dialog: a git checkout cannot bring dropped changes back. */
  static readonly askDrop = <Message>(
    dialogs: typeof PageDialog.Service,
    options: { readonly files: ReadonlyArray<string>; readonly yes: Message; readonly no: Message; readonly busy: (message: string) => Message },
  ) =>
    askPerson<Message>(dialogs, {
      plugin: 'plugin-manager',
      title: `Drop the local changes in ${TextKit.plural({ count: options.files.length, one: 'file' })}?`,
      body: options.files.join('\n'),
      confirmLabel: 'Drop',
      tone: 'danger',
      yes: options.yes,
      no: options.no,
      busy: options.busy,
    })

  /** Update asks first, in the page dialog: it moves the checkout the server runs from. */
  static readonly ask = <Message>(
    dialogs: typeof PageDialog.Service,
    options: { readonly behind: number; readonly branch: string; readonly yes: Message; readonly no: Message; readonly busy: (message: string) => Message },
  ) =>
    askPerson<Message>(dialogs, {
      plugin: 'plugin-manager',
      title: `Update NOTREcode to ${TextKit.plural({ count: options.behind, one: 'new revision' })}?`,
      body: `Moves the checkout onto ${options.branch}, keeping nothing it would overwrite, then installs and rebuilds it. Nothing is pushed and the server restarts only when you press Restart server.`,
      confirmLabel: 'Update',
      tone: 'primary',
      yes: options.yes,
      no: options.no,
      busy: options.busy,
    })
}
