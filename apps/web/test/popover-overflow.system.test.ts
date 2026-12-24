import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, pickFolded, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * A popover anchored above the composer never pans a phone's page sideways while it opens (the lander's redesign walk,
 * phone-dark, 2026-12-06: "page is 708px wide" right after the context ring's sheet attached). The kit places the
 * positioner once before the popup has its width, so for one frame an `"absolute"` portal at the document's origin
 * reached past the 390 px page; `"fixed"` keeps that frame out of the page's scroll width. Every animation frame from the
 * press until the popup settles is sampled, with the CPU slowed so the frames are many and the check cannot pass by luck.
 */

/** The scratch plugin that gives every model call a known time, as the dev entry loads it: a module path, not an import. */
const knownSpeed = `${import.meta.dirname}/fixtures/known-speed.ts`

const phone = { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark' } as const

/** The widest the page could be panned on any frame until `widest` reads it, kept on the root's dataset. */
const sampleWidths = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const root = document.documentElement
      root.dataset['widest'] = '0'
      root.dataset['frames'] = '0'
      delete root.dataset['sampled']
      const tick = () => {
        root.dataset['widest'] = String(Math.max(Number(root.dataset['widest']), document.scrollingElement?.scrollWidth ?? 0))
        root.dataset['frames'] = String(Number(root.dataset['frames']) + 1)
        if (root.dataset['sampled'] === undefined) requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }),
  )

const widest = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const root = document.documentElement
      root.dataset['sampled'] = ''
      return { widest: Number(root.dataset['widest']), frames: Number(root.dataset['frames']) }
    }),
  )

/** The popup inside the page and drawn: the kit's last placement landed. */
const settled = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      target => {
        const box = document.querySelector(target)?.getBoundingClientRect()
        return box !== undefined && box.width > 0 && box.left >= 0 && box.right <= window.innerWidth
      },
      selector,
      { timeout: 15_000 },
    ),
  )

