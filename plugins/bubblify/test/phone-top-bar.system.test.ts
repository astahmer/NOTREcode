import { assert, describe, it } from '@effect/vitest'
import { notreCli, openSession, phone, platform, runPageCommand, seeVisible } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The phone's top bar sits on the content's gutter (views-and-projects VP22). The strip over the shown panel (`shell.phone-lead`:
 * the project chip, then the WebMCP pairing strip) used to start 4 px and 8 px from the screen's edge while the thread's header
 * title, its list and the More sheet start 16 px in, so the top of every phone screen read as a different column from what
 * it sat over (iOS Mail and Notes, Linear and Slack on a phone start the bar's first item on the list's own edge).
 *
 * The test measures left edges as data at 390 px: the chip's bubble and the pairing glyph against the header title, on the
 * new-thread page and on an open thread, with All and with a project scoped. Red-first: the bubble started at 4 and the
 * pairing glyph at 8 against a title at 16.
 */
const left = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(node => {
        const box = node.getBoundingClientRect()
        return { left: Math.round(box.left), height: Math.round(box.height) }
      }),
  )

describe('web: the phone top bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'starts the chip and the pairing strip on the header title’s left edge, on 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, home } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* notreCli(home, ['projects', 'add', project])
          const created = yield* notreCli(home, ['threads', 'new', 'Fix the login redirect', '--project', project])
          yield* notreCli(home, ['threads', 'send', created.split('\n')[0]?.trim() ?? '', 'The login redirect loops on Safari.'])
          yield* notreCli(home, ['plugins', 'enable', 'bubblify'])

          const page = yield* open(phone)
          yield* runPageCommand({ page, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeVisible(page, '[data-scope-chip=""]', 30_000)
          yield* seeVisible(page, '[data-webmcp-pairing]:not([data-webmcp-hidden="true"])', 30_000)
          yield* seeVisible(page, '#thread-title', 30_000)

          const measure = Effect.fn('top bar measure')(function* (screen: string) {
            const title = yield* left(page, '#thread-title')
            const chip = yield* left(page, '[data-scope-chip] [data-part="chip-bubble"]')
            const target = yield* left(page, '[data-scope-chip]')
            const glyph = yield* left(page, '[data-webmcp-pairing] > span:first-child')
            assert.strictEqual(chip.left, title.left, `${screen}: the chip's bubble starts where the header title does`)
            assert.strictEqual(glyph.left, title.left, `${screen}: the pairing glyph starts where the header title does`)
            assert.isAtLeast(target.height, 44, `${screen}: the chip stays a 44 px target`)

            return { title: title.left, chip: chip.left, glyph: glyph.left }
          })

          const all = yield* measure('new thread, All')
          assert.strictEqual(all.title, 16, 'the header gutter is the 16 px spacing step')

          // An open thread, with its project scoped: the chip names it and the bar stays on the same edge.
          yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
          yield* Effect.promise(() => page.locator('#thread-list li').first().click())
          yield* Effect.promise(() => page.locator('#thread-title', { hasText: 'Fix the login redirect' }).first().waitFor({ timeout: 20_000 }))
          yield* measure('open thread, All')
          yield* Effect.promise(() => page.locator('[data-scope-chip]').click())
          yield* Effect.promise(() => page.locator(`#sidebar [data-project-bubble="${project}"]`).click())
          yield* seeVisible(page, `[data-scope-chip="${project}"]`, 20_000)
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* measure('open thread, project scoped')
        }),
      300_000,
    )
  })
})
