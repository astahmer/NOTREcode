// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { viewer } from '@notrecode/web-plugin/viewer'
import { Effect, Option } from 'effect'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { bootShell, shellRegistry, untilDrawn } from './fixtures/shell-root.ts'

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
    registry.registerKind({
      id: 'notification-inbox',
      inbox: true,
      title: 'Notifications',
      plugin: 'inbox',
      multiple: false,
      body: () => new Promise(() => undefined),
    })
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

describe('a phone bar that holds New', () => {
  it.effect('marks New on a new page, where the bar stays under the caret, and Threads on the list', () =>
    Effect.gen(function* () {
      const { element, root } = yield* bootPhone('local')
      const setBar = { places: ['threads', 'new', 'projects', 'search'], current: { threads: ['thread'] } }
      root.send(ShellMessage.ReceivedPhoneBar({ phoneBar: Option.some(setBar), search: 'screen' }))
      root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: '' } }) }))
      yield* appeared(element, '#phone-nav[data-new-page] #phone-nav-new[aria-current="page"]')
      assert.isNull(element.querySelector('#phone-nav-threads[aria-current]'), 'one place is marked')
      root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'threads', params: {} }) }))
      yield* appeared(element, '#phone-nav:not([data-new-page]) #phone-nav-threads[aria-current="page"]')
      assert.isNull(element.querySelector('#phone-nav-new[aria-current]'), 'New is not marked on the list')
    }).pipe(Effect.scoped),
  )

  it.effect('leaves today’s bar as it is on a new page', () =>
    Effect.gen(function* () {
      const { element, root } = yield* bootPhone('local')
      root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: '' } }) }))
      yield* appeared(element, '#thread-view')
      assert.isNull(element.querySelector('#phone-nav[data-new-page]'), 'the bar still steps aside for the keyboard')
    }).pipe(Effect.scoped),
  )
})

/** happy-dom's window is desktop-wide: the layout's breakpoint query keeps the shell on its phone while Settings loads. */
const onPhone = Effect.acquireRelease(
  Effect.sync(() => {
    const original = globalThis.matchMedia
    const phone = (query: string) => ({
      matches: query === '(max-width: 767px)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    })
    Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: phone })
    return original
  }),
  original => Effect.sync(() => Object.defineProperty(globalThis, 'matchMedia', { configurable: true, writable: true, value: original })),
)

describe('the floating New', () => {
  it.effect('floats over a view and stays off Settings, whose fields and buttons it would cover', () =>
    Effect.gen(function* () {
      yield* onPhone
      const { element, root, model } = yield* bootPhone('local')
      root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'notification-inbox', params: {} }) }))
      yield* appeared(element, '#phone-nav #phone-nav-new')
      root.send(ShellMessage.OpenedSettings())
      yield* untilDrawn(element, () => element.querySelector('#phone-nav') !== null && element.querySelector('#phone-nav-new') === null)
      assert.isTrue(model().panels.phone, 'still on the phone')
      assert.isNotNull(element.querySelector('#phone-nav-search'), 'the bar keeps its places')
    }).pipe(Effect.scoped),
  )
})
