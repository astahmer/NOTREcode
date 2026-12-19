import { describe, it } from '@effect/vitest'
import { desktop, notreCli, openSession, phone, platform, runPageCommand, seeVisible, shootInto } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A new thread opens on the project the bubbles chose (views-and-projects VP24), on 1280 and 390 px: with a project
 * scoped, New thread opens with that project's folder already in the composer's folder chip; with All it starts on
 * "No folder" as before. The chip is what the person reads, so the test reads it.
 * Red-first: the chip said "No folder" whatever project was scoped.
 */
const folderChip = (page: Page) => page.locator('[id^="thread-folder"]:visible').first()

const seeFolder = (page: Page, expected: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      want => {
        const chip = [...document.querySelectorAll('[id^="thread-folder"]')].find(node => node.getClientRects().length > 0)
        return chip?.textContent?.trim() === want
      },
      expected,
      { timeout: 30_000 },
    ),
  ).pipe(Effect.tapError(() => Effect.promise(() => folderChip(page).textContent())))

describe('web: a new thread opens on the scoped project', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the scoped project’s folder in the composer, on 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, home } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          const other = path.join(home, '..', 'lib')
          for (const folder of [project, other]) {
            yield* fs.makeDirectory(folder, { recursive: true })
            yield* notreCli(home, ['projects', 'add', folder])
          }
          yield* notreCli(home, ['plugins', 'enable', 'bubblify'])
          const root = path.resolve(import.meta.dirname, '..', '..', '..')
          const shot = shootInto({ directory: path.join(root, 'plugins', 'bubblify', 'artifacts') })

          // 1280: the rail's bubble, then New thread.
          const wide = yield* open(desktop)
          yield* runPageCommand({ page: wide, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeVisible(wide, `[data-bubblify="rail"] [data-project-bubble="${project}"]`, 30_000)
          yield* Effect.promise(() => wide.locator(`[data-bubblify="rail"] [data-project-bubble="${project}"]`).click())
          yield* runPageCommand({ page: wide, command: 'page.thread.new', input: {} })
          yield* seeFolder(wide, 'app')
          yield* shot(wide, 'new-thread-folder-desktop.png')
          // All: the next new thread starts on no folder again.
          yield* Effect.promise(() => wide.locator('[data-bubblify="rail"] [data-project-bubble=""]').click())
          yield* runPageCommand({ page: wide, command: 'page.thread.new', input: { group: 'g1' } })
          yield* seeFolder(wide, 'No folder')
          // The person's own pick sticks: the folder picker is the composer's own, this test only reads the chip.

          // 390: the chip opens the More sheet, a bubble press closes it, New thread opens on the folder.
          const narrow = yield* open(phone)
          yield* runPageCommand({ page: narrow, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeVisible(narrow, '[data-scope-chip]', 30_000)
          yield* Effect.promise(() => narrow.locator('[data-scope-chip]').click())
          yield* Effect.promise(() => narrow.locator(`#sidebar [data-project-bubble="${other}"]`).click())
          yield* seeVisible(narrow, `[data-scope-chip="${other}"]`, 20_000)
          yield* runPageCommand({ page: narrow, command: 'page.thread.new', input: {} })
          yield* seeFolder(narrow, 'lib')
          yield* shot(narrow, 'new-thread-folder-phone.png')
        }),
      300_000,
    )
  })
})
