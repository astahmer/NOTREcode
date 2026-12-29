import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { DevSession, onCalls, openThreads, pressKey, seeAttached, seeGone, seeText, SessionLayer, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round Y4: after a reload the rail and the tabs wore their raw kind ids (`vcs-history`, `workstream.work`) and
 * generic icons, and a panel said 'No plugin provides "threads" panels any more', until the plugins' UI registered. The
 * page now draws the titles and icons this device last saw, and a `ui.contributions` read that failed is asked again
 * instead of counting as "nothing is registered".
 *
 * The page's socket is proxied: `hold` keeps the server's answer to `ui.contributions` back (a slow server), `fail`
 * answers the first one with a failure (a server that failed the read) and lets the next through.
 *
 * Owner 2026-12-25: a theme chosen with Cmd+K is there from the first frame of a reload too, on a dark system. The page's
 * start script paints it, which only a browser runs (`theme-picker.system.test.ts` proves the choice is kept).
 */
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

interface Plan {
  mode: 'pass' | 'hold' | 'fail'
  readonly held: Array<() => void>
  /** Called when an answer is held. */
  onHeld: () => void
}

const plan: Plan = { mode: 'pass', held: [], onHeld: () => {} }

const invokeId = (message: string | Buffer, operation: string) => {
  if (typeof message !== 'string' || !message.includes(`"operation":"${operation}"`)) return undefined
  return /"id":"([^"]+)"/u.exec(message)?.[1]
}

const routesSockets = (page: Page) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        if (ws.protocols().includes('vite-hmr')) {
          ws.connectToServer()
          return
        }
        const server = ws.connectToServer()
        const watched = new Set<string>()
        onCalls(ws, message => {
          const id = invokeId(message, 'ui.contributions')
          if (id !== undefined && plan.mode === 'fail') {
            plan.mode = 'pass'
            ws.send(
              JSON.stringify({ _tag: 'Failure', id, error: { _tag: 'OperationFailed', operationId: 'ui.contributions', error: { message: 'injected' } } }),
            )
            return
          }
          if (id !== undefined && plan.mode === 'hold') watched.add(id)
          server.send(message)
        })
        server.onMessage(message => {
          const held = typeof message === 'string' ? [...watched].find(id => message.includes(`"id":"${id}"`)) : undefined
          if (held !== undefined) watched.delete(held)
          // An answer that comes after the release is no longer held: nothing would send it.
          if (held === undefined || plan.mode !== 'hold') {
            ws.send(message)
            return
          }
          plan.held.push(() => ws.send(message))
          plan.onHeld()
        })
      },
    ),
  )

/** Each rail item and tab as it reads: its panel id and its text. */
const titles = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() =>
      Object.fromEntries([...document.querySelectorAll('[data-wb-tab]')].map(tab => [tab.getAttribute('data-wb-tab') ?? '', (tab.textContent ?? '').trim()])),
    ),
  )

const gone = (page: Page) => Effect.promise(() => page.getByText('No plugin provides').count())

const loaded = (page: Page) => Effect.promise(() => page.locator('[data-plugins="loaded"]').waitFor({ timeout: 30_000 }))

/** The layout with the tabs the plugins offered is on the server: a reload before that restores the one without them. */
const saved = (page: Page) => Effect.promise(() => page.locator('[data-wb-restored][data-wb-saved="true"]').waitFor({ state: 'attached', timeout: 30_000 }))

/**
 * The scheme and theme the page has when its body appears: its head has run, the theme's script among it, and none of its
 * modules has, so nothing was asked of the server yet. Whatever the browser draws first, it draws this.
 */
const recordFirstPaint = (page: Page) =>
  Effect.promise(() =>
    page.addInitScript(() => {
      sessionStorage.removeItem('test.first-paint')
      const seen = new MutationObserver(() => {
        if (document.body === null) return
        seen.disconnect()
        const { scheme, theme } = document.documentElement.dataset
        const style = document.getElementById('notre-theme-contributed') !== null
        sessionStorage.setItem('test.first-paint', JSON.stringify({ scheme, theme, style }))
      })
      seen.observe(document, { childList: true, subtree: true })
    }),
  )

