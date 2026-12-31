import { assert, describe, it } from '@effect/vitest'
import { chromium, devices, type Page } from '@playwright/test'
import { Clock, Context, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import {
  openMenu,
  platform,
  seeAttached,
  seeVisible,
  servedBundle,
  setupLeft,
  startServe,
  unfoldSettingsTo,
  type Viewport,
} from '@notrecode/web-plugin/testing'
import { makeWebStore } from '../src/store.ts'

/**
 * The optional phone lock, through a real `notre serve` and a phone browser: a person sets four digits and a delay in
 * Settings, the unused phone locks by itself with nothing of the app left in the page, its stored session is refused by
 * the server meanwhile, and the PIN opens it where it was. A computer signed in as the same person never locks and turns
 * a forgotten PIN off. `NOTRECODE_SCREENSHOTS=1` writes `plugins/web-auth/artifacts/{desktop,phone}-0{4,5}-phone-lock*.png`.
 */
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const ownerToken = 'owner-token-phone-lock'
const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), animations: 'disabled' }))
  })

const Link = Schema.Struct({ link: Schema.String })
const mintLink = (url: string) =>
  Effect.promise(async () => {
    const response = await fetch(`${url}/invoke/web.signIn`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ origin: url }),
    })
    const body = await response.text()
    assert.strictEqual(response.status, 200, body)
    return Schema.decodeUnknownSync(Schema.fromJsonString(Link))(body).link
  })

const openPhoneLock = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openMenu(page, viewport)
    yield* Effect.promise(() => page.getByRole('button', { name: 'Settings', exact: true }).click())
    yield* seeVisible(page, '[aria-label="Settings sections"]', 20_000)
    const section = page.getByRole('tab', { name: 'Phone lock' })
    yield* Effect.promise(() => unfoldSettingsTo(page, section))
    yield* Effect.promise(() => section.click())
    yield* seeVisible(page, '#phone-lock-form', 20_000)
  })

const connected = (page: Page) => seeAttached(page, '#connection[data-status="connected"]')

/** A scratch `notre serve` and a browser, and how a person signs a phone or a computer in to it. */
const served = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-phone-lock-' })
  const home = path.join(scratch, 'home')
  const project = path.join(scratch, 'project')
  for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.writeFileString(
    path.join(home, 'config.json'),
    JSON.stringify(
      setupLeft({
        participant: { id: 'owner', kind: 'human' },
        server: {
          host: '127.0.0.1',
          port: 0,
          expose: ['@default', '@ui', '@admin'],
          tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
        },
      }),
    ),
  )
  const bundle = path.join(yield* servedBundle, 'notre.mjs')
  const serve = yield* Effect.acquireRelease(startServe({ bundle, home, cwd: project, env: { NOTRECODE_SECRET_OWNER: ownerToken } }), ({ child }) =>
    child.kill().pipe(Effect.ignore),
  )
  const browser = yield* Effect.acquireRelease(
    Effect.promise(() => chromium.launch()),
    instance => Effect.promise(() => instance.close()),
  )

  /**
   * A minute in which nobody touches the phone, without waiting for it: the server reads the last use from its own
   * database, so the plugin's store moves that back, and the page reads its own clock, so that moves on.
   */
  const unusedMinute = Effect.fn('a minute nobody uses the phone')(function* (page: Page) {
    const sql = Context.get(yield* Layer.build(SqlitePlatform.open({ filename: path.join(home, 'data', 'notrecode.sqlite') })), SqlClient.SqlClient)
    const store = makeWebStore(sql, { idleHours: 1, deviceDays: 1 })
    const [session, ...others] = yield* store.list({ now: yield* Clock.currentTimeMillis })
    if (session === undefined || others.length > 0) throw new Error('one phone is signed in, and nothing else')
    const phoneSession = yield* store.findSession(session.id)
    if (phoneSession === null) throw new Error('the signed-in phone has no session row')
    yield* store.phonePins.setActive({ id: session.id, at: phoneSession.activeAt - 61_000 })
    yield* Effect.promise(() => page.clock.fastForward(61_000))
  }, Effect.scoped)

  const open = Effect.fn('open a signed-in page')(function* (viewport: Viewport) {
    const page = yield* Effect.promise(() =>
      browser.newPage({
        viewport: { width: viewport.width, height: viewport.height },
        reducedMotion: 'reduce',
        hasTouch: viewport.touch === true,
        isMobile: viewport.touch === true,
        ...(viewport.touch === true ? { userAgent: devices['iPhone 13'].userAgent } : {}),
      }),
    )
    yield* Effect.promise(() => page.clock.install())
    const link = yield* mintLink(serve.url)
    yield* Effect.promise(() => page.goto(link))
    yield* connected(page)

    return page
  })

  return { open, unusedMinute }
})

