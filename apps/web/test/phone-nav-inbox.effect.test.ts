// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option } from 'effect'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, shellRegistry } from './fixtures/shell-root.ts'

/**
 * The phone's bar holds the bell's place (M68): its Inbox opens the Notifications panel. Only a person who may read
 * notifications gets it: an invitation's guest holds no `inbox.*` operation, so its bar has no Inbox, as its rail has no
 * bell (the shell takes off a slot item whose reads are refused).
 */
const bootPhone = (participant: string | undefined) =>
  Effect.gen(function* () {
    const previous = viewer.participant
    yield* Effect.addFinalizer(() => Effect.sync(() => (viewer.participant = previous)))
    viewer.participant = Option.fromUndefinedOr(participant)
    const registry = shellRegistry()
    registry.registerKind({ id: 'notification-inbox', title: 'Notifications', plugin: 'inbox', multiple: false, body: () => new Promise(() => undefined) })
    const page = yield* bootShell({ registry })
    page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
    yield* appeared(page.element, '#phone-nav')

    return page
  })

describe('the phone bar’s Inbox', () => {
  it.effect('is drawn for a person who may read notifications, and never for an invitation’s guest', () =>
    Effect.gen(function* () {
      const owner = yield* bootPhone('local')
      assert.isNotNull(owner.element.querySelector('#phone-nav-inbox'), 'a person’s bar has its Inbox')
      const guest = yield* bootPhone('guest:inv_1:1')
      assert.isNotNull(guest.element.querySelector('#phone-nav-search'), 'the guest’s bar is drawn')
      assert.isNull(guest.element.querySelector('#phone-nav-inbox'), 'a guest’s bar has no Inbox')
    }).pipe(Effect.scoped),
  )
})
