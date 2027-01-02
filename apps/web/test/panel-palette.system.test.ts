import { assert, describe, it } from '@effect/vitest'
import { expect, type Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openMenu, openSession, platform, press, seeAttached, seeText, type Viewport, waitStep } from '@notrecode/web-testing'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const fixture = `${import.meta.dirname}/fixtures/panel-palette-plugin.ts`
const note = '[data-scratchpad]'
const exchangePlugin = `${import.meta.dirname}/fixtures/schema-exchange-plugin.ts`

/**
 * On the built page a module's `api.Schema` is a copy beside the page's own (`pluginModuleSchema`, src/vite-config.ts):
 * the second plugin's status item hands a class, a brand, a typed error and a refusal across, both ways, and names what
 * did not hold. `schema-copies.test.ts` compares the two copies whole.
 */
const checkSchemaExchange = (page: Page) =>
  Effect.gen(function* () {
    const item = '[data-schema-exchange]'
    yield* seeText(page, item, 'n1: 7')
    assert.strictEqual(yield* Effect.promise(() => page.locator(item).getAttribute('data-schema-exchange')), 'ok', 'what did not cross')
    yield* Effect.promise(() => page.locator(item).click())
    yield* seeText(page, item, 'n3: 9')
    const copies = yield* Effect.promise(() =>
      page.evaluate(() => performance.getEntriesByType('resource').filter(entry => /\/module-schema-[^/]+\.js$/u.test(entry.name)).length),
    )
    assert.strictEqual(copies, 1, 'the copy came as one file of its own')
  })

/**
 * The focus rings drawn inside `selector`, as one line each, leaving out the element that holds the focus: opening the
 * `⋯` overflow must not draw one anywhere else (plans/17 NF2, reported at 390 px). The preset's ring is an outline
 * (`:focus-visible` in `packages/design/src/preset.ts`); a zero-blur split shadow is the other shape a ring takes,
 * while the menu's own `popover` elevation is neither.
 */
const focusRings = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluate(root => {
      // A ring is nothing but casts: every layer of it a zero-offset, zero-blur spread. The menu's own `popover`
      // shadow carries a hairline layer beside its elevation, and an elevation is not a ring.
      const isRing = (shadow: string): boolean => {
        if (shadow === 'none') return false
        const layers = shadow.split(/,(?![^(]*\))/u).map(layer => (layer.match(/-?\d+(?:\.\d+)?px/gu) ?? []).map(Number.parseFloat))
        return layers.length > 0 && layers.every(([x, y, blur, spread]) => x === 0 && y === 0 && blur === 0 && spread !== undefined && spread > 0)
      }
      return [root, ...root.querySelectorAll('*')]
        .filter(element => element !== document.activeElement)
        .flatMap(element => {
          const style = getComputedStyle(element)
          const width = Number.parseFloat(style.outlineWidth)
          const outline =
            style.outlineStyle !== 'none' && Number.isFinite(width) && width > 0
              ? `outline ${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`
              : ''
          const ring = isRing(style.boxShadow) ? `ring ${style.boxShadow}` : ''
          const drawn = [outline, ring].filter(part => part !== '').join(', ')
          if (drawn === '') return []
          const label = element.getAttribute('aria-label') ?? element.getAttribute('data-wb-slot-item') ?? element.className
          return [`${element.tagName.toLowerCase()}[${label}]: ${drawn}`]
        })
    }),
  )

/**
 * A phone's thread header folds every item into the thread's ⋯ (`shell-layout.ts`): the bar draws none of them, and the
 * menu lists all five above the thread's own entries, in rank order, each a working island.
 */
const checkHeaderMenu = (page: Page) =>
  Effect.gen(function* () {
    const ids = '[data-wb-slot-item^="palette-proof."]'
    const chips = page.locator('[data-tab-menu-chips]')
    yield* Effect.promise(() => expect(page.locator(`header [data-wb-slot="thread.header.actions"] ${ids} button:visible`)).toHaveCount(0))
    const toggle = page.locator('[data-thread-panel] header [aria-label="Thread actions"]')
    yield* Effect.promise(() => toggle.press('Enter'))
    yield* Effect.promise(() => expect(chips.locator(`${ids} button:visible`)).toHaveCount(5))
    assert.deepStrictEqual(
      yield* Effect.promise(() =>
        chips.locator(`${ids} button:visible`).evaluateAll(nodes => nodes.map(node => node.closest('[data-wb-slot-item]')?.getAttribute('data-wb-slot-item'))),
      ),
      [1, 2, 3, 4, 5].map(rank => `palette-proof.${rank}`),
    )
    // Nothing the menu draws may answer with a ring of its own (plans/17 NF2, reported at 390 px).
    assert.deepStrictEqual(yield* focusRings(page, '[data-tab-menu-chips]'), [], 'no focus ring but on the element that holds the focus')
    const button = chips.locator('[data-wb-slot-item="palette-proof.4"] button')
    assert.strictEqual(yield* Effect.promise(() => button.getAttribute('data-scratchpad-status')), 'free')
    yield* Effect.promise(() => button.click())
    yield* Effect.promise(() => chips.locator('[data-wb-slot-item="palette-proof.4"] [data-scratchpad-status="pinned"]').waitFor({ timeout: 5_000 }))

    return { toggle }
  })

