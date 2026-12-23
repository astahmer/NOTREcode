import { assert, describe, it } from '@effect/vitest'
import type { Page, WebSocketRoute } from '@playwright/test'
import { Effect } from 'effect'
import { fill, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The context column never loads for good (owner 2026-12-14: the right column stayed three skeleton bars beside a running
 * Claude Code thread). A `ui.contextCards` read the server never answers turns into why and a Retry within the column's
 * read budget, and Retry loads the cards once the server answers again.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** The page's socket, proxied so the test can swallow the column's read: the server never sees it, so never answers. */
const swallowing = (page: Page, held: { on: boolean }) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      (ws: WebSocketRoute) => {
        if (ws.protocols().includes('vite-hmr')) {
          ws.connectToServer()
          return
        }
        const server = ws.connectToServer()
        ws.onMessage(message => {
          if (held.on && typeof message === 'string' && message.includes('"operation":"ui.contextCards"')) return
          server.send(message)
        })
        server.onMessage(message => ws.send(message))
      },
    ),
  )

describe('web: the context column never loads forever', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a read that never answers shows why with Retry, and Retry loads the column',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, paths } = yield* openLiveSession(JSON.stringify([{ text: ['First answer.'] }]))
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'First question')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'First answer.')

          const held = { on: true }
          yield* swallowing(page, held)
          yield* Effect.promise(() => page.reload())
          yield* seeAttached(page, '[data-part="context-column"][data-loading]')
          // The column's read budget is 15 s: past it the column says so instead of loading on.
          yield* Effect.promise(() => page.locator('[data-part="context-failed"]').waitFor({ timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="context-loading"]').count()), 0, 'no skeleton beside the failure')
          yield* paths.shoot(page, 'context-column/desktop-read-failed.png')

          held.on = false
          yield* Effect.promise(() => page.locator('[data-part="context-retry"]').click())
          yield* Effect.promise(() => page.locator('[data-part="context-column"]:not([data-loading])').waitFor({ timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="context-failed"]').count()), 0)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
