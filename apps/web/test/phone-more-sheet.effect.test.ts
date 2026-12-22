// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { Effect } from 'effect'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, commandMessages, until, untilDrawn } from './fixtures/shell-root.ts'

/** The sheet, or null while the shell has not drawn it: a wait's predicate reads this, so it never throws. */
const sheetOrNull = (element: Element) => {
  const found = element.querySelector('#sidebar')
  return found instanceof HTMLElement ? found : null
}

const sheetOf = (element: Element) => {
  const found = sheetOrNull(element)
  assert.instanceOf(found, HTMLElement)
  if (found === null) throw new Error('no sidebar sheet')
  return found
}

/**
 * The phone's More sheet (views-and-projects VP23): `page.menu.close` is the command the project bubbles run once a project
 * is chosen in the sheet, and an opening sheet starts on its top, where the bubbles are, whatever scroll it was left on.
 */
describe('the phone More sheet', () => {
  it.live('opens at its top whatever scroll it was left on, from the chip and from the bar alike', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      yield* appeared(page.element, '#sidebar')
      sheetOf(page.element)

      // The bar's More (`ToggledSidebar`) and the chip's `page.menu.toggle` are the one message.
      assert.deepStrictEqual(
        commandMessages('menu.toggle').map(message => message._tag),
        ['ToggledSidebar'],
      )
      for (const _ of [1, 2]) {
        page.root.send(ShellMessage.ToggledSidebar())
        yield* until(page.element, () => page.element.querySelector('[data-sidebar="open"]') !== null)
        sheetOf(page.element).scrollTop = 480
        page.root.send(ShellMessage.ClosedSidebar())
        yield* until(page.element, () => page.element.querySelector('[data-sidebar="closed"]') !== null)
        sheetOf(page.element).scrollTop = 480
        page.root.send(ShellMessage.ToggledSidebar())
        yield* until(page.element, () => page.element.querySelector('[data-sidebar="open"]') !== null)
        // The sheet's scroll is put back by an update command, which runs after the frame the observer saw, and a
        // `scrollTop` write is not a DOM mutation: this waits on the drawn state instead (no clock, no longer budget).
        yield* untilDrawn(page.element, () => sheetOrNull(page.element)?.scrollTop === 0)
        assert.strictEqual(sheetOf(page.element).scrollTop, 0, 'reopened on its top')
        page.root.send(ShellMessage.ClosedSidebar())
        yield* until(page.element, () => page.element.querySelector('[data-sidebar="closed"]') !== null)
      }
    }).pipe(Effect.scoped),
  )

  it.live('page.menu.close shuts an open sheet and does nothing to a shut one', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      page.root.send(ShellMessage.ToggledSidebar())
      yield* until(page.element, () => page.element.querySelector('[data-sidebar="open"]') !== null)
      for (const message of commandMessages('menu.close', page.model())) page.root.send(message)
      yield* until(page.element, () => page.element.querySelector('[data-sidebar="closed"]') !== null)
      for (const message of commandMessages('menu.close', page.model())) page.root.send(message)
      assert.isFalse(page.model().sidebarOpen, 'still shut')
    }).pipe(Effect.scoped),
  )
})
