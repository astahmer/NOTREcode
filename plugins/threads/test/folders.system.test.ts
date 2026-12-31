import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { liveTimeout, openSession, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = `${import.meta.dirname}/../artifacts`

/**
 * Folders in the thread list, by a person's own gestures: a row's menu makes the first folder, a pointer drag files a row
 * and nests a folder, a folder's `+` starts a thread inside it, and a reload shows the same. On a phone the menus do it.
 * Screenshots under `plugins/threads/artifacts/folders/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const Made = Schema.Struct({ id: Schema.String })

const row = (id: string) => `#threads [data-thread="${id}"]`
const inFolder = (folder: string, thread: string) => `#threads [data-folder="${folder}"] [data-thread="${thread}"]`
const head = (folder: string) => `#threads [data-folder="${folder}"] [data-part="folder-head"]`

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).click())
/** A pointer drag, as a person's: Playwright's own starts Chromium's native HTML5 drag. */
const drag = (page: Page, from: string, onto: string) => Effect.promise(() => page.locator(from).dragTo(page.locator(onto)))
const byFolder = (page: Page) => Effect.promise(() => page.goto(new URL('/?view=threads&p.threads.group=folder', page.url()).href))

const started = Effect.gen(function* () {
  const session = yield* openSession(JSON.stringify([{ text: ['On it.'] }]), { artifacts })
  const made = (operation: string, input: Schema.Json) => session.invoke(operation, input).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Made)))
  const thread = (title: string) =>
    made('threads.create', { title }).pipe(
      Effect.tap(({ id }) => session.invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: title }] })),
      Effect.map(({ id }) => id),
    )

  return { session, folder: (name: string) => made('threads.folders.create', { name }).pipe(Effect.map(({ id }) => id)), thread }
})

describe('web: thread folders', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'files threads and nests folders with a pointer, starts a thread inside one, and keeps it all over a reload',
      () =>
        Effect.gen(function* () {
          const { session, folder, thread } = yield* started
          const notes = yield* thread('Draft the release notes')
          const login = yield* thread('Fix the flaky login test')
          const page = yield* session.open(desktop)
          yield* Effect.promise(() => page.goto(new URL('/?view=threads', page.url()).href))

          // The first folder comes from a row's own menu: the list then groups by folder, with the name ready to type.
          yield* Effect.promise(() => page.locator(row(notes)).click({ button: 'right' }))
          yield* click(page, '[data-row-menu-item="folder"]')
          yield* seeVisible(page, '[data-row-menu-item="new-folder"]', 10_000)
          yield* session.paths.shoot(page, 'folders/move-desktop.png')
          yield* click(page, '[data-row-menu-item="new-folder"]')
          yield* seeVisible(page, '#threads input[id^="rename-folder-"]', 10_000)
          yield* Effect.promise(() => page.keyboard.type('Release'))
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* seeText(page, '#threads', 'Release')
          const release = yield* Effect.promise(() => page.locator('#threads [data-folder]:not([data-folder="none"])').getAttribute('data-folder'))
          assert.isNotNull(release)
          yield* seeVisible(page, inFolder(release, notes), 10_000)

          // Another window's folder shows without a reload; a row and a folder are dragged where they go.
          const blockers = yield* folder('Blockers')
          yield* seeVisible(page, head(blockers), 10_000)
          yield* drag(page, row(login), head(blockers))
          yield* seeVisible(page, inFolder(blockers, login), 10_000)
          yield* drag(page, `${head(blockers)} [draggable="true"]`, head(release))
          yield* Effect.promise(() =>
            page
              .locator('#threads [data-folder]')
              .nth(1)
              .and(page.locator(`[data-folder="${blockers}"]`))
              .waitFor(),
          )

          // The folder's + starts a thread that goes into it.
          yield* Effect.promise(() => page.locator(head(release)).hover())
          yield* click(page, `[data-folder-new="${release}"]`)
          // A tab of its own, beside the new-thread tab the page opened with: the message is typed once it is in front.
          yield* seeVisible(page, '[data-wb-center] [data-wb-tab][aria-selected="true"]:not([data-wb-tab="p1"])', 10_000)
          yield* Effect.promise(() => page.locator('#message-draft').fill('Tag the release'))
          yield* Effect.promise(() => page.locator('#message-draft').press('Enter'))
          yield* seeText(page, '#messages', 'On it.')
          yield* seeText(page, `#threads [data-folder="${release}"]`, 'Tag the release')

          yield* byFolder(page)
          yield* seeVisible(page, inFolder(blockers, login), 15_000)
          yield* seeText(page, `#threads [data-folder="${release}"]`, 'Tag the release')
          yield* session.paths.shoot(page, 'folders/folders-desktop.png')
          const listed = JSON.stringify(yield* session.invoke('threads.folders.list', {}))
          assert.include(listed, 'Release / Blockers')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'on a phone a folder still stands over what is inside it, and its menu moves it out',
      () =>
        Effect.gen(function* () {
          const { session, folder, thread } = yield* started
          const login = yield* thread('Fix the flaky login test')
          yield* thread('Rename the billing table')
          const release = yield* folder('Release')
          const blockers = yield* folder('Blockers')
          yield* session.invoke('threads.folders.move', { folder: blockers, parent: release })
          yield* session.invoke('threads.folders.place', { thread: login, folder: blockers })
          const page = yield* session.open(phone)
          yield* byFolder(page)
          yield* seeVisible(page, inFolder(blockers, login), 15_000)
          const top = (id: string) => Effect.promise(() => page.locator(head(id)).evaluate(element => element.getBoundingClientRect().top))
          assert.isBelow(yield* top(release), yield* top(blockers), 'the folder reads above the one inside it')
          yield* session.paths.shoot(page, 'folders/folders-phone.png')

          yield* Effect.promise(() => page.locator(`[data-folder-actions="${blockers}"]`).tap())
          yield* Effect.promise(() => page.locator('[data-folder-menu-item="move"]').tap())
          yield* seeVisible(page, '[data-folder-menu-item="folder:"]', 10_000)
          yield* session.paths.shoot(page, 'folders/move-phone.png')
          yield* Effect.promise(() => page.locator('[data-folder-menu-item="folder:"]').tap())
          yield* Effect.promise(() => page.locator('[data-folder-menu-item="folder:"]').waitFor({ state: 'detached' }))
          yield* Effect.promise(() => page.waitForFunction(() => document.querySelectorAll('#threads [data-folder]').length === 3))
          assert.notInclude(JSON.stringify(yield* session.invoke('threads.folders.list', {})), 'Release / Blockers')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
