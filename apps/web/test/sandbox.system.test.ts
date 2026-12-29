import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Link } from '../sandbox/model.ts'
import { sandboxIndex, serveSandbox } from '../sandbox/serve.ts'

/**
 * The viewer in a real browser (`plans/sandbox.md` §5B): the page `pnpm run sandbox` serves, driven where a person and a
 * capture runner drive it. It lists every declared scene, opens one from its deep link, draws the scene's real island with
 * the fake kernel (the page holds no socket), and says what is wrong in the scene's own card when it cannot draw one — a
 * moved scene id, a fixture that drifted — instead of a blank page.
 *
 * The server builds the viewer once for the whole file, with the browser's own cache; each case opens its own page, so one
 * case's link never leaks into the next. Reduced motion settles every transition at once, as the capture runner's do.
 */

const wide = { width: 1280, height: 800 } as const
const healthScenes = [
  'health-cache-alert',
  'health-cache-alert-phone',
  'health-empty',
  'health-loading',
  'health-error',
  'health-populated',
  'health-populated-doctor',
  'health-many',
  'health-phone',
]

/** Opens a page on a viewer URL and returns it with the page errors it reported. */
const openPage = (browser: Awaited<ReturnType<typeof chromium.launch>>, url: string, viewport: { readonly width: number; readonly height: number } = wide) =>
  Effect.promise(async () => {
    const errors: Array<string> = []
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce', colorScheme: 'light' })
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(url)
    return { page, errors }
  })

/** The id of the scene the page draws, once its frame exists. */
const drawnScene = (page: Page) =>
  Effect.promise(async () => {
    const frame = page.locator('#scene-frame')
    await frame.waitFor({ state: 'attached', timeout: 0 })
    return (await frame.getAttribute('data-scene')) ?? ''
  })

/** The scenes the list marks current: what a link selected. */
const marked = (page: Page) =>
  Effect.promise(() => page.locator('[data-scene-id][aria-current="true"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-scene-id') ?? '')))

const close = (page: Page) => Effect.promise(() => page.close())

describe('the scene viewer in the browser', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'lists every Health scene, opens one from its deep link, and selects one from the list',
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          const index = yield* sandboxIndex()
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          const { page, errors } = yield* Effect.acquireRelease(Effect.flatMap(openPage(browser, `${pages.url}/`), Effect.succeed), ({ page }) => close(page))

          const listed = yield* Effect.promise(() =>
            page.locator('[data-scene-id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-scene-id') ?? '')),
          )
          assert.deepStrictEqual(
            listed.toSorted(),
            index.flatMap(entry => entry.scenes.scenes.map(scene => scene.id)).toSorted(),
            'the viewer lists exactly the scenes discovery found',
          )
          assert.deepStrictEqual(listed.filter(id => id.startsWith('health-')).toSorted(), healthScenes.toSorted())

          // The default link opens the first listed scene, marked in the list: whichever plugin's scene sorts first.
          const first = index[0]?.scenes.scenes[0]?.id ?? ''
          assert.strictEqual(yield* drawnScene(page), first)
          assert.deepStrictEqual(yield* marked(page), [first])

          // A deep link opens the scene it names, at the viewport and scheme it carries.
          yield* Effect.promise(() => page.goto(`${pages.url}${Link.deepLink({ scene: 'health-loading', viewport: '390', scheme: 'dark' })}`))
          assert.strictEqual(yield* drawnScene(page), 'health-loading')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#scene-frame').getAttribute('data-viewport')), '390')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => document.documentElement.dataset['scheme'])), 'dark')
          assert.deepStrictEqual(yield* marked(page), ['health-loading'])

          // A list row is a link too: one click moves the page to its scene, and the list marks that row current.
          yield* Effect.promise(() => page.locator('[data-scene-id="health-populated"]').click())
          assert.include(page.url(), 'scene=health-populated')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#scene-title').innerText()), 'Background failures, one of them recovered')
          assert.deepStrictEqual(errors, [])
        }),
      120_000,
    )

    it.effect(
      "draws the scene's real island from the fake kernel: the populated scene lists both background failures",
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          const { page } = yield* Effect.acquireRelease(
            Effect.flatMap(openPage(browser, `${pages.url}${Link.deepLink({ scene: 'health-populated', viewport: '1280', scheme: 'light' })}`), Effect.succeed),
            ({ page }) => close(page),
          )
          yield* Effect.promise(() => page.locator('#scene-frame #health-list').waitFor({ timeout: 10_000 }))
          const text = yield* Effect.promise(() => page.locator('#scene-frame').innerText())
          assert.include(text, 'usage.record')
          assert.include(text, 'The usage write failed')
          assert.include(text, 'inbox.observer')
          assert.include(text, 'Run doctor')
          // The scene's caption sits above its frame and the frame takes the stage's width: a long caption once stood beside
          // the frame and squeezed it into a one-word column at 1280 (the Reviews scene drew a path one letter per line).
          const boxes = yield* Effect.promise(() =>
            page.evaluate(() => {
              const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() ?? new DOMRect()
              return { header: box('#scene-header'), frame: box('#scene-frame'), stage: box('#scene-panel') }
            }),
          )
          assert.isAtLeast(boxes.frame.top, boxes.header.bottom, 'the frame starts under the scene caption')
          assert.isAbove(boxes.frame.width, boxes.stage.width * 0.8, 'the frame spans the stage, not what the caption leaves')

          // Run doctor over twenty-seven rows (`health-many`): the report is drawn above the failure list and on screen without
          // scrolling, at a desktop and a phone width.
          for (const [width, height, name] of [
            [1280, 800, '1280'],
            [390, 844, '390'],
          ] as const) {
            const many = yield* Effect.acquireRelease(
              Effect.flatMap(
                openPage(browser, `${pages.url}${Link.deepLink({ scene: 'health-many', viewport: name, scheme: 'light' })}`, { width, height }),
                Effect.succeed,
              ),
              ({ page }) => close(page),
            )
            yield* Effect.promise(() => many.page.locator('#scene-frame [data-doctor-worst]').waitFor({ timeout: 10_000 }))
            const tops = yield* Effect.promise(() =>
              many.page.evaluate(() => ({
                report: document.querySelector('#scene-frame [data-doctor]')?.getBoundingClientRect().top ?? Infinity,
                list: document.querySelector('#scene-frame #health-list')?.getBoundingClientRect().top ?? Infinity,
              })),
            )
            assert.isBelow(tops.report, tops.list, `the report is drawn above the failure list at ${width} wide`)
            assert.isBelow(tops.report, height, `the report is on screen at ${width} wide, without scrolling`)
          }
        }),
      120_000,
    )

    it.effect(
      'a moved scene id says which id it does not know, and the list beside it still works',
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )

          const missing = yield* Effect.acquireRelease(Effect.flatMap(openPage(browser, `${pages.url}/?scene=health-gone`), Effect.succeed), ({ page }) =>
            close(page),
          )
          assert.include(yield* Effect.promise(() => missing.page.locator('#scene-missing').innerText()), 'No scene named health-gone')
          assert.isAbove(yield* Effect.promise(() => missing.page.locator('[data-scene-id]').count()), 4)

          assert.deepStrictEqual(missing.errors, [])
        }),
      120_000,
    )
  })
})
