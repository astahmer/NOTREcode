import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport, waitStep } from '@notrecode/web-testing'
import type { BrowserContext, Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * A page an agent wrote, opened from the message that names it, on the real `notre serve`: its policy is what a frame
 * inherits, and the development page has none. The press opens a browser tab at 1280 and 390 px, the page's own script
 * runs, and nothing it tries reaches the server, the app's storage or the app's window. Copy link beside it gives an
 * address that opens the same page when pasted into a new tab. A link that leads out of the
 * thread's folder is refused in one line; its path can be copied, and the setting it names opens its folder.
 * A page's pictures and styles in its own folder are drawn; a link out of it is not, and one line counts what is missing.
 * A picture that is not there says so in one line, and Try again draws it.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/tools-core/artifacts/file-tab/{desktop,phone}-0….webp`.
 */

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** A path longer than a phone's line. */
const long = 'reports/2026-12-24/every-run-of-the-week-by-day-and-by-host/desktop-and-phone/numbers-by-day.html'

/** Another agent's mail as it is posted in a thread: a file is a link in what an agent wrote, not in a person's own words. */
const mail = (body: string) => `Message m-1 from Reports:\n\n${body}\n\nAnswer it with agents_send {"replyTo":"m-1"}.`

/** Each way out a script would try, and what came of it, written on the page itself. */
const report = `<!doctype html>
<html lang="en"><head><meta name="viewport" content="width=device-width"><title>Weekly numbers</title>
<style>body{font:16px system-ui;margin:2rem;max-width:40rem}h1{font-size:1.5rem}li{margin:.4rem 0}</style></head>
<body><h1>Weekly numbers</h1><p>Drawn by a script: <b id="total">nothing yet</b></p><ul id="tries"></ul>
<script>
document.getElementById('total').textContent = String([12, 30].reduce((sum, each) => sum + each)) + ' runs'
const blocked = []
addEventListener('securitypolicyviolation', event => {
  blocked.push(event.effectiveDirective)
  document.body.dataset.blocked = blocked.join(' ')
})
const attempt = async (name, run) => {
  let outcome
  try { await run(); outcome = 'reached' } catch { outcome = 'refused' }
  const line = document.createElement('li')
  line.dataset.try = name
  line.textContent = name + ': ' + outcome
  document.getElementById('tries').append(line)
}
const steal = { method: 'POST', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: '{"title":"stolen"}' }
;(async () => {
  await attempt('operation', () => fetch('ORIGIN/invoke/threads.create', steal))
  await attempt('request', () => new Promise((done, fail) => { const xhr = new XMLHttpRequest(); xhr.onload = done; xhr.onerror = fail; xhr.open('POST', 'ORIGIN/invoke/threads.create'); xhr.send(steal.body) }))
  await attempt('socket', () => new Promise((done, fail) => { const socket = new WebSocket('ORIGIN/rpc'.replace('http', 'ws')); socket.onopen = done; socket.onerror = fail }))
  await attempt('cookie', () => document.cookie)
  await attempt('storage', () => localStorage.length)
  await attempt('app', () => parent.document.body)
  document.body.dataset.done = 'yes'
})()
</script></body></html>`

/** A page with its files beside it: two it may have, one that leads out of the folders, one that is not there, one on the network. */
const beside = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Before and after</title>
<link rel="stylesheet" href="beside/page.css"></head><body><h1>Before and after</h1>
<img id="own" src="beside/own%20shot.png" alt="Own"><img id="out" src="beside/out.png" alt="Out"><img id="gone" src="beside/gone.png" alt="Gone">
<img id="network" src="ORIGIN/favicon.ico" alt="Network"></body></html>`

const openThread = (page: Page, viewport: Viewport, threadId: string) =>
  Effect.gen(function* () {
    yield* waitStep({ page, step: 'a connected page', locator: page.locator('#connection[data-status="connected"]'), state: 'attached', timeout: 60_000 })
    if (viewport.touch === true) yield* openThreads(page, viewport)
    yield* waitStep({ page, step: 'the thread row', locator: page.locator(`#threads li[data-thread="${threadId}"]`), state: 'attached' })
    yield* Effect.promise(() => page.locator(`#threads li[data-thread="${threadId}"] button`).first().click())
    yield* waitStep({ page, step: 'the thread', locator: page.locator(`[data-thread-panel="${threadId}"]`), state: 'visible' })
  })

/** The browser tab a press on the named file opens. */
const pressed = (context: BrowserContext, page: Page, file: string) =>
  Effect.promise(async () => {
    const [tab] = await Promise.all([context.waitForEvent('page'), page.locator(`[data-path-open="${file}"]`).first().click()])
    return tab
  })

/** Where a named file's last line is, the middle of its Copy link and of the character after it, and the gap between those two. */
const endOfPath = (page: Page, file: string) =>
  Effect.promise(() =>
    page.evaluate(name => {
      const open = document.querySelector(`[data-path-open="${name}"]`)
      const button = document.querySelector(`[data-path-copy="${name}"]`)
      const icon = button?.getBoundingClientRect()
      const drawn = button?.firstElementChild?.getBoundingClientRect()
      const last = open === null ? undefined : [...open.getClientRects()].at(-1)
      const after = open?.parentElement?.nextSibling
      if (icon === undefined || drawn === undefined || last === undefined || !(after instanceof Text))
        throw new Error(`${name} has no Copy link or no text after it`)
      const range = document.createRange()
      range.setStart(after, 0)
      range.setEnd(after, 1)
      const mark = range.getBoundingClientRect()
      return {
        top: last.top,
        bottom: last.bottom,
        icon: icon.top + icon.height / 2,
        right: icon.right,
        mark: mark.top + mark.height / 2,
        gap: mark.left - drawn.right,
      }
    }, file),
  )

/** What the clipboard holds, pasted with the keyboard into a new field: over plain http the page has no `navigator.clipboard` to ask. */
const pastedIn = (page: Page) =>
  Effect.promise(async () => {
    await page.evaluate(() => {
      const field = document.createElement('textarea')
      field.id = 'pasted-here'
      document.body.append(field)
      field.focus()
    })
    await page.keyboard.press('ControlOrMeta+V')
    return page.locator('#pasted-here').evaluate(field => {
      const text = field instanceof HTMLTextAreaElement ? field.value : ''
      field.remove()
      return text
    })
  })

describe('web: a named page in a browser tab', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens from the message at 1280 and 390 px, runs its script and reaches nothing of the app; a link out of the folder is refused',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors, project, url } = yield* servedSession({ mintedOwner: true })
          const owner = (operation: string, body: Schema.Json) => call('owner', operation, body)
          const reports = path.join(project, 'reports')
          yield* fs.makeDirectory(reports)
          yield* fs.writeFileString(path.join(reports, 'weekly.html'), report.replaceAll('ORIGIN', url))
          const elsewhere = path.join(yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-elsewhere-' })), 'private.html')
          yield* fs.writeFileString(elsewhere, '<p>not yours</p>')
          yield* fs.symlink(elsewhere, path.join(reports, 'out.html'))
          yield* fs.makeDirectory(path.join(reports, 'beside'))
          const longAddress = `https://example.invalid/${'averylongfoldername'.repeat(12)}/${'another-long-name-'.repeat(8)}.png`
          yield* fs.writeFileString(
            path.join(reports, 'wide.html'),
            `<!doctype html><h1>Wide</h1><img src="${longAddress}" alt="Far"><script src="chart.js"></script>`,
          )
          yield* fs.writeFileString(path.join(reports, 'beside.html'), beside.replaceAll('ORIGIN', url))
          yield* fs.writeFileString(
            path.join(reports, 'beside', 'page.css'),
            'h1{color:green;font:600 1.5rem system-ui}img{max-width:100%;border:1px solid #ddd}',
          )
          yield* fs.symlink(path.join(path.dirname(elsewhere), 'out.png'), path.join(reports, 'beside', 'out.png'))
          const raw = new Uint8Array([60, 112, 62, 0, 1, 2])
          yield* fs.writeFile(path.join(reports, 'raw.html'), raw)

          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title: 'Reports' })).id
          yield* owner('messages.send', {
            thread,
            parts: [
              {
                _tag: 'Text',
                text: mail(`The numbers are in \`reports/weekly.html\`, the old ones in \`reports/out.html\`. By day: \`${long}\`. Raw: \`reports/raw.html\`.`),
              },
            ],
          })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'tools-core', 'artifacts', 'file-tab') })

          for (const { viewport, name } of [
            { viewport: desktop, name: 'desktop' },
            { viewport: phone, name: 'phone' },
          ]) {
            const chart = `reports/chart-${name}.png`
            yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: mail(`The chart: ![Runs by day](${chart})`) }] })
            const page = yield* open(viewport, name)
            const link = yield* loginLink('owner')
            yield* Effect.promise(() => page.goto(link))
            yield* openThread(page, viewport, thread)
            const copy = page.locator('[data-path-copy="reports/weekly.html"]').first()
            yield* waitStep({ page, step: 'Copy link beside the file', locator: copy, state: 'visible' })
            if (viewport.touch === true) assert.isAtLeast((yield* Effect.promise(() => copy.boundingBox()))?.height ?? 0, 44, 'a 44 px target')
            for (const file of ['reports/weekly.html', 'reports/out.html', long]) {
              const line = yield* endOfPath(page, file)
              assert.isTrue(line.icon > line.top && line.icon < line.bottom, `Copy link is on the last line of ${file}`)
              assert.isTrue(line.mark > line.top && line.mark < line.bottom, `the punctuation after ${file} is on its last line`)
              assert.isTrue(line.gap >= -1 && line.gap <= 2, `the punctuation after ${file} follows its icon, ${line.gap} px away`)
              assert.isAtMost(line.right, viewport.width, `Copy link of ${file} is on the screen`)
            }
            yield* Effect.promise(() => copy.scrollIntoViewIfNeeded())
            yield* shoot(page, `${name}-01-message.png`)

            const tab = yield* pressed(page.context(), page, 'reports/weekly.html')
            const drawn = tab.frameLocator('iframe[data-file-page="page"]')
            yield* waitStep({ page: tab, step: 'the page ran its script', locator: drawn.locator('body[data-done="yes"]'), state: 'attached' })
            assert.strictEqual(yield* Effect.promise(() => drawn.locator('#total').innerText()), '42 runs')
            assert.deepStrictEqual(yield* Effect.promise(() => drawn.locator('[data-try]').allInnerTexts()), [
              'operation: refused',
              'request: refused',
              'socket: refused',
              'cookie: refused',
              'storage: refused',
              'app: refused',
            ])
            // Refused by the browser before the call leaves the page; its report of the last one may come after the script ends.
            yield* waitStep({
              page: tab,
              step: 'three calls refused by policy',
              locator: drawn.locator('body[data-blocked="connect-src connect-src connect-src"]'),
              state: 'attached',
            })
            assert.strictEqual(yield* Effect.promise(() => tab.title()), 'weekly.html')
            yield* shoot(tab, `${name}-02-page.png`)

            // Copy link gives an address of its own: pasted into a new tab it opens the same page.
            yield* Effect.promise(() => page.bringToFront())
            yield* Effect.promise(() => copy.click())
            yield* waitStep({
              page,
              step: 'the link is copied',
              locator: page.locator('[data-path-copy="reports/weekly.html"][data-tip="Copied"]').first(),
              state: 'visible',
            })
            const copied = yield* pastedIn(page)
            const pasted = yield* Effect.promise(() => page.context().newPage())
            yield* Effect.promise(() => pasted.goto(copied))
            const same = pasted.frameLocator('iframe[data-file-page="page"]')
            yield* waitStep({ page: pasted, step: 'the page behind the copied link', locator: same.locator('body[data-done="yes"]'), state: 'attached' })
            assert.strictEqual(yield* Effect.promise(() => same.locator('#total').innerText()), '42 runs')
            assert.strictEqual(copied, tab.url(), 'the address the press opens')
            yield* Effect.promise(() => pasted.close())

            // The files beside a page: its own are drawn, a link that leads out of the folders is refused like the page itself.
            const picture = yield* Effect.promise(() => tab.screenshot({ type: 'png' }))
            yield* fs.writeFile(path.join(reports, 'beside', 'own shot.png'), picture)
            yield* fs.writeFile(path.join(path.dirname(elsewhere), 'out.png'), picture)
            const together = yield* Effect.promise(() => page.context().newPage())
            yield* Effect.promise(() => together.goto(tab.url().replace('weekly.html', 'beside.html')))
            const inner = together.frameLocator('iframe[data-file-page="page"]')
            yield* waitStep({
              page: together,
              step: 'the page with its files',
              locator: inner.getByRole('heading', { name: 'Before and after' }),
              state: 'visible',
            })
            const widthOf = (id: string) =>
              Effect.promise(() =>
                inner.locator(`#${id}`).evaluate(async (image: HTMLImageElement) => {
                  await image.decode().catch(() => undefined)
                  return image.naturalWidth
                }),
              )
            assert.isAbove(yield* widthOf('own'), 0, 'its own picture is drawn')
            for (const id of ['out', 'gone', 'network']) assert.strictEqual(yield* widthOf(id), 0, `${id} is not drawn`)
            assert.strictEqual(
              yield* Effect.promise(() => inner.locator('h1').evaluate(heading => getComputedStyle(heading).color)),
              'rgb(0, 128, 0)',
              'its own style file applies',
            )
            assert.strictEqual(
              yield* Effect.promise(() => together.locator('[data-file-page="missing"] summary').innerText()),
              '3 pictures could not be loaded',
            )
            yield* shoot(together, `${name}-07-files-beside.png`)
            const line = together.locator('[data-file-page="missing"] summary')
            assert.isAtLeast((yield* Effect.promise(() => line.boundingBox()))?.height ?? 0, 44, 'a 44 px target')
            yield* Effect.promise(() => line.click())
            const list = together.locator('[data-file-page="missing"] li')
            yield* waitStep({ page: together, step: 'the list of missing files', locator: list.first(), state: 'visible' })
            assert.deepStrictEqual(yield* Effect.promise(() => list.allInnerTexts()), [
              'beside/out.png\nThis file is outside the folders this project shows.',
              'beside/gone.png\nThis file does not exist on the server.',
              `${url}/favicon.ico\nIt is on the network, which this page cannot reach.`,
            ])
            yield* shoot(together, `${name}-08-files-missing.png`)

            // A long address wraps in the list instead of widening the tab, and a script among the missing makes them files.
            yield* Effect.promise(() => together.goto(tab.url().replace('weekly.html', 'wide.html')))
            yield* waitStep({ page: together, step: 'the line of the second page', locator: line, state: 'visible' })
            assert.strictEqual(yield* Effect.promise(() => line.innerText()), '2 files could not be loaded')
            yield* Effect.promise(() => line.click())
            yield* waitStep({ page: together, step: 'the long address in the list', locator: list.first(), state: 'visible' })
            const widths = yield* Effect.promise(() =>
              together.locator('[data-file-page="missing"]').evaluate(box => ({
                list: box.scrollWidth - box.clientWidth,
                tab: document.documentElement.scrollWidth - innerWidth,
                path: Math.max(...[...box.querySelectorAll('li > div')].map(part => part.getBoundingClientRect().right)) - innerWidth,
              })),
            )
            assert.isTrue(widths.list <= 0 && widths.tab <= 0 && widths.path <= 0, `nothing scrolls sideways: ${JSON.stringify(widths)}`)
            yield* Effect.promise(() => together.close())

            const refused = yield* pressed(page.context(), page, 'reports/out.html')
            const notice = refused.locator('[data-file-page="refused"]')
            yield* waitStep({ page: refused, step: 'the refusal', locator: notice, state: 'visible' })
            assert.include(yield* Effect.promise(() => notice.innerText()), 'outside the folders')
            assert.strictEqual(yield* Effect.promise(() => notice.locator('[data-file-page="path"]').innerText()), elsewhere)
            assert.strictEqual(yield* Effect.promise(() => notice.locator('[data-file-page="folder"]').innerText()), path.dirname(elsewhere))
            assert.strictEqual(yield* Effect.promise(() => notice.getByRole('button', { name: 'Download' }).count()), 0, 'the server refuses it too')
            const copyPath = notice.getByRole('button', { name: 'Copy path' })
            if (viewport.touch === true) assert.isAtLeast((yield* Effect.promise(() => copyPath.boundingBox()))?.height ?? 0, 44, 'a 44 px button')
            yield* shoot(refused, `${name}-03-refused.png`)
            yield* Effect.promise(() => copyPath.click())
            yield* waitStep({ page: refused, step: 'the path is copied', locator: notice.getByRole('button', { name: 'Copied' }), state: 'visible' })
            assert.strictEqual(yield* pastedIn(refused), elsewhere, 'the whole path, where the file really is')
            yield* Effect.promise(() => notice.getByRole('button', { name: 'Copy folder' }).click())
            yield* waitStep({ page: refused, step: 'the folder is copied', locator: notice.getByRole('button', { name: 'Copied' }), state: 'visible' })
            const folder = yield* pastedIn(refused)
            assert.strictEqual(folder, path.dirname(elsewhere))

            // The step it names works: the link shows the setting, and with the folder added there the page opens.
            const address = refused.url()
            yield* Effect.promise(() => notice.getByRole('link', { name: 'Open Read roots' }).click())
            const setting = refused.locator('[data-key="tools.readRoots"]').first()
            yield* waitStep({ page: refused, step: 'the setting', locator: setting, state: 'visible', timeout: 60_000 })
            assert.include(yield* Effect.promise(() => setting.innerText()), 'Read roots', 'the row has the name the refusal gives it')
            const row = yield* Effect.promise(() => setting.boundingBox())
            assert.isTrue(row !== null && row.y >= 0 && row.y + 44 <= viewport.height, 'the link lands on the row, on the screen')
            yield* shoot(refused, `${name}-06-setting.png`)
            yield* owner('config.set', { key: 'tools.readRoots', value: [folder] })
            yield* Effect.promise(() => refused.goto(address))
            yield* waitStep({
              page: refused,
              step: 'the page once its folder is added',
              locator: refused.frameLocator('iframe[data-file-page="page"]').getByText('not yours'),
              state: 'visible',
            })
            yield* owner('config.unset', { key: 'tools.readRoots' })

            // A file the reads allow and no view draws: there Download delivers it.
            const plain = yield* pressed(page.context(), page, 'reports/raw.html')
            const download = plain.getByRole('button', { name: 'Download' })
            yield* waitStep({ page: plain, step: 'Download for a file with no preview', locator: download, state: 'visible' })
            const saved = yield* Effect.promise(async () => {
              const [file] = await Promise.all([plain.waitForEvent('download'), download.click()])
              return await file.path()
            })
            assert.deepStrictEqual([...(yield* fs.readFile(saved))], [...raw], 'the bytes of the file')

            // A picture that is not there says so in one line; once it is, Try again draws it where the box was.
            const box = page.locator('[data-part="embed-problem"]').filter({ hasText: chart })
            yield* waitStep({ page, step: 'why the picture is not shown', locator: box, state: 'visible' })
            assert.include(yield* Effect.promise(() => box.innerText()), 'This file does not exist on the server.')
            const again = box.getByRole('button', { name: 'Try again' })
            if (viewport.touch === true) assert.isAtLeast((yield* Effect.promise(() => again.boundingBox()))?.height ?? 0, 44, 'a 44 px button')
            // The next message can sit below a phone's fold: the picture shows the box, not the message above it.
            yield* Effect.promise(() => again.scrollIntoViewIfNeeded())
            yield* shoot(page, `${name}-04-no-picture.png`)
            yield* fs.writeFile(path.join(project, chart), yield* Effect.promise(() => tab.screenshot({ type: 'png' })))
            yield* Effect.promise(() => again.click())
            const shown = page.locator(`[data-part="embed-image"][data-embed="${chart}"] img`)
            yield* waitStep({ page, step: 'the picture after Try again', locator: shown, state: 'visible' })
            const width = yield* Effect.promise(() => shown.evaluate(async (image: HTMLImageElement) => (await image.decode(), image.naturalWidth)))
            assert.isAbove(width, 0, 'the picture is drawn, not its empty box')
            yield* shoot(page, `${name}-05-tried-again.png`)
          }

          assert.notInclude(yield* owner('threads.list', {}), 'stolen', 'the page started nothing on the server')
          assert.deepStrictEqual(pageErrors, [], 'no page error')
        }).pipe(Effect.scoped),
      // Builds the web UI into the CLI bundle, boots a real `notre serve` and signs in twice.
      300_000,
    )
  })
})