const firstPaint = (page: Page) =>
  Effect.promise(async () => {
    const recorded = await page.waitForFunction(() => sessionStorage.getItem('test.first-paint'), undefined, { timeout: 10_000 })

    return JSON.parse((await recorded.jsonValue()) ?? 'null')
  })

/**
 * Picks a theme row of the palette's Change theme…, and waits until this browser keeps it: its name at once, the colours of
 * a plugin's theme (`rulesOf`) a moment later, once they are painted.
 */
const choose = (page: Page, options: { readonly row: string; readonly kept: string; readonly rulesOf?: string }) =>
  Effect.promise(async () => {
    await page.keyboard.press(`${modKey}+k`)
    await page.locator('#palette-input').fill('theme')
    await page.locator('[data-value="action:theme.choose:page:pick"]').click({ timeout: 20_000 })
    await page.locator(`[data-value="action:theme.choose:${options.row}"]`).click({ timeout: 20_000 })
    await page.waitForFunction(({ key, kept }) => localStorage.getItem(key) === kept, { key: 'notrecode.theme', kept: options.kept }, { timeout: 10_000 })
    if (options.rulesOf === undefined) return
    await page.waitForFunction(selector => localStorage.getItem('notrecode.theme.css')?.includes(selector) === true, `[data-theme="${options.rulesOf}"]`, {
      timeout: 10_000,
    })
  })

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
]
const viewWords = 'This view needs the new version. Reload to update.'
const commandWords = 'Some commands need the new version. Reload to update.'

/**
 * A page opened from an older build, on a newer server (2026-12-25): the same read is refused until a reload, so
 * "Loading Threads…" and the command list's skeleton bars stood for good beside the update card. What only a reload fills
 * says so, and still does after the person closes the card with Later.
 *
 * The older page is this one with the two builds' disagreement written into its socket: the server's Welcome carries
 * another fingerprint for `ui.contributions`, and the page cannot read the server's contracts to find the change safe.
 * It takes a real browser: the in-process page keeps its loaded views over a reload, so none is ever missing there.
 */
const onNewerServer = (page: Page) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        const server = ws.connectToServer()
        if (ws.protocols().includes('vite-hmr')) return
        onCalls(ws, message =>
          server.send(
            typeof message === 'string'
              ? message
                  .replace(/"contractsEtag":"[^"]*"/u, '"contractsEtag":"none"')
                  .replace('"operation":"operations.contracts"', '"operation":"operations.gone"')
              : message,
          ),
        )
        server.onMessage(message =>
          ws.send(typeof message === 'string' ? message.replace(/"ui\.contributions":"[0-9a-f]+[^"]*"/u, '"ui.contributions":"0000000000000000"') : message),
        )
      },
    ),
  )

