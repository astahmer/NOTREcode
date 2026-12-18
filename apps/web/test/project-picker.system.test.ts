import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { openFolds } from '@notrecode/web-testing/folds'
import { fill, notreCli, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * t3code's projects (owner round 12, item 15): Add project browses the server's folders by typed path, the folder joins
 * the thread list as a project with its own `+`, and a thread started there runs in it — the scripted turn reads a file
 * only that folder holds. The new-thread page's folder chip shows where a thread will run and picks another.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const turns = [{ toolCalls: [{ id: 'c1', name: 'fs_read', params: { path: 'ACME.md' } }] }, { text: ['Read the acme notes.'] }]

/** The picker is placed once the kit wrote its anchor's size on the positioner. */
const placed = (mode: string) => {
  const popup = document.querySelector(`[data-project-picker="${mode}"]`)
  return popup instanceof HTMLElement && popup.parentElement !== null && popup.parentElement.style.getPropertyValue('--anchor-width') !== ''
}

describe('web: start a thread in any folder', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'adds a folder through the picker, starts a thread in it from its project, and the thread works there',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          // The server's home: a scratch one, so the browser only ever lists folders this test made.
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'project-picker-home-' }))
          const project = path.join(home, 'dev', 'acme-app')
          yield* fs.makeDirectory(path.join(project, '.git'), { recursive: true })
          yield* fs.makeDirectory(path.join(home, 'dev', 'acme-docs'), { recursive: true })
          yield* fs.makeDirectory(path.join(home, 'dev', 'notes'), { recursive: true })
          yield* fs.writeFileString(path.join(project, 'ACME.md'), 'acme only lives here\n')
          // The server's own project, which holds no ACME.md: a read that finds it ran in the thread's folder.
          const server = path.join(home, 'server-root')
          yield* fs.makeDirectory(server, { recursive: true })
          const session = yield* openSession(JSON.stringify(turns), { devArgs: ['--project', server], env: { HOME: home } })
          const page = yield* session.open(desktop)

          // A server with a project opens its sidebar on Version control: `?view=threads` names the thread list.
          yield* Effect.promise(() => page.goto(new URL('/?view=threads', page.url()).href))
          yield* seeVisible(page, '#thread-filters', 15_000)
          // Add project sits in the View menu (toolbar council 2026-12-18): a typed path lists its folders, Enter opens
          // the one the name matches, Enter again adds it.
          yield* Effect.promise(() => page.locator('#thread-filters').click())
          yield* Effect.promise(() => page.locator('[data-list-option="view:add-project"]').click())
          yield* Effect.promise(() => page.waitForFunction(placed, 'add', { timeout: 10_000 }))
          yield* fill(page, '#add-project-search', '~/dev/')
          yield* seeVisible(page, `[data-folder-option="open:${project}"]`, 10_000)
          yield* session.paths.shoot(page, 'project-picker/add-project-desktop.png')
          yield* fill(page, '#add-project-search', '~/dev/acme-a')
          yield* seeVisible(page, `[data-folder-option="open:${project}"]`, 10_000)
          yield* press(page, '#add-project-search', 'Enter')
          yield* seeText(page, '[data-project-picker="add"]', 'Add ~/dev/acme-app')
          yield* press(page, '#add-project-search', 'Enter')
          // The list groups by project, and the folder has its header (no thread yet) with its own +.
          yield* seeVisible(page, `[data-project="${project}"]`, 10_000)
          assert.strictEqual(new URL(page.url()).searchParams.get('p.threads.group'), 'project')
          assert.include(yield* notreCli(session.home, ['projects', 'list']), project)

          yield* Effect.promise(() => page.locator(`[data-project-new="${project}"]`).click())
          yield* seeVisible(page, `[data-part="start-bar-row"] [data-project-chip="${project}"]`, 10_000)
          yield* session.paths.shoot(page, 'project-picker/new-thread-in-project-desktop.png')

          // The chip lists no folder (a plain chat), the recent projects and the server's own folder as one of them.
          yield* Effect.promise(() => page.locator(`[data-part="start-bar-row"] [data-project-chip="${project}"]`).click())
          yield* Effect.promise(() => page.waitForFunction(placed, 'choose', { timeout: 10_000 }))
          yield* seeVisible(page, `[data-folder-option="pick:${project}"]`, 10_000)
          yield* seeVisible(page, '[data-folder-option="none"]', 10_000)
          yield* seeVisible(page, `[data-folder-option="pick:${server}"]`, 10_000)
          yield* session.paths.shoot(page, 'project-picker/folder-chip-desktop.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          yield* fill(page, '#message-draft', 'Read the acme notes')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Read the acme notes.')
          yield* openFolds(page)
          yield* Effect.promise(() => page.locator('[data-part="tool-head"]').first().click())
          // The read resolved against the thread's folder: the file exists nowhere else.
          yield* seeText(page, '[data-tool-body="fs.read"]', 'acme only lives here')
          const listed = yield* notreCli(session.home, ['threads', 'list', '--json'])
          assert.include(listed, project, 'threads.list records the thread in the folder')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, a scripted turn with one tool call and two CLI reads.
      120_000,
    )

    it.effect(
      'on a phone the folder chip opens a bottom sheet with the recent projects',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'project-picker-phone-' }))
          const project = path.join(home, 'dev', 'acme-app')
          yield* fs.makeDirectory(project, { recursive: true })
          const session = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { env: { HOME: home } })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.open(phone)
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor({ timeout: 15_000 }))
          // A phone keeps the folder chip in the start bar under the composer; it opens the picker as a sheet.
          yield* Effect.promise(() => page.locator('[data-part="start-bar-row"] [data-project-chip]').tap())
          yield* seeVisible(page, `[data-folder-option="pick:${project}"]`, 10_000)
          const box = yield* Effect.promise(() => page.locator('[data-project-picker="choose"]').boundingBox())
          assert.isNotNull(box)
          assert.strictEqual(Math.round((box?.x ?? -1) + (box?.width ?? 0)), phone.width, 'the sheet spans the phone’s width')
          yield* session.paths.shoot(page, 'project-picker/folder-chip-phone.png')
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).tap())
          yield* seeText(page, '[data-part="start-bar-row"] [data-project-chip]', 'acme-app')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium and one CLI write.
      90_000,
    )
  })
})
