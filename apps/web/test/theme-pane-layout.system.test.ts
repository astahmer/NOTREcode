import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * A theme with a decoration (Ember, Aurora, Koi Pond, Dracula…) lays a reading sheet under the conversation's column
 * (`base.css`), and that sheet must not change the column itself: a long thread keeps the height, width and wheel
 * scrolling it has under the plain light theme. The sheet once set `min-height: 100%` on the column, which in the
 * `column-reverse` scroller let it shrink to the pane: the turns spilled over the top, out of reach of the wheel.
 * Screenshots: `apps/web/artifacts/themes/` (`NOTRECODE_SCREENSHOTS=1`).
 */

// Dark: Dracula draws its picture only in its dark half, and Ember and Aurora are dark-only.
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'dark' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }
const transcript = Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1}. A long reply under a theme.`).join('\n\n')
const scroller = '[data-thread-panel] [data-part="thread-scroll"]:visible'
const themes = ['ember', 'aurora', 'koi-pond', 'dracula'] as const

/** The column's box and whether the wheel moves the conversation. */
const measure = (page: Page) =>
  Effect.promise(async () => {
    const scroll = page.locator(scroller).first()
    await scroll.evaluate(element => {
      element.scrollTop = 0
    })
    // A repaint may still be laying the column out: read it once its height held for five frames.
    await scroll.evaluate(
      element =>
        new Promise<void>(resolve => {
          let last = -1
          let held = 0
          const tick = () => {
            const height = element.firstElementChild?.getBoundingClientRect().height ?? 0
            held = height === last ? held + 1 : 0
            last = height
            if (held >= 5) resolve()
            else requestAnimationFrame(tick)
          }
          tick()
        }),
    )
    const box = await scroll.evaluate(element => {
      const column = element.firstElementChild?.getBoundingClientRect()
      return { overflow: element.scrollHeight - element.clientHeight, height: Math.round(column?.height ?? 0), width: Math.round(column?.width ?? 0) }
    })
    const area = await scroll.boundingBox()
    if (area === null) throw new Error('The conversation has no box')
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2)
    await page.mouse.wheel(0, -600)
    await page.waitForFunction(selector => (document.querySelector(selector.replace(':visible', ''))?.scrollTop ?? 0) < 0, scroller).catch(() => undefined)
    const scrolled = await scroll.evaluate(element => element.scrollTop)
    return { ...box, scrolled }
  })

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** Picks a theme the way a person does, from the palette's Change theme…; `default` is the plain one, undecorated. */
const paint = (page: Page, name: string) =>
  Effect.promise(async () => {
    await page.keyboard.press(`${modKey}+k`)
    await page.locator('#palette-input').fill('theme')
    await page.locator('[data-value="action:theme.choose:page:pick"]').click({ timeout: 20_000 })
    await page.locator(`[data-value="action:theme.choose:${name === 'default' ? name : `theme:${name}`}"]`).click({ timeout: 20_000 })
    await page.locator('#palette-input').waitFor({ state: 'detached', timeout: 10_000 })
    await page.waitForFunction(id => document.documentElement.dataset['theme'] === (id === 'default' ? undefined : id), name)
    await page.waitForSelector('html[data-decorated]', { state: name === 'default' ? 'detached' : 'attached' })
  })

const sendLong = (page: Page, title: string) =>
  Effect.promise(async () => {
    const composer = page.locator('[data-thread-panel] notre-composer-editor:visible').first()
    await composer.fill(title)
    await composer.press('Enter')
    await page.getByText('Paragraph 60. A long reply under a theme.', { exact: true }).filter({ visible: true }).first().waitFor()
  })

describe('web: a decorated theme keeps the conversation pane', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'gives a long thread the same column and wheel scrolling under every animated theme as under the plain one',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify([{ text: [transcript] }, { text: [transcript] }]))
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/themes`, { recursive: true })
          for (const [viewport, title] of [
            [desktop, 'Desktop long thread'],
            [phone, 'Phone long thread'],
          ] as const) {
            const page = yield* open(viewport)
            yield* sendLong(page, title)
            // A fresh page paints the plain theme: no decoration, the baseline every theme is held to.
            yield* Effect.promise(() =>
              page.waitForFunction(
                () => document.documentElement.dataset['theme'] === undefined && document.documentElement.dataset['decorated'] === undefined,
              ),
            )
            const light = yield* measure(page)
            assert.isAbove(light.overflow, 400, `${viewport.name}: the light thread overflows its pane`)
            assert.isBelow(light.scrolled, -100, `${viewport.name}: the wheel scrolls the light thread`)
            for (const theme of themes) {
              yield* paint(page, theme)
              const themed = yield* measure(page)
              assert.isAtMost(Math.abs(themed.height - light.height), 2, `${viewport.name} ${theme}: the column keeps its height`)
              assert.strictEqual(themed.width, light.width, `${viewport.name} ${theme}: the column keeps its width`)
              assert.isAbove(themed.overflow, 400, `${viewport.name} ${theme}: the thread still overflows its pane`)
              assert.isBelow(themed.scrolled, -100, `${viewport.name} ${theme}: the wheel scrolls the thread`)
              if (theme === 'ember' || theme === 'aurora') {
                yield* Effect.promise(() =>
                  page
                    .locator(scroller)
                    .first()
                    .evaluate(element => (element.scrollTop = -400)),
                )
                yield* Effect.promise(() => page.mouse.move(0, 0))
                yield* paths.shoot(page, `themes/themes-${viewport.name}-05-${theme}-long-thread.png`)
              }
            }
            // The choice is the installation's: the next viewport starts from the plain theme again.
            yield* paint(page, 'default')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // One dev process and one Chromium; every wait is a DOM signal, so this only bounds a hang.
      180_000,
    )
  })
})