const turnOn = (page: Page, minutes: string) =>
  Effect.gen(function* () {
    yield* openPhoneLock(page, phone)
    assert.include(yield* Effect.promise(() => page.locator('#phone-lock-state').innerText()), 'Disabled', 'the lock is optional: off until a PIN is set')
    yield* Effect.promise(() => page.fill('#phone-lock-new', '4821'))
    yield* Effect.promise(() => page.fill('#phone-lock-again', '4821'))
    yield* Effect.promise(() => page.fill('#phone-lock-minutes', minutes))
    yield* shoot(page, 'phone-04-phone-lock-settings.png')
    yield* Effect.promise(() => page.click('#phone-lock-save'))
    yield* Effect.promise(() => page.getByText('Enabled: your phones lock after').waitFor())
  })

const callStatus = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(async () => {
      const { token } = JSON.parse(globalThis.localStorage.getItem('notrecode.session') ?? '{}')
      const answer = await fetch('/invoke/threads.list', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })
      return answer.status
    }),
  )

describe('web: the phone lock', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a phone nobody touches locks by itself after the chosen minute, and its PIN opens it where it was',
      () =>
        Effect.gen(function* () {
          const { open, unusedMinute } = yield* served
          const page = yield* open(phone)
          yield* turnOn(page, '1')
          assert.strictEqual(yield* callStatus(page), 200)
          yield* unusedMinute(page)
          // Nobody touches it: the page itself notices and draws the PIN screen, with the app gone from the document.
          yield* seeVisible(page, '#phone-lock', 20_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator('#connection').count()), 0, 'nothing of the app is behind the PIN screen')
          assert.strictEqual(yield* callStatus(page), 401, 'the server refuses the locked session, not only the page')
          yield* Effect.promise(() => page.fill('#phone-lock-pin', '4821'))
          yield* connected(page)
          // Settings is still open on the same section; a phone shows the section list after any reload.
          yield* seeVisible(page, '[role="tab"][aria-selected="true"]:has-text("Phone lock")', 20_000)
        }).pipe(Effect.scoped),
      // Justified: one served bundle (shared per run), a `notre serve` and one page.
      120_000,
    )

    it.effect(
      'Lock now stands across a reload and a wrong PIN; a computer never locks and turns a forgotten PIN off',
      () =>
        Effect.gen(function* () {
          const { open } = yield* served
          const page = yield* open(phone)
          yield* turnOn(page, '5')
          yield* Effect.promise(() => page.click('#phone-lock-now'))
          yield* seeVisible(page, '#phone-lock', 20_000)
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, '#phone-lock', 20_000)
          yield* Effect.promise(() => page.fill('#phone-lock-pin', '0000'))
          yield* Effect.promise(() => page.getByRole('alert').getByText('that PIN is not right').waitFor())
          yield* shoot(page, 'phone-05-phone-lock.png')

          const computer = yield* open(desktop)
          yield* openPhoneLock(computer, desktop)
          assert.strictEqual(yield* Effect.promise(() => computer.locator('#phone-lock-current').count()), 0, 'a desktop browser needs no current PIN')
          yield* shoot(computer, 'desktop-04-phone-lock-settings.png')
          yield* Effect.promise(() => computer.click('#phone-lock-off'))
          yield* Effect.promise(() => computer.getByText('Disabled: your phones never ask for a PIN.').waitFor())
          yield* Effect.promise(() => page.reload())
          yield* connected(page)
        }).pipe(Effect.scoped),
      // Justified: one served bundle (shared per run), a `notre serve` and two pages.
      120_000,
    )
  })
})
