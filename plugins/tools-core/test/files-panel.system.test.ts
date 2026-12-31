import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { makeNodeHttpServer } from '@notrecode/transport'
import { sceneCapture, writeScreenshotReported } from '@notrecode/web-plugin/testing'

const { captureLink, capturePicture, captureViewport, capturing, sceneClock, serveSandbox } = sceneCapture

/**
 * The Files panel's gestures in Chromium, on the `tools-core-files-populated` and `-phone` scenes: a scene draws a state,
 * so this one types in Go to file, edits over the drawn lines, finds with ⌘F, draws the change inline and downloads the file, checks what each
 * shows, and photographs each at both widths under `NOTRECODE_SCREENSHOTS=1`. The edit is the one that can go wrong in a
 * way only a browser shows: the text box must lie exactly over the drawn lines, or the caret lands beside the text.
 */

const shot = (page: Page, viewport: '1280' | '390', name: string) =>
  Effect.gen(function* () {
    if (!capturing) return
    const path = yield* Path.Path
    const file = path.join(import.meta.dirname, '..', 'artifacts', `${viewport === '390' ? 'phone' : 'desktop'}-files-${name}.png`)
    yield* writeScreenshotReported({ file, bytes: yield* capturePicture(page, viewport) })
  })

const open = (browser: Awaited<ReturnType<typeof chromium.launch>>, url: string, viewport: '1280' | '390') =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const opened = await browser.newPage({ viewport: captureViewport(viewport), hasTouch: viewport === '390', reducedMotion: 'reduce', colorScheme: 'dark' })
      await opened.clock.setFixedTime(sceneClock)
      await opened.goto(`${url}${captureLink(viewport === '390' ? 'tools-core-files-phone' : 'tools-core-files-populated', viewport)}`)
      await opened.locator('[data-files-line="5"]').waitFor()
      return opened
    }),
    (page: Page) => Effect.promise(() => page.close()),
  )