describe('web: contributed panel discovery and shell slot budgets', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens registered panels by keyboard, keeps excess header actions behind overflow and draws every status item at desktop and phone widths',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }]), {
            env: { NOTRECODE_WEB_PLUGINS: `${fixture},${exchangePlugin}` },
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-panel-palette-${name}.png`)
            // The shell focuses the Scratchpad row once it is listed, so `Enter` in the input runs it.
            const openScratchpad = (shot?: string) =>
              Effect.gen(function* () {
                yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+K'))
                yield* fill(page, '#palette-input', 'scratchpad')
                yield* Effect.promise(() =>
                  page.locator('#palette-list [data-active="true"]', { hasText: 'Open Scratchpad' }).waitFor({ state: 'visible', timeout: 5_000 }),
                )
                if (shot !== undefined) yield* shoot(shot)
                yield* press(page, '#palette-input', 'Enter')
              })
            yield* fill(page, '#message-draft', `Hello (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Done.')
            // A wide page lists its open panels as tabs; a phone draws one panel and lists the open ones on its Search screen.
            const openPanels = (title: RegExp) =>
              viewport.width < 768 ? page.locator('#search-screen [data-wb-tab-list-item]', { hasText: title }) : page.getByRole('tab', { name: title })
            /** Goes to the first open panel of that title, once `count` of them are listed. */
            const goTo = (title: RegExp, count: number) =>
              Effect.gen(function* () {
                yield* openMenu(page, viewport)
                yield* Effect.promise(() => expect(openPanels(title)).toHaveCount(count))
                if (viewport.width < 768) yield* Effect.promise(() => page.locator('#search-screen [data-wb-open-fold]:not([open]) > summary').click())
                yield* Effect.promise(() => openPanels(title).first().press('Enter'))
              })
            yield* openScratchpad('01-discovery')
            yield* seeAttached(page, note)
            yield* fill(page, note, 'First scratchpad')
            yield* openScratchpad()
            // The second pad is a new instance, drawn alone and empty.
            yield* Effect.promise(() => expect(page.locator(note)).toHaveValue(''))
            yield* fill(page, note, 'Second scratchpad')
            // Back on the first pad: its own body is shown again with its text, and the second pad did not retarget it (two
            // panels, two instances). A hidden panel's body stays alive (`keptBodies` in plugins/docklayout), with the model
            // the pad keeps in the page (docs/guide/hello-panel/ui/note.js).
            yield* goTo(/Scratchpad/u, 2)
            yield* Effect.promise(() => expect(page.locator(note)).toHaveValue('First scratchpad'))
            yield* goTo(new RegExp(`Hello \\(${viewport.name}\\)`, 'u'), 1)
            // A wide header keeps five items inline (DSH's bar, owner round 8); a phone's folds them all into its ⋯.
            if (viewport.width > 390) {
              // The items' code loads as the bar first draws them: wait on the fifth, naming where the page stood if not.
              const inBar = 'header [data-wb-slot="thread.header.actions"] [data-wb-slot-item^="palette-proof."] button'
              yield* waitStep({ page, step: 'the five header items drawn in the bar', locator: page.locator(inBar).nth(4) })
              yield* Effect.promise(() => expect(page.locator(`${inBar}:visible`)).toHaveCount(5))
              yield* shoot('02-header-inline')
            } else {
              const header = yield* checkHeaderMenu(page)
              const bounds = yield* Effect.promise(() => header.toggle.boundingBox())
              assert.isAtLeast(bounds?.width ?? 0, 44)
              assert.isAtLeast(bounds?.height ?? 0, 44)
              yield* shoot('02-header-overflow')
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => expect(header.toggle).toHaveAttribute('aria-expanded', 'false'))
            }
            // A wide page keeps its status items in the footer, a phone in its Search screen's App group.
            yield* openMenu(page, viewport)
            // The status row draws every item and wraps: a `⋯` there folded chips that draw nothing at rest (owner round 9).
            const status = page.locator('[data-wb-slot="statusbar.items"]')
            yield* Effect.promise(() => expect(status.locator('[data-wb-slot-item^="palette-proof."] button:visible')).toHaveCount(5))
            if (viewport.name === 'desktop') yield* checkSchemaExchange(page)
            yield* shoot('03-status-inline')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      90_000,
    )
  })
})
