import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { makeNodeHttpServer } from '@notrecode/transport'
import type { Page } from '@playwright/test'
import { Effect, Path, Ref, Schedule, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { openSession, pairedTools, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The preview panel on the running app (owner r21 item 9): a dev server stand-in on loopback is opened in the focused
 * thread's preview through the typed page command an agent runs (`page.processes.preview.open`), drawn in a real frame,
 * reloaded through `page.processes.preview.reload` (the server sees a second request), restored at the same address
 * after the page itself reloads, and a site that refuses framing gets the notice and the tab instead of a grey frame.
 *
 * Two cells, 1280×800 and 390×844, light. `NOTRECODE_SCREENSHOTS=1` refreshes the pair `plugins/processes/features.json`
 * names, and the refused notice at the desk.
 *
 * What this does not prove: a page reached over the network (the localhost rewrite is unit-tested in
 * `plugins/processes/test/preview-ui.effect.test.ts`), an https page framing an http server, or a real phone.
 */

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]

const turns = [{ text: ['Noted.'] }]

const appPage =
  '<!doctype html><html><head><meta charset="utf-8"><title>Acme dev</title><style>body{font:16px system-ui;margin:0;padding:32px;background:#f6f7fb;color:#1b1d29}h1{margin:0 0 8px;font-size:28px}p{color:#555}.card{margin-top:24px;padding:16px;border-radius:8px;background:#fff;border:1px solid #e3e5ee}</style></head><body><h1 id="hello">Acme dashboard</h1><p>Served by the thread\'s dev server.</p><div class="card">Revenue this week: <b>$12,480</b></div></body></html>'

/** A dev server stand-in: `/` is the app (each answer counted), `/deny` refuses being framed the way most sites do. */
const serveApp = Effect.gen(function* () {
  const hits = yield* Ref.make(0)
  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.url.startsWith('/deny')) return HttpServerResponse.text('no frames', { headers: { 'x-frame-options': 'DENY' } })
      if (request.method === 'GET' && request.headers['sec-fetch-dest'] === 'iframe') yield* Ref.update(hits, count => count + 1)

      return HttpServerResponse.text(appPage, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
    }),
  )

  return { url: HttpServer.formatAddress(server.address), hits }
})

const panel = '#preview'
const framed = (url: string) => `${panel}[data-preview-state="open"] iframe[data-preview-frame="${url}"]`

const frameHeading = (page: Page) => Effect.promise(() => page.frameLocator(`${panel} iframe`).locator('#hello').innerText({ timeout: 30_000 }))

describe('the preview panel on the running app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens, reloads and restores a dev server in the thread preview, and offers a tab for a site that refuses framing',
      () =>
        Effect.gen(function* () {
          const app = yield* serveApp
          const url = `${app.url}/`
          const path = yield* Path.Path
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify(variants.flatMap(() => turns)), {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(server)
            assert.isNotNull(token)
            const created = yield* invokeOperation({ server, token, operation: 'threads.create', input: { title: `Preview ${viewport.name}` } })
            const threadId = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(created).id
            const tools = yield* pairedTools(page, viewport)
            const run = (name: string, input: Schema.Json) =>
              Effect.map(tools.call(name, input), answered => assert.isFalse(answered.isError, `${name}: ${JSON.stringify(answered.content)}`))

            yield* run('page.thread.open', { threadId })
            const before = yield* Ref.get(app.hits)
            yield* run('page.processes.preview.open', { url })
            yield* seeVisible(page, framed(url), 60_000)
            assert.strictEqual(yield* frameHeading(page), 'Acme dashboard', 'the frame shows the dev server page itself')
            assert.strictEqual(yield* Ref.get(app.hits), before + 1, 'one framed load')
            yield* paths.shoot(page, `preview-${viewport.name}.png`)

            // The agent's reload is a new load of the same address: the server sees the frame ask again.
            yield* run('page.processes.preview.reload', {})
            yield* seeVisible(page, framed(url), 30_000)
            assert.strictEqual(yield* frameHeading(page), 'Acme dashboard')
            assert.isAtLeast(yield* Ref.get(app.hits), before + 2, 'the reload asked the server again')

            // A reload of the whole page restores the panel at the address it showed: it lives in the panel's params, which
            // the layout saves to the kernel for this device. The save is the signal a reload waits on, never a timer.
            const device = yield* Effect.promise(() => page.evaluate(() => localStorage.getItem('notrecode.device') ?? ''))
            const saved = invokeOperation({ server, token, operation: 'docklayout.get', input: { device } }).pipe(
              Effect.map(answer => answer.includes('"kind":"preview"') && answer.includes(`"url":"${url}"`)),
            )
            yield* saved.pipe(
              Effect.repeat({ until: holds => holds, schedule: Schedule.spaced('200 millis') }),
              Effect.timeoutOrElse({ duration: '20 seconds', orElse: () => Effect.die(new Error('the layout with the preview was never saved')) }),
            )
            // A fresh load of the app, at its bare address: a load at a `?thread=` address restores the thread tab but
            // not the split beside it (a shell restore race this change does not touch; see the change description).
            yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/`))
            yield* seeVisible(page, framed(url), 60_000)

            // A site that refuses framing is named, with its header and the tab, never drawn as a grey frame.
            yield* Effect.promise(async () => {
              await page.locator('#preview-address').fill(`${app.url}/deny`)
              await page.locator('#preview-address').press('Enter')
            })
            yield* seeVisible(page, `${panel} [data-preview-notice="refused"]`, 30_000)
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${panel} iframe`).count()), 0, 'no frame for a refused address')
            assert.strictEqual(yield* Effect.promise(() => page.locator(`${panel} [data-preview-open-tab]`).first().getAttribute('href')), `${app.url}/deny`)
            if (viewport.name === 'desktop') yield* paths.shoot(page, 'preview-refused-desktop.png')
            // Back returns to the app, framed again.
            yield* Effect.promise(() => page.locator('[data-preview-action="back"]').first().click())
            yield* seeVisible(page, framed(url), 30_000)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // Boots Vite and the kernel, then two cells that each open, reload and restore the panel.
      240_000,
    )
  })
})