describe("a phone's composer popovers", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'open without ever making the page wider than the phone',
      () =>
        Effect.gen(function* () {
          const { open: openPage, pageErrors } = yield* openSession(
            JSON.stringify([{ text: ['Here is a helper.'], usage: { inputTokens: 2_400, outputTokens: 300 } }]),
          )
          const page = yield* openPage(phone)
          yield* fill(page, '#message-draft', 'Write a helper')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Here is a helper.')
          const cdp = yield* Effect.promise(() => page.context().newCDPSession(page))
          yield* Effect.promise(() => cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 }))
          const tokens = '[data-meter="tokens"]:visible'
          for (const { name, popup, open } of [
            { name: 'context', popup: '[id$="context-sheet"]', open: pickFolded(page, 'page:context') },
            {
              name: 'tokens',
              popup: '[data-meter-popover="tokens"]',
              open: Effect.gen(function* () {
                yield* pickFolded(page, 'page:usage')
                yield* seeAttached(page, tokens)
                yield* Effect.promise(() => page.locator(tokens).first().click())
              }),
            },
          ]) {
            yield* sampleWidths(page)
            yield* open
            yield* seeAttached(page, popup)
            yield* settled(page, popup)
            const seen = yield* widest(page)
            assert.isAbove(seen.frames, 1, `${name}: frames were sampled`)
            assert.isAtMost(seen.widest, phone.width, `${name}: the page never pans sideways while its popover opens (${seen.widest} px)`)
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => page.locator(popup).waitFor({ state: 'detached', timeout: 10_000 }))
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev server boot, Chromium, one scripted turn, and two popovers opened with the CPU slowed 4×.
      120_000,
    )
  })

  // Owner 2026-12-06: the meter line's popovers floated up and left over the composer, detached from what opened them.
  // Each opens upward from its own chip, starting at the chip's edge, and stays inside the page.
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'each meter popover opens above its own chip, aligned to its edge and inside the page, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const viewports: ReadonlyArray<Viewport> = [
            { name: 'desktop', width: 1280, height: 800 },
            { name: 'phone', width: 390, height: 844, touch: true },
          ]
          const { open, paths, pageErrors } = yield* openSession(
            JSON.stringify([1, 2].map(() => ({ text: ['Here is a helper.'], usage: { inputTokens: 2_400, outputTokens: 300 } }))),
            { env: { NOTRECODE_WEB_PLUGINS: knownSpeed } },
          )
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* fill(page, '#message-draft', `Write a helper at ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Here is a helper.')
            if (viewport.name === 'phone') yield* pickFolded(page, 'page:usage')
            // 300 tokens in the four seconds the fixture gives every call.
            yield* seeText(page, '[data-meter="stats"]:visible', '75 tok/s')
            // The line by itself: a phone blurs the page behind an open popover.
            yield* paths.shoot(page, `thread-meter/${viewport.name}-line.png`)
            for (const popover of ['stats', 'tokens'] as const) {
              const trigger = `[data-meter="${popover}"]:visible`
              const popup = `[data-meter-popover="${popover}"]`
              yield* seeAttached(page, trigger)
              yield* Effect.promise(() => page.locator(trigger).first().click())
              yield* settled(page, popup)
              // The same four seconds the speed divides by, not the 24 s the call took with its tools.
              if (popover === 'stats') yield* seeText(page, popup, 'LLM time4s')
              // The kit places the popup again once it has its size: wait for that placement, then read it.
              yield* Effect.promise(() =>
                page
                  .waitForFunction(
                    ({ trigger, popup }) => {
                      const chip = [...document.querySelectorAll(trigger)].find(node => node.getBoundingClientRect().width > 0)
                      const sheet = document.querySelector(popup)?.getBoundingClientRect()
                      return chip !== undefined && sheet !== undefined && sheet.bottom <= chip.getBoundingClientRect().top
                    },
                    { trigger: trigger.replace(':visible', ''), popup },
                    { timeout: 10_000 },
                  )
                  .catch(() => undefined),
              )
              const boxes = yield* Effect.promise(() =>
                page.evaluate(
                  ({ trigger, popup }) => {
                    const chip = [...document.querySelectorAll(trigger.replace(':visible', ''))].find(node => node.getBoundingClientRect().width > 0)
                    const sheet = document.querySelector(popup)
                    const a = chip?.getBoundingClientRect()
                    const b = sheet?.getBoundingClientRect()
                    return a === undefined || b === undefined
                      ? null
                      : {
                          chipLeft: a.left,
                          chipRight: a.right,
                          chipTop: a.top,
                          left: b.left,
                          right: b.right,
                          bottom: b.bottom,
                          top: b.top,
                          width: window.innerWidth,
                        }
                  },
                  { trigger, popup },
                ),
              )
              assert.isNotNull(boxes, `${viewport.name} ${popover}: the chip and its popover are drawn`)
              if (boxes === null) continue
              assert.isAtMost(boxes.bottom, boxes.chipTop, `${viewport.name} ${popover}: it opens above its chip`)
              assert.isAtMost(boxes.chipTop - boxes.bottom, 16, `${viewport.name} ${popover}: it sits on its chip, not detached above it`)
              assert.isAtLeast(boxes.top, 0, `${viewport.name} ${popover}: inside the page`)
              assert.isAtLeast(boxes.left, 0, `${viewport.name} ${popover}: inside the page`)
              assert.isAtMost(boxes.right, boxes.width, `${viewport.name} ${popover}: inside the page`)
              // At one of its chip's edges (its start, or its end once the page's edge would cut it), or held 12 px inside the
              // page when neither edge fits, as on a phone.
              assert.isTrue(
                Math.abs(boxes.left - boxes.chipLeft) <= 1 ||
                  Math.abs(boxes.right - boxes.chipRight) <= 1 ||
                  Math.abs(boxes.left - 12) <= 1 ||
                  Math.abs(boxes.right - (boxes.width - 12)) <= 1,
                `${viewport.name} ${popover}: aligned to an edge of its chip (${JSON.stringify(boxes)})`,
              )
              yield* paths.shoot(page, `thread-meter/${viewport.name}-${popover}.png`)
              yield* press(page, trigger.replace(':visible', ''), 'Escape')
            }
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev server boot, Chromium at two sizes, two scripted turns and four popovers.
      120_000,
    )
  })
})
