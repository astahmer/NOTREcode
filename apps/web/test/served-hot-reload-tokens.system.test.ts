import { assert, describe, it } from '@effect/vitest'
import { chromium } from '@playwright/test'
import { Effect, Fiber } from 'effect'
import { checkoutFile, composer, designTokens, eventually, palette, seen, servedHome, hotLayerTimeout, webBuildLayer } from './served-hot-reload-harness.ts'

const baseStylesheet = `${import.meta.dirname}/../src/web/base.css`

/**
 * A plain stylesheet edit and a design token edit under `--hot` repaint the open page, the first in place and the second
 * through a takeover and one reload (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`).
 * One server and one browser carry both: each edit is its own step.
 */
describe('notre serve --hot: a stylesheet or design token edit repaints the open page', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    // Breaker findings P2 (round 1) and R3 (round 2), plans/work/true-hmr.md: a design token is core code (every view's
    // chunk imports its module), so an edit hands the server over through S5 and moves the shell hash: the JS cannot swap.
    // The page finds that build when its connection comes back, and reloads onto it without asking (owner 2026-12-20: "the
    // reconnect must reload the page if the web build changed while down"). It reloads once, because the build changed, and
    // shows the new token with the panel it had open. The stylesheet's own swap, which needs no reload, has its unit test
    // (`build-swap-stylesheet.test.ts`).
    //
    // A CSS-only save moves only the stylesheet in the served manifest: no takeover, no view swap, no shell change. Only
    // the stylesheet swap brings it to the page, so nothing else in the suite would see that swap break.
    it.effect(
      'a base.css edit repaints the open page in place, keeping the open panel, its scroll and the server; a design token edit then hands the server over, and the page reloads once onto the new build',
      () =>
        Effect.gen(function* () {
          const baseCss = yield* checkoutFile(baseStylesheet)
          const tokens = yield* checkoutFile(designTokens)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('web build ready')),
            '240 seconds',
            served.failure('the first web build of --hot'),
          )
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 600 } }))
          let loads = 0
          yield* Effect.promise(() => page.goto(served.serve.url))
          yield* seen(composer(page), 'the composer')
          yield* seen(page.getByText('All threads').first(), 'the thread list')
          page.on('load', () => (loads += 1))
          const background = () => Effect.promise(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
          const stylesheet = () => Effect.promise(() => page.evaluate(() => document.querySelector('link[rel="stylesheet"]')?.getAttribute('href') ?? null))
          const build = () => Effect.promise(() => page.evaluate(() => document.querySelector('meta[name="notrecode-build"]')?.getAttribute('content') ?? null))
          assert.strictEqual(yield* background(), 'rgb(254, 252, 250)', 'the page starts on the palette this checkout ships')
          const before = yield* stylesheet()

          // A plain stylesheet edit: swapped in place, with an agent open and scrolled in a panel.
          yield* palette(page, { query: 'Open Agents', row: '[role="option"][data-value="action:panel.open:agents"]' })
          yield* Effect.promise(() => page.locator('#agents-panel [data-agent-row] button').first().click({ timeout: 60_000 }))
          yield* seen(page.locator('#agents-panel[data-agents-view="detail"]'), 'the Agents panel showing an agent')
          const detail = page.locator('[role="region"][aria-label="Agent detail"]').first()
          const scrolled = yield* Effect.promise(() =>
            detail.evaluate(element => {
              element.scrollTop = 120
              return element.scrollTop
            }),
          )
          assert.isAbove(scrolled, 0, 'the agent detail scrolls before the edit')
          const probe = () => Effect.promise(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--hot-probe').trim()))
          assert.strictEqual(yield* probe(), '', 'the checkout ships no probe rule')
          yield* baseCss.write(`${baseCss.original}\nhtml { --hot-probe: saved; }\n`)
          yield* eventually(
            Effect.map(probe(), value => value === 'saved'),
            '120 seconds',
            served.failure('the edited stylesheet to reach the open page'),
          )
          const edited = yield* stylesheet()
          assert.notStrictEqual(edited, before, "the page links the edited build's stylesheet")
          assert.strictEqual(loads, 0, 'the stylesheet edit did not reload the page')
          assert.strictEqual(yield* served.recordedPid, served.serve.pid, 'a stylesheet edit hands nothing over')
          // The new rules lay the pane out again: its offset may move by a pixel, never back to the top.
          assert.closeTo(yield* Effect.promise(() => detail.evaluate(element => element.scrollTop)), scrolled, 2, 'the detail kept its scroll')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('#agents-panel[data-agents-view="detail"]').count()),
            1,
            'the panel still shows its agent',
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('#connection-notice[data-status="update"]').count()), 0, 'no reload is offered')

          // The edit alone: design tokens are core code, so --hot hands the address to a server on the new code (S5). The page
          // finds the new build when its connection comes back, and reloads onto it by itself (`reload-moment.ts`): nobody is
          // typing. Its load is awaited from before the edit, so no read of the old page is cut by the navigation.
          const reloaded = yield* Effect.promise(() => page.waitForEvent('load', { timeout: 360_000 })).pipe(Effect.forkScoped({ startImmediately: true }))
          const oldBuild = yield* build()
          assert.isNotNull(oldBuild, 'the page names the build it runs')
          yield* tokens.write(tokens.original.replace("'$tone-0': '#fefcfa'", "'$tone-0': '#fff200'"))
          yield* eventually(
            // The record has a gap while the address changes hands.
            served.recordedPid.pipe(
              Effect.map(pid => pid !== served.serve.pid),
              Effect.orElseSucceed(() => false),
            ),
            '120 seconds',
            served.failure('the token edit to hand the server over'),
          )
          yield* Fiber.join(reloaded)
          assert.notStrictEqual(yield* build(), oldBuild, 'the page reloaded because it is on another build now')
          yield* eventually(
            Effect.map(background(), colour => colour === 'rgb(255, 242, 0)'),
            '240 seconds',
            served.failure('the edited token to reach the reloaded page'),
          )
          assert.notStrictEqual(yield* stylesheet(), edited, "the page links the new build's stylesheet")
          yield* seen(page.getByText('All threads').first(), 'the thread list after the reload')
          yield* seen(page.locator('#agents-panel'), 'the Agents panel, open again after the reload')
          assert.strictEqual(loads, 1, 'the page reloaded once')
        }).pipe(Effect.scoped),
      // Two servers from source (the successor boots on the edit), a rebuild, its web build and one browser.
      720_000,
    )
  })
})
