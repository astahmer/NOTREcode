import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { listOption, openRowMenu, openSession, openThreads, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * t3code's sidebar affordances (NOTREt3 gap #7): a project header pins and archives its project through
 * `projects.pin`/`projects.archive`, and a thread row's Snooze submenu offers the installation's
 * `threads.snoozePresets` (here t3code's: in an hour, in 3 hours, later today, tomorrow, next week), at 1280 and 390 px.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/threads/artifacts/sidebar-actions/`.
 */
const artifacts = `${import.meta.dirname}/../artifacts`
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }
const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'
const Created = Schema.Struct({ id: Schema.String })
const Facts = Schema.Struct({ facts: Schema.Array(Schema.Struct({ snoozedUntil: Schema.NullOr(Schema.Number) })) })

const presets = [
  { kind: 'after', minutes: 60 },
  { kind: 'after', minutes: 180 },
  { kind: 'at', day: 'today', time: '18:00' },
  { kind: 'at', day: 'tomorrow', time: '09:00' },
  { kind: 'at', day: 'monday', time: '09:00' },
]

/** A locator visible on the page, waited for a bounded time so a missing element names itself. */
const visible = (page: Page, selector: string, timeout = 10_000) =>
  Effect.promise(() => page.locator(selector).first().waitFor({ state: 'visible', timeout }))

const attr = (page: Page, selector: string, name: string) =>
  Effect.promise(() => page.locator(selector).first().getAttribute(name))

const openSnoozeSubmenu = (page: Page) =>
  Effect.promise(async () => {
    const trigger = page.locator('#thread-row-menu [data-row-menu-item="snooze"]').first()
    await trigger.waitFor({ state: 'visible', timeout: 5_000 })
    await trigger.hover().catch(() => undefined)
    const first = page.locator('#thread-row-menu [data-row-menu-item="snooze:0"]').first()
    if (!(await first.isVisible().catch(() => false))) await trigger.click()
    await first.waitFor({ state: 'visible', timeout: 5_000 })
    return page.locator('#thread-row-menu [data-row-menu-item^="snooze:"]:visible').allTextContents()
  })

describe('web: sidebar project actions and snooze presets', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'pins and archives a project from its header and snoozes a thread with the configured presets, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'thread-sidebar-actions-' }))
          const alpha = path.join(home, 'dev', 'alpha')
          const beta = path.join(home, 'dev', 'beta')
          for (const directory of [alpha, beta]) yield* fs.makeDirectory(path.join(directory, '.git'), { recursive: true })
          if (screenshots) yield* fs.makeDirectory(path.join(artifacts, 'sidebar-actions'), { recursive: true })

          const { paths, open, pageErrors, invoke } = yield* openSession('[]', { artifacts, env: { HOME: home } })
          yield* invoke('projects.add', { path: alpha })
          yield* invoke('projects.add', { path: beta })
          yield* invoke('config.set', { key: 'threads.snoozePresets', value: presets })

          const start = Effect.fn('seed thread')(function* (title: string, project: string) {
            const created = yield* Effect.flatMap(invoke('threads.create', { title, project }), Schema.decodeUnknownEffect(Created))
            yield* invoke('messages.send', { thread: created.id, parts: [{ _tag: 'Text', text: title }] })

            return created.id
          })
          const alphaThread = yield* start('Ship the sidebar', alpha)
          yield* start('Archive the old plan', beta)

          const page = yield* open(desktop)
          yield* visible(page, '#threads', 15_000)
          yield* listOption(page, 'group:project')
          yield* visible(page, `#threads [data-project="${alpha}"]`)
          yield* visible(page, `#threads [data-project="${beta}"]`)
          yield* visible(page, `#threads [data-thread="${alphaThread}"]`)

          // Pin from the project header: the pin shows at once and the operation keeps it in the server's list.
          yield* Effect.promise(() => page.locator(`[data-project-pin="${alpha}"]`).click())
          yield* visible(page, `#threads [data-project="${alpha}"][data-project-pinned="true"]`)
          assert.strictEqual(yield* attr(page, `[data-project-pin="${alpha}"]`, 'aria-label'), 'Unpin alpha')
          assert.include(JSON.stringify(yield* invoke('projects.list', {})), alpha, 'the pinned project is listed')

          // Archive from the project header: it leaves the picker list, its threads stay, and the button restores it.
          yield* Effect.promise(() => page.locator(`[data-project-archive="${beta}"]`).click())
          yield* visible(page, `#threads [data-project="${beta}"][data-project-archived="true"]`)
          assert.strictEqual(yield* attr(page, `[data-project-archive="${beta}"]`, 'aria-label'), 'Restore beta')
          assert.notInclude(JSON.stringify(yield* invoke('projects.list', {})), beta, 'an archived project leaves the picker list')
          assert.include(JSON.stringify(yield* invoke('projects.list', { includeArchived: true })), beta, 'and comes back with includeArchived')

          yield* Effect.promise(() => page.locator(`#threads [data-project="${alpha}"] > div`).hover())
          yield* paths.shoot(page, 'sidebar-actions/projects-desktop.png')

          // The thread row's Snooze submenu offers the configured presets, and picking one snoozes through threads.mark.
          const desktopRow = page.locator(`#threads [data-thread="${alphaThread}"]`).first()
          yield* openRowMenu(page, desktopRow)
          const labels = yield* openSnoozeSubmenu(page)
          assert.include(labels.join(' | '), 'In 1 hour')
          assert.include(labels.join(' | '), 'In 3 hours')
          assert.include(labels.join(' | '), 'Tomorrow 09:00')
          yield* paths.shoot(page, 'sidebar-actions/snooze-desktop.png')
          yield* Effect.promise(() => page.locator('#thread-row-menu [data-row-menu-item="snooze:0"]').first().click())
          yield* Effect.promise(() => page.locator('#thread-row-menu').waitFor({ state: 'hidden', timeout: 5_000 }))
          const facts = yield* Effect.flatMap(invoke('threads.facts', { threads: [alphaThread] }), Schema.decodeUnknownEffect(Facts))
          assert.isAbove(facts.facts[0]?.snoozedUntil ?? 0, 1_700_000_000_000, 'threads.mark snoozed the thread')
          assert.notStrictEqual(facts.facts[0]?.snoozedUntil ?? null, null)

          yield* Effect.promise(() => page.close())

          // The same controls on a phone: 44 px targets and the Snooze submenu in the bottom sheet.
          const phonePage = yield* open(phone)
          yield* Effect.promise(() => phonePage.goto(new URL('/?p.threads.group=project', phonePage.url()).href))
          yield* Effect.promise(() => phonePage.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 15_000 }))
          yield* openThreads(phonePage, phone)
          yield* visible(phonePage, `#threads [data-project="${alpha}"]`)
          yield* visible(phonePage, `#threads [data-thread="${alphaThread}"]`)
          const box = yield* Effect.promise(() => phonePage.locator(`[data-project-pin="${alpha}"]`).boundingBox())
          assert.isNotNull(box, 'the project pin is drawn on a phone')
          assert.isAtLeast(Math.round(box.width), 44, 'a project action is a 44 px target on a phone')
          assert.isAtLeast(Math.round(box.height), 44, 'a project action is a 44 px target on a phone')
          yield* paths.shoot(phonePage, 'sidebar-actions/projects-phone.png')
          const phoneRow = phonePage.locator(`#threads [data-thread="${alphaThread}"]`).first()
          yield* openRowMenu(phonePage, phoneRow)
          const phoneLabels = yield* openSnoozeSubmenu(phonePage)
          assert.include(phoneLabels.join(' | '), 'In 1 hour')
          yield* paths.shoot(phonePage, 'sidebar-actions/snooze-phone.png')
          yield* Effect.promise(() => phonePage.close())

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: a scratch home, one browser boot, one dev server and two viewports.
      180_000,
    )
  })
})
