import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path } from 'effect'
import { sceneCapture, shootInto } from '@notrecode/web-plugin/testing'

const { captureLink, captureViewport, sceneClock, serveSandbox } = sceneCapture

/**
 * The cache hit card of the Usage page (one line per model) and the health warning of a model whose hit fell, in Chromium
 * at 1280 and 390 px. The scenes are `usage-cache-card*` and `health-cache-alert*`, with invented figures and names.
 * `NOTRECODE_SCREENSHOTS=1` writes the four pictures to `plugins/usage/artifacts/usage-panel/`.
 */

const shown = [
  { scene: 'usage-cache-card', viewport: '1280', file: 'desktop-07-cache-card.png', area: '#usage-cache' },
  { scene: 'usage-cache-card-phone', viewport: '390', file: 'phone-07-cache-card.png', area: '#usage-cache' },
  { scene: 'health-cache-alert', viewport: '1280', file: 'desktop-08-cache-warning.png', area: '#scene-frame' },
  { scene: 'health-cache-alert-phone', viewport: '390', file: 'phone-08-cache-warning.png', area: '#scene-frame' },
] as const

interface Seen {
  /** The legend items of the card: one per model, the chart's own way of telling the lines apart. */
  readonly lines: number
  /** The warning names the model whose hit fell, in the scene's text. */
  readonly warned: boolean
  /** The card says in words where its scale starts: the owner wants the labels alone to say it. */
  readonly scaleSentence: boolean
  /** Each round label's `top`, in label order: where the label sits on the plot. */
  readonly ticks: ReadonlyArray<string>
  /** Each grid line's `top`, in line order: a line at each label's height, behind the data. */
  readonly gridLines: ReadonlyArray<string>
}

/** The inline `top` of every element the selector finds, in document order. */
const tops = (page: Page, selector: string): Promise<ReadonlyArray<string>> =>
  page.locator(selector).evaluateAll(elements => elements.map(element => (element instanceof HTMLElement ? element.style.top : '')))

const seenOf = (page: Page, area: string): Effect.Effect<Seen> =>
  Effect.promise(async () => ({
    lines: await page.locator(`${area} [data-part="chart-legend"] > li`).count(),
    warned: (await page.locator('#scene-frame').innerText()).includes('The cache hit of example-ai/atlas-1 fell'),
    scaleSentence: (await page.locator(area).innerText()).includes('scale starts'),
    ticks: await tops(page, `${area} [data-part="chart-ticks"] > span`),
    gridLines: await tops(page, `${area} [data-part="chart-grid"]`),
  }))

/** The scale of the card's scene: a floor of 75, so the labels are 75 to 100 in steps of five, at these heights from the top. */
const cardTops = ['100%', '80%', '60%', '40%', '20%', '0%']

describe('web: the cache hit card and its warning', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'draws one line per model on the card, and names the fallen model in the warning, at 1280 and 390',
      () =>
        Effect.gen(function* () {
          const sandbox = yield* serveSandbox()
          const path = yield* Path.Path
          // The picture writer keeps the machine-name refusal of every committed picture; the folder is this plugin's.
          const shoot = shootInto({ directory: path.join(import.meta.dirname, '..', 'artifacts', 'usage-panel') })
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          // Every scene is measured before the one assertion, so a failure names all of them.
          const found: Record<string, Seen> = {}
          const wanted: Record<string, Seen> = {}
          for (const card of shown) {
            const page = yield* Effect.promise(async () => {
              const opened = await browser.newPage({ viewport: captureViewport(card.viewport), reducedMotion: 'reduce', colorScheme: 'dark' })
              await opened.clock.setFixedTime(sceneClock)
              await opened.goto(`${sandbox.url}${captureLink(card.scene, card.viewport)}`)
              const drawn = opened.locator('#scene-frame[data-scene-mount="mounted"], #scene-refusal')
              await drawn.waitFor({ state: 'attached' })
              if ((await drawn.getAttribute('id')) === 'scene-refusal') throw new Error(await drawn.innerText())
              return opened
            })
            found[card.scene] = yield* seenOf(page, card.area)
            wanted[card.scene] =
              card.area === '#usage-cache'
                ? { lines: 3, warned: false, scaleSentence: false, ticks: cardTops, gridLines: cardTops }
                : { lines: 0, warned: true, scaleSentence: false, ticks: [], gridLines: [] }
            yield* shoot(page, card.file, card.area)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(found, wanted)
        }).pipe(Effect.scoped),
      // Justified: one build of the scene viewer and a real browser over four pages.
      90_000,
    )
  })
})
