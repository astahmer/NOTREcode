// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { Effect } from 'effect'
import { pageActions } from '../src/web/shell-actions.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { makeShellSubscriptions } from '../src/web/shell/shell-subscriptions.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'

/**
 * Owner 2026-12-20 (web sync S4): a 30 s drop reopened the shell titles' `threads.watch` from a snapshot (6.4 kB per
 * reconnect) because the subscription closed with the connection. Kept open, the transport resumes it from its cursor.
 */

const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
const shellActions = makeShellActions(Effect.succeed(pageActions))
const dialogs = makeDialogHost()
const shell = makeShellUpdate({ registry, shellActions, dialogs })
const subscriptions = makeShellSubscriptions({ shell, registry, shellActions, dialogs, loadPluginUi: () => Effect.die('no plugin UI in this test') })

const titlesKeyAt = (status: string) =>
  subscriptions(shell.update(shell.init('').model, ShellMessage.ReceivedStatus({ status })).model).find(each => each.name === 'thread-titles')?.key

describe('the shell titles watch across a drop', () => {
  it('stays open while the page reconnects, so the transport resumes it from its cursor', () => {
    assert.isDefined(titlesKeyAt('connected'))
    assert.strictEqual(titlesKeyAt('reconnecting'), titlesKeyAt('connected'))
  })
})
