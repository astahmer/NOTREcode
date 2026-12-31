import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path } from 'effect'
import { fill, openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { hostedServer } from './fixtures/hosted-oauth.ts'

/**
 * Sign in on an MCP server that needs one (issue #52): the row's Sign in runs `mcp.servers.signIn`, the provider's page
 * opens in a new tab and comes back to the runtime's `/mcp/oauth/callback`, which finishes the sign-in, and the row turns
 * connected when the person is back on the page. The provider is a real OAuth server in front of a real MCP endpoint
 * (`fixtures/hosted-oauth.ts`). Screenshots under `plugins/mcp/artifacts/mcp-servers/` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const menu = '[role="listbox"][aria-label="Mentions and commands"]'
const panel = '#mcp-servers-panel'
const row = `${panel} [data-mcp-server="remote"]`

const press = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const openPanel = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('[data-context-island="plus"] button').click())
    yield* Effect.promise(() => page.locator(`${menu} [data-mention="command"]`, { hasText: '/mcp-servers' }).click())
    yield* seeVisible(page, panel, 10_000)
  })

describe('mcp: signing in to an MCP server from the servers panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Sign in opens the provider’s page, its callback finishes the sign-in and the row turns connected',
      () =>
        Effect.gen(function* () {
          const hosted = yield* hostedServer({ redirect: true })
          const { open, pageErrors, paths } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]), {
            artifacts: (yield* Path.Path).resolve(import.meta.dirname, '..', 'artifacts'),
          })

          // A cold dev server compiles the page on its first load (`navigationTimeout`, web-testing's session.ts).
          const desktop = yield* open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 }, { navigationTimeout: 120_000 })
          yield* openPanel(desktop)
          yield* press(desktop, `${panel} [data-action="add"]`)
          yield* press(desktop, `${panel} [data-mcp-transport-choice="http"]`)
          yield* fill(desktop, '#mcp-form-name', 'remote')
          yield* fill(desktop, '#mcp-form-url', hosted.url)
          yield* press(desktop, `${panel} [data-action="save"]`)
          yield* seeVisible(desktop, `${panel} [data-mcp-result]`, 30_000)
          yield* press(desktop, `${panel} [data-action="done"]`)
          yield* seeText(desktop, `${row} [data-mcp-status]`, 'Needs you to sign in')
          yield* press(desktop, `${row} [data-mcp-action="details"]`)
          yield* seeText(desktop, `${row} [data-mcp-signin="idle"]`, 'Sign in opens its sign-in page in your browser')
          yield* paths.shoot(desktop, 'mcp-servers/sign-in-needed-desktop.png')

          // The provider's page opens in a tab of its own; the row waits on it and keeps the link. The provider answers at
          // once, so the tab's visit to it is held until the waiting row has been seen (a redirect is never routed).
          let release = () => {}
          const held = new Promise<void>(resolve => {
            release = resolve
          })
          yield* Effect.promise(() =>
            desktop.context().route(
              url => url.pathname === '/authorize',
              route => held.then(() => route.continue()),
            ),
          )
          // The tab only counts as opened once its first visit goes through, so it is awaited after the release.
          const opened = desktop.context().waitForEvent('page')
          yield* press(desktop, `${row} [data-mcp-action="fix"]`)
          yield* seeVisible(desktop, `${row} [data-mcp-signin="waiting"]`, 10_000)
          yield* paths.shoot(desktop, 'mcp-servers/sign-in-waiting-desktop.png')
          release()
          const tab = yield* Effect.promise(() => opened)
          yield* seeText(tab, '[data-mcp-signin-result="ok"]', 'Signed in to remote. You can close this tab.')
          assert.isTrue(tab.url().endsWith(`/mcp/oauth/callback?code=code-1&state=${new URL(tab.url()).searchParams.get('state') ?? ''}`), tab.url())
          yield* Effect.promise(() => tab.close())

          // Back on the page: the row reads the server again and shows it connected.
          yield* Effect.promise(() => desktop.bringToFront())
          yield* seeText(desktop, `${row} [data-mcp-status]`, 'Connected')
          yield* seeText(desktop, '#mcp-servers-notice', 'Signed in to remote')
          yield* paths.shoot(desktop, 'mcp-servers/sign-in-done-desktop.png')
          yield* Effect.promise(() => desktop.close())

          const phone = yield* open(viewports[1] ?? { name: 'phone', width: 390, height: 844, touch: true })
          yield* openPanel(phone)
          yield* seeText(phone, `${row} [data-mcp-status]`, 'Connected')
          yield* paths.shoot(phone, 'mcp-servers/sign-in-done-phone.png')
          yield* Effect.promise(() => phone.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, a real OAuth provider and MCP endpoint, a sign-in tab, two viewports.
      240_000,
    )
  })
})
