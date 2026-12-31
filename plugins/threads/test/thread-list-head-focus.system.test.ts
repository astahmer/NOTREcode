import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { openSession, platform } from '@notrecode/web-plugin/testing'

/**
 * The thread list's head sits at the very top of the list's scroller, which clips what passes its edge: a focus frame
 * drawn outside a head button lost its top there (work item yan6w0j1, seen at a 224 px sidebar). Every head button the
 * keyboard reaches shows its whole frame: the frame's box stays inside every box that clips it.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `thread-list-head-focus/desktop-title-focused.png`.
 */

/** The ids of the head's buttons, in the order the keyboard reaches them. */
const headButtons = ['thread-filters', 'thread-layout-toggle']

describe('the thread list’s head, by keyboard', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws the whole focus frame of each head button the keyboard reaches',
      () =>
        Effect.gen(function* () {
          const { open, paths } = yield* openSession('[]')
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })
          yield* Effect.promise(() => page.locator('#thread-list').waitFor({ timeout: 30_000 }))
          const cut: Array<string> = []
          const reached = new Set<string>()
          for (let step = 0; step < 120 && reached.size < headButtons.length; step++) {
            yield* Effect.promise(() => page.keyboard.press('Tab'))
            const found = yield* Effect.promise(() =>
              page.evaluate(ids => {
                const button = document.activeElement
                if (!(button instanceof HTMLElement) || !ids.includes(button.id) || !button.matches(':focus-visible')) return null
                const style = getComputedStyle(button)
                const reach = Number.parseFloat(style.outlineOffset) + Number.parseFloat(style.outlineWidth)
                const box = button.getBoundingClientRect()
                const frame = { top: box.top - reach, bottom: box.bottom + reach, left: box.left - reach, right: box.right + reach }
                const clips: Array<string> = []
                for (let el = button.parentElement; el !== null; el = el.parentElement) {
                  const clip = getComputedStyle(el)
                  if (clip.overflowX === 'visible' && clip.overflowY === 'visible') continue
                  const edge = el.getBoundingClientRect()
                  const sides = [
                    frame.top < edge.top + el.clientTop - 0.5 && 'top',
                    frame.bottom > edge.top + el.clientTop + el.clientHeight + 0.5 && 'bottom',
                    frame.left < edge.left + el.clientLeft - 0.5 && 'left',
                    frame.right > edge.left + el.clientLeft + el.clientWidth + 0.5 && 'right',
                  ].filter(side => side !== false)
                  if (sides.length > 0) clips.push(`${el.id || el.tagName.toLowerCase()} cuts its ${sides.join(', ')}`)
                }
                return { id: button.id, clips }
              }, headButtons),
            )
            if (found === null) continue
            reached.add(found.id)
            if (found.id === 'thread-filters') yield* paths.shoot(page, 'thread-list-head-focus/desktop-title-focused.png', '#thread-list')
            cut.push(...found.clips.map(clip => `${found.id}: ${clip}`))
          }
          assert.deepStrictEqual([...reached].sort(), [...headButtons].sort(), 'Tab reaches every head button')
          assert.deepStrictEqual(cut, [], 'no box clips a head button’s focus frame')
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
