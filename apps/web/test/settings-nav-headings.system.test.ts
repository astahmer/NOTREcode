import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, openSettings, platform, seeAttached, type Viewport } from '@notrecode/web-testing'

/**
 * Settings' section list (`QA web 2026-12-01`, finding 8): a group heading is `aria-hidden` decoration over the rows, so
 * the only thing that makes it read as a heading is its shape. It differed from a row by `fg-subtle` and `xs` alone, and
 * the first row of the next group sat 4 px under the heading of the previous one: the list read as one flat column, and
 * a person could not tell "Agents & models" from the section under it.
 *
 * The check is what a person sees, not a class name. Since fa6801be4 rebuilt Settings like DSH's settings shell, a
 * heading is DSH's: sentence case (computed `text-transform` is `none`), medium weight (`font-weight` 500), muted and
 * no larger than the rows it names (its `color` and `font-size` against the row under it), and the space above a group is
 * wider than the gap between the rows inside it.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The heading a person reads as a title, and the room above it: the previous group's last row is the neighbour. */
interface Heading {
  /** `getComputedStyle(h3).textTransform`: `none`, DSH's sentence-case heading. */
  readonly transform: string
  /** `getComputedStyle(h3).fontWeight`: `500`, DSH's medium heading. */
  readonly weight: string
  /** The heading's `color` and the first row's under it: muted against the row's own. */
  readonly color: string
  readonly rowColor: string
  /** The heading's `font-size` and the first row's under it, in px: the heading is no larger (`sm` over `md` rows, both 13 px on a wide screen). */
  readonly size: number
  readonly rowSize: number
  /** Pixels between the bottom of the previous group's last row and the top of this heading. */
  readonly gapAbove: number
}

const heading = (page: Page, title: string) =>
  Effect.promise(() =>
    page.evaluate((group: string) => {
      const own = document.querySelector(`[data-settings-group="${group}"]`)
      if (own === null) return null
      const drawn = own.querySelector('h3')
      if (drawn === null) return null
      const previous = own.previousElementSibling
      if (previous === null) return null
      const rows = previous.querySelectorAll('[role="tab"]')
      const last = rows[rows.length - 1]
      if (last === undefined) return null
      const row = own.querySelector('[role="tab"]')
      if (row === null) return null
      const style = getComputedStyle(drawn)
      const rowStyle = getComputedStyle(row)
      const measured: Heading = {
        transform: style.textTransform,
        weight: style.fontWeight,
        color: style.color,
        rowColor: rowStyle.color,
        size: Number.parseFloat(style.fontSize),
        rowSize: Number.parseFloat(rowStyle.fontSize),
        gapAbove: drawn.getBoundingClientRect().top - last.getBoundingClientRect().bottom,
      }
      return measured
    }, title),
  )

/** The origin switch's rows against the Filter sections field below it: none of its wrapped rows may run under the field. */
const switchClear = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const group = document.querySelector('[role="group"][aria-label="Which sections"]')
      const filter = document.querySelector('#settings-sections-filter')
      if (group === null || filter === null) return null
      const rows = [...group.querySelectorAll('[data-settings-origin-filter]')]
      const filterTop = filter.getBoundingClientRect().top
      return {
        groupBottom: group.getBoundingClientRect().bottom,
        rowsBottom: Math.max(...rows.map(row => row.getBoundingClientRect().bottom)),
        filterTop,
      }
    }),
  )

describe('Settings’ nav group headings', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of viewports)
      it.effect(
        `stands a group heading apart from the rows above it at ${viewport.width}px`,
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors } = yield* openSession('[]')
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* seeAttached(page, '[data-settings-group="Agents & models"] h3')

            const agents = yield* heading(page, 'Agents & models')
            assert.isNotNull(agents, 'the Agents & models group draws a heading under the General group’s rows')
            if (agents === null) return

            // DSH's heading (fa6801be4, `groupTitle` in `plugins/config/src/ui/settings-sections-component.ts`): sentence case, medium, muted, sm.
            assert.strictEqual(agents.transform, 'none', 'the heading reads as DSH’s: sentence case')
            assert.strictEqual(agents.weight, '500', `the heading reads as DSH’s: medium (${agents.weight})`)
            assert.notStrictEqual(agents.color, agents.rowColor, `the heading is muted against its rows (${agents.color} on rows of ${agents.rowColor})`)
            assert.isAtMost(agents.size, agents.rowSize, `the heading is no larger than its rows (${agents.size}px against ${agents.rowSize}px)`)
            assert.isAtLeast(agents.gapAbove, 12, `a group starts at least 12 px under the previous group’s last row (${agents.gapAbove}px)`)

            const cleared = yield* switchClear(page)
            if (cleared !== null) {
              assert.isAtMost(
                cleared.groupBottom,
                cleared.filterTop + 1,
                `the origin switch keeps the height its wrapped rows need before the filter field (${cleared.groupBottom}px against ${cleared.filterTop}px)`,
              )
              assert.isAtMost(
                cleared.rowsBottom,
                cleared.filterTop + 1,
                `no All / NOTREcode / Plugins row runs under the Filter sections field (${cleared.rowsBottom}px against ${cleared.filterTop}px)`,
              )
            }

            yield* paths.shoot(page, `settings-nav-${viewport.name}.png`)
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        // Boots the dev server (Vite + the runtime) and Chromium, then opens the Settings dialog.
        120_000,
      )
  })
})
