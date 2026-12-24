import { assert, describe, it } from '@effect/vitest'
import { chromium, type Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { platform, servedBundle, setupLeft, startOwnedServe } from '../src/index.ts'

/**
 * A page whose code cannot be fetched (the server restarts, the network drops) says so and goes on; it was left empty for
 * good. One real server, and one page per case that cuts named files off, as a connection refused does.
 */
interface Cut {
  readonly page: Page
  /** Which files are refused from now on, by path. */
  readonly refuse: (cut: (path: string) => boolean) => void
  readonly refused: ReadonlyArray<string>
}

const cases: ReadonlyArray<{ readonly name: string; readonly cut: (path: string) => boolean; readonly see: (cut: Cut) => Promise<void> }> = [
  {
    name: 'a tab is pressed while the server is away',
    cut: () => false,
    see: async ({ page, refuse, refused }) => {
      const tab = page.locator('[role="tab"]').first()
      await tab.waitFor()
      refuse(() => true)
      const box = await tab.boundingBox()
      assert.isNotNull(box)
      const at = { x: (box?.x ?? 0) + 10, y: (box?.y ?? 0) + 10 }
      await page.mouse.move(at.x, at.y)
      await page.mouse.down()
      // The page listens for moves once the press reached the layout, so the button stays down until the drag asks for its code.
      const asked = () => refused.some(file => file.includes('/dom-'))
      for (let step = 0; step < 500 && !asked(); step += 1) await page.mouse.move(at.x + 60 + (step % 20), at.y + 40)
      assert.isTrue(asked(), `the drag asked for its code; refused: ${refused.join(', ')}`)
      // Letting go ends the drag and drops the load with it: the page says so to a person still dragging.
      await page.getByText('A part of the page could not load.').waitFor()
      await page.mouse.up()
      assert.isTrue(await tab.isVisible(), 'the page stays drawn')
    },
  },
  {
    name: 'the layout keys are cut off as the page starts',
    cut: path => path.includes('/keys-'),
    see: async ({ page }) => {
      await page.getByText('A part of the page could not load.').waitFor()
      await page.locator('[role="tab"]').first().waitFor()
    },
  },
  {
    name: 'the code that compares contracts is cut off as the page starts',
    cut: path => path.includes('/contract-documents-'),
    see: async ({ page }) => {
      // The page reloads by itself once and is refused again: each load takes 8 s of tries before it can know.
      await page.locator('#connection-notice[data-status="update"]').waitFor({ timeout: 90_000 })
    },
  },
  {
    name: 'the screen that names a failed start is cut off too',
    cut: path => /\/(?:page-views|boot-failure)-/u.test(path),
    see: async ({ page }) => {
      await page.getByText('This page could not start').waitFor()
    },
  },
  {
    name: 'the first module is cut off, then the server is back',
    cut: path => /\/index-[^/]*\.js$/u.test(path),
    see: async ({ page, refuse }) => {
      await page.locator('[data-start-failed]').waitFor()
      refuse(() => false)
      await page.locator('[role="tab"]').first().waitFor()
    },
  },
]

describe('web: code that cannot be fetched never leaves the page empty', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the page says what happened, or starts by itself',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-blank-' })
          const home = path.join(scratch, 'home')
          const project = path.join(scratch, 'project')
          for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(setupLeft({}), null, 2)}\n`)
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          const serve = yield* startOwnedServe({ bundle, home, cwd: project, env: { NOTRECODE_SHARED_SERVER: 'off' } })
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const outcomes = yield* Effect.forEach(
            cases,
            each =>
              Effect.promise(async () => {
                const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
                const page = await context.newPage()
                const refused: Array<string> = []
                let cut = each.cut
                await page.route('**/assets/**', route => {
                  const file = new URL(route.request().url()).pathname
                  if (!cut(file)) return route.continue()
                  refused.push(file)
                  return route.abort('connectionrefused')
                })
                await page.goto(serve.url)
                const seen = await each
                  .see({
                    page,
                    refused,
                    refuse: next => {
                      cut = next
                    },
                  })
                  .then(
                    () => 'as expected',
                    async (error: unknown) => `${String(error).slice(0, 300)}; the page shows: ${(await page.locator('body').innerText()).slice(0, 300)}`,
                  )
                const outcome = { name: each.name, seen, cutOff: refused.length > 0 }
                await context.close()
                return outcome
              }),
            { concurrency: cases.length },
          )
          assert.deepStrictEqual(
            outcomes,
            cases.map(each => ({ name: each.name, seen: 'as expected', cutOff: true })),
          )
        }).pipe(Effect.scoped),
      // Starts the built server and a browser, and a part's five tries take 8 s before the page says that it failed.
      180_000,
    )
  })
})