describe('a reload before the plugins’ UI registered', () => {
  // One dev server and one browser for every test of the file.
  it.layer(SessionLayer({ script: JSON.stringify([{ text: ['Done.'] }]) }), { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'wears the titles this device last saw, never raw kind ids, and a failed read is asked again instead of saying the plugins are gone; the first frame has the chosen theme',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* DevSession
          const page = yield* open(desktop)
          yield* routesSockets(page)
          yield* Effect.promise(() => page.reload())
          yield* loaded(page)
          yield* saved(page)
          const seen = yield* titles(page)
          assert.isAbove(Object.keys(seen).length, 1, 'the default layout restores several rail items and tabs')

          // A slow server: the layout is drawn, the plugins' UI has not answered.
          const answer = Promise.withResolvers<void>()
          plan.onHeld = answer.resolve
          plan.mode = 'hold'
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('[data-plugins="pending"] [data-wb-rail-item]').first().waitFor({ timeout: 30_000 }))
          // The rail is drawn from what this device kept, maybe before the page asked: only now is an answer held back.
          yield* Effect.promise(() => answer.promise)
          assert.deepStrictEqual(yield* titles(page), seen, 'each rail item and tab wears the title it had before the reload')
          assert.strictEqual(yield* gone(page), 0, 'no panel says its plugin is gone while the plugins load')
          plan.mode = 'pass'
          for (const release of plan.held.splice(0)) release()
          yield* loaded(page)
          assert.deepStrictEqual(yield* titles(page), seen)

          // A server that failed the read once: the page asks again rather than registering nothing.
          plan.mode = 'fail'
          yield* Effect.promise(() => page.reload())
          yield* loaded(page)
          assert.strictEqual(plan.mode, 'pass', 'the first read was answered with the failure')
          assert.strictEqual(yield* gone(page), 0, 'no panel says its plugin is gone after a failed read')
          assert.deepStrictEqual(yield* titles(page), seen, 'the rail keeps every view after a failed read')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())

          const themed = yield* open({ ...desktop, colorScheme: 'dark' })
          yield* loaded(themed)
          yield* recordFirstPaint(themed)
          yield* choose(themed, { row: 'light', kept: JSON.stringify({ mode: 'light', name: 'default' }) })
          yield* Effect.promise(() => themed.reload())
          assert.deepStrictEqual(yield* firstPaint(themed), { scheme: 'light', style: false }, 'light, on a dark system')
          // A plugin's theme comes with rules of its own.
          yield* loaded(themed)
          yield* choose(themed, { row: 'theme:koi-pond', kept: JSON.stringify({ mode: 'light', name: 'koi-pond' }), rulesOf: 'koi-pond' })
          yield* Effect.promise(() => themed.reload())
          assert.deepInclude(yield* firstPaint(themed), { theme: 'koi-pond', style: true })
        }),
      // Two Chromium pages and five reloads.
      90_000,
    )

    for (const viewport of viewports)
      it.effect(
        `of a page older than its server says what needs the new version instead of loading for good, also after Later (${viewport.name})`,
        () =>
          Effect.gen(function* () {
            const { open, paths } = yield* DevSession
            const page = yield* open(viewport)
            // A phone draws one panel at a time, and an older page's bar offers no Threads: it is the panel the page was left on.
            yield* openThreads(page, viewport)
            // The reload lands on what the address names.
            if (viewport.touch === true) yield* Effect.promise(() => page.waitForURL(url => url.searchParams.get('view') === 'threads', { timeout: 10_000 }))
            // This tab just reloaded for an update, so it asks at once. Else a layout drawn before the refusal arrives makes
            // the page wait for a quiet moment without a card (`reload-moment.ts`), and which comes first is a race.
            yield* Effect.promise(() => page.evaluate(() => sessionStorage.setItem('notrecode:update-reload-at', '9999999999999')))
            yield* onNewerServer(page)
            yield* Effect.promise(() => page.reload())
            yield* seeAttached(page, '#connection-notice[data-status="update"]')
            yield* seeText(page, '[data-wb-needs-reload]', viewWords)
            yield* seeGone(page, '[data-wb-panel-loading]')
            yield* paths.shoot(page, `old-page/${viewport.name}-01-view.png`)

            yield* pressKey(page, 'ControlOrMeta+k')
            yield* seeText(page, '#palette-needs-reload', commandWords)
            if (viewport.touch === true) yield* Effect.promise(() => page.locator('#palette-input').fill('new thread'))
            yield* seeAttached(page, '#palette-list [data-value="action:thread.new"]')
            yield* seeGone(page, '#palette-skeletons')
            yield* paths.shoot(page, `old-page/${viewport.name}-02-commands.png`)
            yield* Effect.promise(() => page.locator('#palette-input').fill('theme'))
            yield* seeGone(page, '#palette-list [data-value="action:thread.new"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#palette-loading').count()), 0)
            yield* pressKey(page, 'Escape')
            yield* seeGone(page, '#palette-input')

            yield* Effect.promise(() => page.locator('[data-connection-later]').click())
            yield* seeGone(page, '#connection-notice')
            yield* seeText(page, '[data-wb-needs-reload]', viewWords)
            yield* pressKey(page, 'ControlOrMeta+k')
            yield* seeText(page, '#palette-needs-reload', commandWords)
          }),
        // The page opens twice.
        { timeout: 60_000 },
      )
  })
})