describe('web: the Files panel', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'goes to a file, edits over the drawn lines, finds in the file, draws its change and downloads it, at 1280 and 390',
      () =>
        Effect.gen(function* () {
          const pages = yield* serveSandbox()
          // A separate origin serving the scene ticket with fs.downloadBytes' media type.
          // No attachment header: the browser must handle the same response as the explorer gets.
          const bytes = new Uint8Array([0, 255, 13, 10, 128])
          const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
          const origin = HttpServer.formatAddress(server.address)
          const ticket = '/plugins/tools-core/download/retry.ts?ticket=scene'
          yield* server.serve(
            Effect.map(HttpServerRequest.HttpServerRequest, request =>
              request.url === ticket
                ? HttpServerResponse.uint8Array(bytes, { contentType: 'application/octet-stream' })
                : HttpServerResponse.empty({ status: 404 }),
            ),
          )
          const fs = yield* FileSystem.FileSystem
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch({ args: ['--host-resolver-rules=MAP paired.test 127.0.0.1'] })),
            closed => Effect.promise(() => closed.close()),
          )
          for (const viewport of ['1280', '390'] as const) {
            const remote = yield* open(browser, pages.url.replace('127.0.0.1', 'paired.test'), viewport)
            yield* Effect.promise(async () => {
              assert.equal(new URL(remote.url()).hostname, 'paired.test')
              await remote.locator('[data-files-file="retry.ts"]').waitFor({ state: 'attached' })
              assert.equal(await remote.locator('[id^="files-open-"], [data-files-action="open-in"], [id^="files-menu-"]').count(), 0)
              if (viewport === '390') await remote.locator('[data-files-action="back"]').click()
              await remote.locator('[data-files-file="retry.ts"]').click({ button: 'right' })
              assert.equal(await remote.getByRole('menu').count(), 0)
            })
            const panel = yield* open(browser, pages.url, viewport)
            yield* Effect.promise(async () => {
              const trigger = panel.getByRole('button', { name: 'Open in another editor' })
              await trigger.waitFor({ timeout: 5000 })
              if (viewport === '390') {
                const name = panel.locator('[data-files-crumb-file]')
                assert.equal(await name.textContent(), 'retry.ts')
                assert.isTrue(await name.evaluate(el => el.scrollWidth <= el.clientWidth), 'the whole filename fits')
                assert.isFalse(await panel.locator('[data-files-action="open-in"]').isVisible())
              } else {
                const more = panel.locator('[id^="files-open-"][id$="-row-src"]')
                assert.isFalse(await more.isVisible(), 'idle tree has no visible menu buttons')
                for (const selector of ['[data-files-folder="src"]', '[data-files-file="retry.ts"]']) {
                  const row = panel.locator(selector)
                  const mark = row.locator('[data-files-holds-changes], [data-files-status]')
                  await mark.waitFor()
                  const left = await mark.evaluate(el => el.getBoundingClientRect().left)
                  await row.hover()
                  assert.equal(await mark.evaluate(el => el.getBoundingClientRect().left), left)
                  assert.equal(await more.isVisible(), selector.includes('folder'))
                  await panel.mouse.move(0, 0)
                }
                await panel.locator('[data-files-folder="src"]').focus()
                assert.isTrue(await more.isVisible())
              }
              await trigger.press('Enter')
              await panel.getByText('Show in Finder', { exact: true }).waitFor({ timeout: 4000 })
            })
            yield* shot(panel, viewport, '06-editor')
            yield* Effect.promise(async () => {
              await panel.keyboard.press('Escape')
              await panel.getByText('Show in Finder', { exact: true }).waitFor({ state: 'detached', timeout: 4000 })
              if (viewport === '390') await panel.locator('[data-files-action="back"]').click()
              await panel.mouse.move(0, 0)
            })
            yield* shot(panel, viewport, '08-tree')
            yield* Effect.promise(async () => {
              const row = panel.locator('[data-files-folder="src"]')
              if (viewport === '390') await panel.getByRole('button', { name: 'Open src in…' }).click()
              else await row.click({ button: 'right' })
              await panel.getByText('Open in Zed', { exact: true }).waitFor({ timeout: 4000 })
              assert.isTrue(await panel.getByText('Open in VS Code', { exact: true }).isVisible())
            })
            yield* shot(panel, viewport, '07-tree-menu')
            // Start the keyboard gesture independently of the folder menu restoring focus to its trigger.
            const keyboard = yield* open(browser, pages.url, viewport)
            yield* Effect.promise(async () => {
              if (viewport === '390') await keyboard.locator('[data-files-action="back"]').click()
              const file = keyboard.locator('[data-files-file="retry.ts"]')
              await keyboard.locator('[id^="files-open-"][id$="-row-retry.ts"]').waitFor({ state: 'attached' })
              await file.press('Shift+F10')
              await keyboard.getByText('Show in Finder', { exact: true }).waitFor({ timeout: 4000 })
              assert.equal(await keyboard.locator('[id^="files-open-"][id$="-row-retry.ts"]').getAttribute('aria-expanded'), 'true')
              assert.equal(await file.getAttribute('aria-current'), 'true')
            })
            // Go to file: ⌘P from the code, the ranked paths replace the tree (a phone turns to the tree to show them).
            const goTo = yield* open(browser, pages.url, viewport)
            yield* Effect.promise(async () => {
              await goTo.locator('[data-files-viewer]').focus()
              await goTo.keyboard.press('ControlOrMeta+KeyP')
              const query = goTo.locator('[data-files-query]')
              await query.waitFor()
              await goTo.waitForFunction(
                () => document.activeElement?.shadowRoot?.activeElement?.matches('[data-files-query]') ?? document.activeElement?.matches('[data-files-query]'),
              )
              await query.fill('upload')
              await goTo.locator('[data-files-result="src/upload.ts"][aria-selected="true"]').waitFor()
            })
            yield* shot(goTo, viewport, '01-go-to-file')

            // Edit: the text box lies over the lines, so a caret placed after line 5's text types at its end.
            const edit = yield* open(browser, pages.url, viewport)
            const aligned = yield* Effect.promise(async () => {
              await edit.locator('[data-files-action="edit"]').click()
              const editor = edit.locator('[data-files-editor="retry.ts"]')
              await editor.waitFor()
              const box = await editor.boundingBox()
              const line = await edit.locator('[data-files-line="5"] > span').boundingBox()
              const first = await edit.locator('[data-files-line="1"] > span').boundingBox()
              if (box === null || line === null) throw new Error('the editor and line 5 are drawn')
              // A click just past line 5's drawn text: with the box over the lines, the caret lands at that line's end.
              await editor.click({ position: { x: Math.min(box.width - 4, line.x + line.width - box.x + 2), y: line.y - box.y + line.height / 2 } })
              await edit.keyboard.type(' // edited')
              await edit.locator('[data-files-line="5"]', { hasText: '// edited' }).waitFor()
              return { box, line, first }
            })
            assert.isNotNull(aligned.box)
            assert.isNotNull(aligned.first)
            assert.isNotNull(aligned.line)
            assert.isAtMost(Math.abs(aligned.box.x - aligned.first.x), 1, 'the text box starts where the drawn text starts')
            assert.isAtMost(Math.abs(aligned.box.y - aligned.first.y), 1, 'the text box’s first line is the first drawn line')
            yield* shot(edit, viewport, '02-edit')

            // Find: ⌘F, every match marked, the count.
            const find = yield* open(browser, pages.url, viewport)
            const count = yield* Effect.promise(async () => {
              await find.locator('[data-files-viewer]').focus()
              await find.keyboard.press('ControlOrMeta+KeyF')
              await find.locator('[data-files-find-input]').fill('upload')
              await find.locator('[data-files-match]').first().waitFor()
              return find.locator('[data-files-find-count]').innerText()
            })
            assert.strictEqual(count, '4 of 7')
            yield* shot(find, viewport, '03-find')

            // The change against the base, drawn inline: the removed fixed delay back above the backoff.
            const changes = yield* open(browser, pages.url, viewport)
            yield* Effect.promise(async () => {
              await changes.locator('[data-files-action="diff"]').click()
              await changes.locator('[data-files-deleted="4"]').waitFor()
            })
            yield* shot(changes, viewport, '04-changes')

            // Download: the browser itself saves the link `fs.download` answered, and the page stays where it was.
            // A download is the browser's own request, which no route intercepts: `fs-download.test.ts` proves its bytes.
            const saving = yield* open(browser, pages.url, viewport)
            const saved = yield* Effect.promise(async () => {
              const button = saving.locator('[data-files-action="download"]')
              const [file] = await Promise.all([saving.waitForEvent('download'), button.click()])
              // Seen, not only in the page: a narrow pane hides the size, never what a download answered.
              await saving.locator('[data-files-state]', { hasText: 'Downloading retry.ts' }).waitFor({ timeout: 5_000 })
              const link = new URL(file.url())
              await file.cancel()
              return { link: `${link.pathname}${link.search}`, box: await button.boundingBox() }
            })
            assert.strictEqual(saved.link, '/plugins/tools-core/download/retry.ts?ticket=scene')
            assert.isNotNull(saved.box)
            if (viewport === '390') assert.isAtLeast(Math.min(saved.box.width, saved.box.height), 44, 'a finger-sized button on a phone')
            yield* shot(saving, viewport, '05-download')

            const explorer = yield* open(browser, pages.url, viewport)
            const downloaded = yield* Effect.promise(async () => {
              const before = explorer.url()
              assert.notEqual(new URL(before).origin, origin)
              await explorer.evaluate(address => {
                const meta = document.querySelector<HTMLMetaElement>('meta[name="notrecode-server"]') ?? document.createElement('meta')
                meta.name = 'notrecode-server'
                meta.content = address
                document.head.append(meta)
              }, origin)
              const button = await explorer.locator('[data-files-action="download"]').elementHandle()
              const [file] = await Promise.all([explorer.waitForEvent('download', { timeout: 5_000 }), button.click()])
              const path = await file.path()
              assert.strictEqual(file.url(), origin + ticket)
              assert.strictEqual(file.suggestedFilename(), 'retry.ts')
              assert.strictEqual(explorer.url(), before)
              assert.isTrue(await button.isVisible())
              return path
            })
            assert.deepStrictEqual(Array.from(yield* fs.readFile(downloaded)), Array.from(bytes))
          }
        }).pipe(Effect.scoped),
      // Builds and serves the sandbox, then Chromium at two widths.
      120_000,
    )
  })
})
