// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it, vi } from '@effect/vitest'
import { Effect } from 'effect'
import { TipsHost } from '../src/web/shell/tips-host.ts'

/**
 * The page's one tooltip, on a pointer that leaves before the tip's wait is over (2026-12-26, queue-send-all): the wait
 * must end with the hover, or the tip opens over a control nobody points at and stays there.
 */

// happy-dom has no Popover API: the words the bubble got say whether it opened.
if (typeof HTMLElement.prototype.showPopover !== 'function') {
  Object.defineProperties(HTMLElement.prototype, {
    showPopover: { configurable: true, value: () => undefined },
    hidePopover: { configurable: true, value: () => undefined },
  })
}

/** Longer than the wait before a first tip (650 ms). */
const pastTheWait = 1_000

const page = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => {
      document.body.innerHTML = '<div id="tips"></div><button id="edit" data-tip="Edit in the composer">E</button><p id="plain">Text</p>'
      const found = document.getElementById('tips')
      if (found === null) throw new TypeError('the page has no place for the tips')
      return found
    }),
    () => Effect.sync(() => document.body.replaceChildren()),
  )
  yield* BrowserHost.mountEffect(TipsHost, {}, root, { head: false })
  yield* Effect.promise(() => vi.waitFor(() => assert.isNotNull(document.querySelector('[data-shell-tip]'))))
  yield* Effect.acquireRelease(
    Effect.sync(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })),
    () => Effect.sync(() => vi.useRealTimers()),
  )
  const over = (id: string) => document.getElementById(id)?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
  const said = () => document.querySelector('[data-shell-tip]')?.textContent

  return { over, said }
})

describe('web: a tip whose control the pointer left', () => {
  it.effect('opens for a pointer that rests on its control', () =>
    Effect.gen(function* () {
      const { over, said } = yield* page
      over('edit')
      assert.strictEqual(said(), '', 'not before its wait is over')
      vi.advanceTimersByTime(pastTheWait)
      assert.strictEqual(said(), 'Edit in the composer')
    }),
  )

  it.effect('never opens once the pointer is over something without a tip', () =>
    Effect.gen(function* () {
      const { over, said } = yield* page
      over('edit')
      over('plain')
      vi.advanceTimersByTime(pastTheWait)
      assert.strictEqual(said(), '')
    }),
  )
})
