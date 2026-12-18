import { assert, describe, it } from '@effect/vitest'
import { openSession, platform, type Viewport, waitStep } from '@notrecode/web-testing'
import { chromium, type Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schedule } from 'effect'

/**
 * A link pressed in the installed web app, on the real dev app: an app installed from Chrome is a Chrome window, so its
 * links opened there whatever the default browser was. `BROWSER` names a stub that records the address. In an ordinary
 * tab the same link stays the browser's.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const address = 'https://links.test/page?a=1&b=2'

/** The page in an installed app's window: `--app` is one, and only the full Chromium (its new headless mode) draws it. */
const installedApp = (url: string) =>
  Effect.acquireRelease(
    Effect.promise(() => chromium.launchPersistentContext('', { channel: 'chromium', args: [`--app=${url}`] })),
    context => Effect.promise(() => context.close()),
  ).pipe(
    Effect.flatMap(context =>
      Effect.promise(async () => {
        const page = context.pages()[0] ?? (await context.waitForEvent('page'))
        assert.isTrue(await page.evaluate(`matchMedia('(display-mode: standalone)').matches`))
        return page
      }),
    ),
  )

/** The page's window in full screen, as the green button puts it. */
const fullScreen = (page: Page) =>
  Effect.promise(async () => {
    const devtools = await page.context().newCDPSession(page)
    const { windowId } = await devtools.send('Browser.getWindowForTarget')
    await devtools.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } })
    await page.waitForFunction(`matchMedia('(display-mode: fullscreen)').matches`)
  })

/** Puts a link to another site on the page once its listener is up, and answers that site here. */
const withLink = (page: Page) =>
  Effect.gen(function* () {
    yield* waitStep({
      page,
      step: 'the page listens for links',
      locator: page.locator('[data-part="host-open-links"][data-listening="true"]'),
      state: 'attached',
    })
    yield* Effect.promise(async () => {
      await page.context().route('https://links.test/**', route => route.fulfill({ body: 'ok' }))
      await page.evaluate(
        `document.body.insertAdjacentHTML('beforeend', '<a id="probe" style="position:fixed;top:0;left:0;z-index:9999" target="_blank" rel="noopener" href="${address}">probe</a>')`,
      )
    })
  })

describe('links in the installed app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'open in the default browser, and in a new tab of this browser in an ordinary tab',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-links-' })
          const argv = path.join(home, 'argv.txt')
          const browser = path.join(home, 'browser')
          yield* fs.writeFileString(browser, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${argv}"\n`)
          yield* fs.chmod(browser, 0o755)
          const { open } = yield* openSession(JSON.stringify([{ text: ['ok'] }]), { env: { NOTRECODE_WEB_OWNER: '1', BROWSER: browser } })

          const tab = yield* open(desktop)
          yield* withLink(tab)
          const opened = yield* Effect.promise(async () => {
            const [beside] = await Promise.all([tab.context().waitForEvent('page'), tab.locator('#probe').click()])
            await beside.waitForURL(address)
            return beside.url()
          })
          assert.strictEqual(opened, address)
          assert.isFalse(yield* fs.exists(argv), 'an ordinary tab keeps its own links')

          const app = yield* installedApp(tab.url())
          yield* withLink(app)
          /** Presses the link once it names `url`; the stub writes the file once the server ran it: the file is the signal. */
          const openedBy = (url: string) =>
            Effect.gen(function* () {
              yield* Effect.promise(async () => {
                await app.locator('#probe').evaluate((link, href) => link.setAttribute('href', href), url)
                await app.locator('#probe').click()
              })
              return yield* fs.readFileString(argv).pipe(
                Effect.filterOrFail(text => text.endsWith(`${url}\n`)),
                Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
              )
            })
          assert.strictEqual(yield* openedBy(address), `${address}\n`)
          // notrecode's own address, as an answer writes it: excluded at first, so it opened in the app's own browser.
          const own = `${new URL(app.url()).origin}/?from=answer`
          assert.strictEqual(yield* openedBy(own), `${address}\n${own}\n`)
          // The app's window in full screen no longer says `standalone`.
          yield* fullScreen(app)
          const inFullScreen = `${address}&full=1`
          assert.strictEqual(yield* openedBy(inFullScreen), `${address}\n${own}\n${inFullScreen}\n`)
          assert.strictEqual(app.context().pages().length, 1, 'no tab opened beside it')
        }).pipe(Effect.scoped),
      // Boots the dev app and a browser.
      120_000,
    )
  })
})
