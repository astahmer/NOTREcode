import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { sceneCapture, shootInto } from '@notrecode/web-plugin/testing'

const { captureLink, captureViewport, sceneClock, serveSandbox } = sceneCapture

/**
 * Quota's Forecast view in Chromium on the `usage-forecast` scene. Only a browser's layout shows
 * a chart with no width, a figure past the pane's edge or a target too small for a finger. `NOTRECODE_SCREENSHOTS=1`
 * writes the view at both widths to `plugins/usage/artifacts/usage-panel/*-07-*`.
 */

/** What of a view a person cannot see or press. */
const unreachable = (page: Page): Effect.Effect<ReadonlyArray<string>> =>
  Effect.promise(() =>
    page.locator('#usage-quota-forecast').evaluate(element => {
      const edge = element.getBoundingClientRect().right
      const found: Array<string> = []
      // What a closed row holds is not on screen yet.
      const folded = (part: Element) => part.closest('details:not([open])') !== null && part.closest('summary') === null
      for (const part of element.querySelectorAll('[role="img"]')) {
        if (folded(part)) continue
        const box = part.getBoundingClientRect()
        if (box.width < 100) found.push(`chart of ${box.width} px: ${part.getAttribute('aria-label')}`)
      }
      for (const part of element.querySelectorAll('*')) {
        const box = part.getBoundingClientRect()
        if (
          !folded(part) &&
          part.closest('svg') === null &&
          part.closest('[role="img"]') === null &&
          box.width > 0 &&
          box.right > edge + 1 &&
          part.tagName !== 'SUMMARY'
        )
          found.push(`past the edge: ${part.textContent}`)
      }
      for (const row of element.querySelectorAll('summary')) {
        const { height } = row.getBoundingClientRect()
        if (height < 44) found.push(`row of ${height} px: ${row.textContent}`)
      }
      return found
    }),
  )

describe('web: the quota forecast', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'fits the forecast and an opened account at 1280 and 390, with rows a finger can press',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const shot = shootInto({ directory: path.join(import.meta.dirname, '..', 'artifacts', 'usage-panel') })
          const sandbox = yield* serveSandbox()
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          // Every screen is measured before the one assertion, so a failure names all of them.
          const found: Record<string, ReadonlyArray<string>> = {}
          const wanted: Record<string, ReadonlyArray<string>> = {}
          for (const viewport of ['1280', '390'] as const) {
            const page = yield* Effect.promise(async () => {
              const opened = await browser.newPage({
                viewport: captureViewport(viewport),
                reducedMotion: 'reduce',
                colorScheme: 'dark',
                // The scenes count their week in UTC.
                timezoneId: 'UTC',
              })
              await opened.clock.setFixedTime(sceneClock)
              await opened.goto(`${sandbox.url}${captureLink('usage-forecast', viewport)}`)
              const drawn = opened.locator('#scene-frame[data-scene-mount="mounted"], #scene-refusal')
              await drawn.waitFor({ state: 'attached' })
              if ((await drawn.getAttribute('id')) === 'scene-refusal') throw new Error(await drawn.innerText())
              // The panel alone: the viewer's list, titles and way back are not part of the screen.
              await opened.addStyleTag({
                content:
                  ':has(> #viewer-list) { display: block !important } #viewer-list, #viewer-toolbar, #scene-header, #scene-features, #scene-back { display: none !important }',
              })
              return opened
            })
            const measured = (name: string) =>
              Effect.gen(function* () {
                found[`${name} at ${viewport} px`] = yield* unreachable(page)
                wanted[`${name} at ${viewport} px`] = []
                yield* shot(page, `${viewport === '390' ? 'phone' : 'desktop'}-07-${name.toLowerCase().replaceAll(' ', '-')}.png`)
              })
            yield* measured('Forecast')
            yield* Effect.promise(() => page.locator('[data-forecast-account="claude-work"] summary').click())
            yield* measured('Forecast opened')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(found, wanted)
        }).pipe(Effect.scoped),
      // Justified: one build of the scene viewer and a real browser over four screens.
      90_000,
    )
  })
})
