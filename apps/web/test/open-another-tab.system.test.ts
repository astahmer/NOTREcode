import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, notreCli, platform, pressKey, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Open another in a tab (owner round 32): a panel's ⋯ menu, its tab menu and the palette open a second instance of the
 * same view among the main area's tabs, with its own state (writing plugins rule 7), as VS Code's split of one editor,
 * a browser's Duplicate tab and Linear's Open in new tab do. AI accounts in the left sidebar opens again in the main
 * area; searching in the copy leaves the sidebar's list as it was. Screenshots under
 * `apps/web/artifacts/open-another-tab/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const search = 'input[aria-label="Search accounts"]'

const see = (page: Page, selector: string, timeout = 20_000) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout }))

const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** Runs the palette row `value` names, typing `query`, opening the palette again until the row has arrived. */
const runFromPalette = <E = never, R = never>(
  page: Page,
  options: { readonly query: string; readonly value: string; readonly shoot?: Effect.Effect<void, E, R> },
) =>
  Effect.gen(function* () {
    const row = `#palette-list [data-value="${options.value}"]`
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (!(yield* attachedWithin(page, '#palette-input', 2_000))) yield* pressKey(page, `${modKey}+k`)
      yield* see(page, '#palette-input')
      yield* fill(page, '#palette-input', options.query)
      if (yield* attachedWithin(page, row, 5_000)) {
        if (options.shoot !== undefined) yield* options.shoot
        yield* Effect.promise(() => page.locator(row).first().click())
        return
      }
      yield* pressKey(page, 'Escape')
    }
    throw new Error(`the palette never offered ${options.value}`)
  })

const values = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).evaluateAll(nodes => nodes.map(node => (node instanceof HTMLInputElement ? node.value : ''))))

describe('web: open another in a tab', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the sidebar's ⋯ and the palette open a second AI accounts in the main area; searching in one leaves the other",
      () =>
        Effect.gen(function* () {
          const { open, home, paths, pageErrors } = yield* openLiveSession(JSON.stringify([]))
          yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id: 'codex-mine', kind: 'codex', displayName: 'Codex Mine' })])
          yield* notreCli(home, ['ops', 'run', 'accounts.add', JSON.stringify({ id: 'claude-work', kind: 'claude', displayName: 'Claude Work' })])
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `open-another-tab/${viewport.name}-${name}.png`)
            yield* runFromPalette(page, { query: 'Open AI accounts', value: 'action:panel.open:ai-accounts' })
            yield* see(page, search)
            if (viewport.name === 'desktop') {
              // Into the left sidebar, as the owner's AI accounts sat (r32-img1), then its ⋯ opens it again.
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-active-group="true"] [data-wb-menu]').first().click())
              yield* Effect.promise(() => page.locator('[data-wb-action="toLeft"]').first().click())
              yield* see(page, `[data-wb-dock="left"] ${search}`)
              yield* Effect.promise(() => page.locator('[data-wb-dock="left"] [data-wb-menu]').first().click())
              const entry = page.locator('[data-wb-dock="left"] [data-wb-action="openCopy"]').first()
              assert.strictEqual(yield* Effect.promise(() => entry.innerText()), 'Open in a new tab')
              yield* shoot('sidebar-menu')
              yield* Effect.promise(() => entry.click())
              // Typed once the copy has drawn its list: a keystroke before its first URL read lands would be read over.
              const copyBody = page.locator('[data-wb-center] [data-wb-body]', { hasText: 'Claude Work' })
              yield* Effect.promise(() => copyBody.waitFor({ timeout: 20_000 }))
              yield* fill(page, `[data-wb-center] ${search}`, 'codex')
              yield* Effect.promise(() => copyBody.waitFor({ state: 'detached', timeout: 10_000 }))
              assert.deepStrictEqual(yield* values(page, `[data-wb-center] ${search}`), ['codex'], 'the copy keeps its search')
              assert.deepStrictEqual(yield* values(page, `[data-wb-dock="left"] ${search}`), [''], "the sidebar's search is its own")
              assert.isAbove(
                yield* Effect.promise(() => page.locator('[data-wb-dock="left"]', { hasText: 'Claude Work' }).count()),
                0,
                "the sidebar's list is unfiltered",
              )
              yield* shoot('two-instances')
            } else {
              // A phone has no sidebar: the palette's row opens the shown view again as a tab of its own.
              const shownPanel = () => new URL(page.url()).searchParams.get('panel') ?? ''
              const original = shownPanel()
              yield* runFromPalette(page, {
                query: 'Open another in a tab',
                value: 'action:tab.layout:openCopy',
                shoot: Effect.asVoid(shoot('palette')),
              })
              yield* Effect.promise(() => page.waitForURL(url => (url.searchParams.get('panel') ?? original) !== original, { timeout: 20_000 }))
              const copy = shownPanel()
              const copyList = page.locator(`[data-wb-body="${copy}"]`, { hasText: 'Claude Work' })
              yield* Effect.promise(() => copyList.waitFor({ timeout: 20_000 }))
              yield* fill(page, `[data-wb-body="${copy}"] ${search}`, 'codex')
              yield* Effect.promise(() => copyList.waitFor({ state: 'detached', timeout: 10_000 }))
              yield* shoot('copy-searched')
              // The first one, shown again from the More sheet's open pages (a phone has no tab strip), kept its own empty
              // search and its full list. The bottom bar steps aside while the search has the caret.
              yield* Effect.promise(async () => {
                await page.locator(`[data-wb-body="${copy}"] ${search}`).blur()
                await page.locator('#open-sidebar').click()
                await page.locator('[data-sidebar="open"]').waitFor({ timeout: 5_000 })
                await page.locator(`#sidebar [data-wb-tab-list-item="${original}"]`).click()
                await page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 })
              })
              yield* Effect.promise(() =>
                page.locator(`[data-wb-body="${original}"]`, { hasText: 'Claude Work' }).waitFor({ state: 'visible', timeout: 20_000 }),
              )
              assert.deepStrictEqual(yield* values(page, `[data-wb-body="${original}"] ${search}`), [''], 'the first keeps its own search')
              yield* shoot('two-instances')
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
