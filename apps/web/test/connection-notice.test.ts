import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { assert, describe, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { Effect } from 'effect'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'
import { pageActions } from '../src/web/shell-actions.ts'
// @vitest-environment happy-dom

/**
 * Owner 2026-12-11: the connection bar pushed the whole page down and back up, twice for a two-second blip. A drop now
 * shows only once it outlasted its grace (`OfflineLasted`), "Back online" follows only a drop the page showed, and the
 * update card's Later puts the reload off.
 */

const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(pageActions)), dialogs: makeDialogHost() })

const through = (model: ShellModel, ...messages: ReadonlyArray<ShellMessage>) =>
  messages.reduce((current, message) => shell.update(current, message).model, model)

const connected = through(shell.init('').model, ShellMessage.ReceivedStatus({ status: 'connected' }))
/** `web.reloadOnUpdate` off: every newer build asks through the card. */
const asking = through(connected, ShellMessage.ReceivedReloadOnUpdate({ on: false }))

describe('the connection card', () => {
  it('a blip shorter than the grace draws nothing, going or coming back', () => {
    const dropped = through(connected, ShellMessage.ReceivedStatus({ status: 'reconnecting' }))
    assert.isFalse(dropped.offlineShown)
    const back = through(dropped, ShellMessage.ReceivedStatus({ status: 'connected' }))
    assert.isFalse(back.reconnected)
  })

  it('a drop that outlasted the grace shows, and its return says Back online', () => {
    const shown = through(connected, ShellMessage.ReceivedStatus({ status: 'reconnecting' }), ShellMessage.OfflineLasted())
    assert.isTrue(shown.offlineShown)
    const back = through(shown, ShellMessage.ReceivedStatus({ status: 'connected' }))
    assert.isTrue(back.reconnected)
    assert.isFalse(back.offlineShown)
  })

  it('a grace that ends after the connection came back shows nothing', () => {
    const back = through(connected, ShellMessage.ReceivedStatus({ status: 'reconnecting' }), ShellMessage.ReceivedStatus({ status: 'connected' }))
    assert.isFalse(through(back, ShellMessage.OfflineLasted()).offlineShown)
  })

  it('Later puts the reload off', () => {
    const ready = through(asking, ShellMessage.ReceivedUpdate())
    assert.isTrue(ready.updateReady)
    assert.isFalse(through(ready, ShellMessage.DismissedUpdate()).updateReady)
  })

  // Owner 2026-12-18: an agent could not reload the page onto a newer build; only the card's button did.
  const runs = (name: string) => (model: ShellModel, message: ShellMessage) =>
    shell.update(model, message).commands.some(command => command._tag === 'Effect' && command.name === name)
  const reloads = runs('ReloadPage')
  const reloadsWhenQuiet = runs('ReloadWhenQuiet')
  const reloadsOntoUpdate = runs('ReloadOntoUpdate')

  it('page.connection.retry reloads onto a waiting build, also while connected', () => {
    const retry = pageActions().find(each => each.name === 'connection.retry')
    if (retry === undefined) return assert.fail('page.connection.retry is declared')
    const ready = through(asking, ShellMessage.ReceivedUpdate())
    const asked = retry.run({ m: ShellMessage, model: ready, correlationId: '', input: {} })
    assert.deepStrictEqual(asked, [ShellMessage.RetriedConnection()])
    assert.isTrue(reloads(ready, ShellMessage.RetriedConnection()))
    assert.isString(retry.run({ m: ShellMessage, model: connected, correlationId: '', input: {} }), 'nothing waits: a message, no reload')
  })

  // Owner 2026-12-19: "auto-reload the page instead of showing a notification (only when needed)".
  it('web.reloadOnUpdate (the default) reloads at a quiet moment without the card; off, the card asks', () => {
    assert.isTrue(connected.reloadOnUpdate, 'on before the setting is read: its default')
    const waiting = through(connected, ShellMessage.ReceivedUpdate())
    assert.isFalse(waiting.updateReady, 'no card while the page waits for its moment')
    assert.isTrue(waiting.reloadWaiting)
    assert.isTrue(reloadsWhenQuiet(connected, ShellMessage.ReceivedUpdate()))
    assert.isFalse(reloadsWhenQuiet(waiting, ShellMessage.ReceivedUpdate()), 'one wait for any number of newer builds')
    assert.isFalse(reloads(connected, ShellMessage.ReceivedUpdate()), 'never a reload under the person')

    const needsPerson = through(waiting, ShellMessage.ReloadNeedsPerson())
    assert.isTrue(needsPerson.updateReady, 'a field the reload would empty: the card asks')
    assert.isFalse(needsPerson.reloadWaiting)

    assert.isTrue(reloadsOntoUpdate(waiting, ShellMessage.QuietMomentCame()))
    const turnedOff = through(waiting, ShellMessage.ReceivedReloadOnUpdate({ on: false }))
    assert.isFalse(reloadsOntoUpdate(turnedOff, ShellMessage.QuietMomentCame()), 'turned off while waiting: no reload')
    assert.isTrue(through(turnedOff, ShellMessage.QuietMomentCame()).updateReady, 'the card asks instead')
    assert.isTrue(turnedOff.updateReady, 'the card shows the moment the setting turns off')

    const off = through(asking, ShellMessage.ReceivedUpdate())
    assert.isTrue(off.updateReady)
    assert.isFalse(reloadsWhenQuiet(asking, ShellMessage.ReceivedUpdate()))
    assert.isTrue(reloadsWhenQuiet(off, ShellMessage.ReceivedReloadOnUpdate({ on: true })), 'turned on while the card waits')
    assert.isFalse(through(off, ShellMessage.ReceivedReloadOnUpdate({ on: true })).updateReady)
  })
})
