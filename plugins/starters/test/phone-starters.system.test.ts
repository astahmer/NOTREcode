import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The project's starter tasks on a phone's new-thread screen (idea from #136): three rows a thumb can press above the
 * message box, on by default there and nowhere else. A press writes the box and sends nothing. What each row says is
 * `starters.test.ts`'s and the island's own states are `starters-ui.effect.test.ts`'s; this holds the served page.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/starters/artifacts/phone-starters/`; the `-off` pictures hide the item in the
 * page's regions, which is the screen as it was before.
 */
const artifacts = `${import.meta.dirname}/../artifacts`
const phone = (colorScheme: 'light' | 'dark'): Viewport => ({ name: `phone-${colorScheme}`, width: 390, height: 844, colorScheme, touch: true })
const desktop = (colorScheme: 'light' | 'dark'): Viewport => ({ name: `desktop-${colorScheme}`, width: 1280, height: 800, colorScheme })
const starters = '[data-part="starters"] [data-starter]'

/** Keeps the page's question for the tasks from the server until `ask` is called. */
const holdStarters = Effect.fn('hold starters')(function* (page: Page) {
  const held: Array<() => void> = []
  yield* Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        const server = ws.connectToServer()
        ws.onMessage(message => {
          if (String(message).includes('starters.list')) held.push(() => server.send(message))
          else server.send(message)
        })
        server.onMessage(message => ws.send(message))
      },
    ),
  )

  return { held, ask: Effect.sync(() => held.splice(0).forEach(send => send())) }
})

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor())

describe('web: a phone’s new-thread screen suggests a first task', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'three 44 px rows above the message box fill it on a press and send nothing; a wide page draws none',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'phone-starters-' }))
          const project = path.join(home, 'dev', 'storefront')
          yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
          yield* fs.writeFileString(path.join(project, 'package.json'), JSON.stringify({ name: 'storefront', scripts: { test: 'vitest run' } }))
          yield* fs.writeFileString(path.join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n')
          yield* fs.writeFileString(path.join(project, 'README.md'), '# Storefront\n\nThe shop.\n')
          yield* fs.writeFileString(path.join(project, 'src', 'cart.ts'), '// TODO: keep the cart after a sign-in\nexport const cart = []\n')
          const session = yield* openSession('[]', { artifacts, env: { HOME: home }, devArgs: ['--project', project] })
          const hide = (hidden: ReadonlyArray<string>) => session.invoke('config.set', { key: 'web.regions', value: { 'thread.composer': { hidden } } })

          for (const scheme of ['light', 'dark'] as const) {
            yield* hide(['starters.tasks'])
            const before = yield* session.open(phone(scheme))
            yield* ready(before)
            yield* seeVisible(before, '#message-draft')
            assert.strictEqual(yield* Effect.promise(() => before.locator(starters).count()), 0, 'Settings › Page regions hides the rows')
            yield* session.paths.shoot(before, `phone-starters/new-thread-phone-${scheme}-off.png`)
            yield* Effect.promise(() => before.close())

            yield* hide([])
            const page = yield* session.open(phone(scheme))
            yield* ready(page)
            yield* seeText(page, starters, 'Run the test suite')
            const rows = page.locator(starters)
            const boxes = yield* Effect.promise(() => rows.evaluateAll(all => all.map(each => each.getBoundingClientRect().toJSON())))
            assert.lengthOf(boxes, 3)
            for (const box of boxes) assert.isTrue(box.height >= 44 && box.left >= 0 && box.right <= 390, JSON.stringify(box))
            yield* session.paths.shoot(page, `phone-starters/new-thread-phone-${scheme}.png`)

            if (scheme === 'light') {
              yield* Effect.promise(() => rows.first().tap())
              const draft = yield* Effect.promise(() =>
                page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value || false).then(at => at.jsonValue()),
              )
              assert.include(String(draft), 'pnpm', 'the press writes the task')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-thread-empty="true"]').count()), 1, 'and starts no thread')
              yield* session.paths.shoot(page, 'phone-starters/new-thread-phone-light-picked.png')
              // The keyboard reaches a row and presses it as any button.
              yield* Effect.promise(async () => {
                await page.locator('#message-draft').fill('')
                await rows.nth(1).focus()
                await page.keyboard.press('Enter')
                await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value.includes('src/cart.ts'))
              })
            }

            const wide = yield* session.open(desktop(scheme))
            yield* ready(wide)
            yield* seeVisible(wide, '#message-draft')
            assert.strictEqual(yield* Effect.promise(() => wide.locator('[data-part="starters"]').count()), 0, 'a wide page keeps its screen')
            yield* session.paths.shoot(wide, `phone-starters/new-thread-desktop-${scheme}.png`)
          }

          // The box never waits for the tasks: with their question held back it draws and takes a draft, and they join later.
          const waiting = yield* session.open(phone('light'))
          const link = yield* holdStarters(waiting)
          yield* Effect.promise(() => waiting.reload())
          yield* ready(waiting)
          yield* Effect.promise(() => waiting.locator('#message-draft').fill('typed before the tasks came'))
          yield* Effect.promise(() => waiting.locator('[data-starters="loading"]').waitFor({ state: 'attached' }))
          assert.strictEqual(yield* Effect.promise(() => waiting.locator(starters).count()), 0)
          assert.isAbove(link.held.length, 0, 'the question was held')
          yield* link.ask
          yield* seeText(waiting, starters, 'Run the test suite')
          const kept = yield* Effect.promise(() => waiting.evaluate(() => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value))
          assert.strictEqual(kept, 'typed before the tasks came')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      { timeout: 180_000 },
    )
  })
})
