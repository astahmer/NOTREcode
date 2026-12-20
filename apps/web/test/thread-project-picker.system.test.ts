import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { openSession, openThreads, platform, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * The thread list's project choice, the View menu's Project submenu: every project with its mark, or one of them; the
 * choice reads that project's threads (`threads.list { project }`), names it on the View button and stays in the
 * address bar. The arrows, typing and Enter pick without the mouse, and the caret goes back to the View button. The
 * submenu is an opaque card in the top layer: the rows behind it never draw over it (the owner's "text going on top").
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Created = Schema.Struct({ id: Schema.String })

/** Waits for the caret to reach the element `id`: the kit moves it once the popup has opened or closed. */
const seeFocus = (page: Page, id: string) => Effect.promise(() => page.waitForFunction(id => document.activeElement?.id === id, id, { timeout: 5_000 }))

/** Opens the View menu and its Project submenu, as a person does. */
const openProjects = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#thread-filters').click())
    yield* Effect.promise(() => page.locator('[data-list-option="view:project"]').click())
    yield* placed(page)
  })

/** Escape closes the submenu, then the View menu; the pointer leaves first, or resting on Project opens it again. */
const closeView = (page: Page) =>
  Effect.promise(async () => {
    await page.mouse.move(1270, 790)
    for (let presses = 0; presses < 3 && (await page.locator('#thread-filters-menu').isVisible()); presses++) await page.keyboard.press('Escape')
    await page.locator('#thread-filters-menu').waitFor({ state: 'hidden', timeout: 5_000 })
  })

/** ArrowDown, one row at a time (each press waits for the highlight to move), until `target` is the highlighted row. */
const arrowTo = (page: Page, target: string, most: number) =>
  Effect.promise(async () => {
    const highlighted = () => page.evaluate(() => document.querySelector('[data-highlighted]')?.id ?? '')
    for (let presses = 0; presses < most && (await page.locator(target).count()) === 0; presses++) {
      const from = await highlighted()
      await page.keyboard.press('ArrowDown')
      // A press the menu has not taken yet (it is still opening) moves nothing: the next one is pressed after a second.
      await page.waitForFunction(from => (document.querySelector('[data-highlighted]')?.id ?? '') !== from, from, { timeout: 1_000 }).catch(() => undefined)
    }
    await page.locator(target).waitFor({ timeout: 5_000 })
  })

/** The kit has placed the open popup once it wrote the anchor's size on the positioner; before that it is see-through. */
const placed = (page: Page) =>
  Effect.promise(() =>
    page.waitForFunction(
      () => {
        const popup = document.getElementById('thread-project-menu')
        const width = popup?.parentElement?.style.getPropertyValue('--anchor-width') ?? ''
        return popup !== null && popup.checkVisibility() && width !== '' && width !== '0px'
      },
      null,
      // On a timer: a check per animation frame missed the open submenu here (the frames did not come while it slid in).
      { timeout: 5_000, polling: 100 },
    ),
  )

/**
 * What the page draws at the popup's centre and at each of its rows: the popup itself, never a thread row behind it.
 * The submenu slides in beside the View menu, so this waits (bounded) for it to settle there.
 */
const coveredByPopup = (page: Page) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        () => {
          const popup = document.getElementById('thread-project-menu')
          if (popup === null) return false
          const points = [popup, ...popup.querySelectorAll('[data-project-option]')].map(element => {
            const rect = element.getBoundingClientRect()
            return [rect.x + rect.width / 2, rect.y + rect.height / 2] as const
          })
          return points.every(([x, y]) => popup.contains(document.elementFromPoint(x, y)))
        },
        null,
        { timeout: 3_000 },
      )
      .then(
        () => true,
        () => false,
      ),
  )

describe('web: the thread list project picker', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists every project with its mark in the View menu, narrows the list to the one picked, and goes back to every project',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const alpha = yield* fs.makeTempDirectoryScoped({ prefix: 'alpha-' })
          const beta = yield* fs.makeTempDirectoryScoped({ prefix: 'beta-' })
          const { open, paths, pageErrors } = yield* openSession('[]')
          const page = yield* open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 })
          const server = (yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))) ?? ''
          const token = (yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))) ?? ''
          const invoke = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
          // A thread with its first message, as a person's threads are (one nothing was sent in is an empty draft).
          const create = (title: string, project: string) =>
            invoke('threads.create', { title, project }).pipe(
              Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(body)),
              Effect.tap(created => invoke('messages.send', { thread: created.id, parts: [{ _tag: 'Text', text: title }] })),
            )
          yield* create('Alpha task', alpha)
          yield* create('Beta task', beta)
          yield* seeText(page, '#threads', 'Beta task')
          yield* seeText(page, '#threads', 'Alpha task')

          for (const viewport of viewports) {
            yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
            yield* openThreads(page, viewport)
            yield* openProjects(page)
            yield* seeText(page, '#thread-project-menu', beta.split('/').at(-1) ?? beta)
            // Each project leads with its mark (its favicon, or a two-letter badge when it has none).
            yield* Effect.promise(() => page.locator(`[data-project-option="${beta}"] [data-project-mark]`).waitFor({ timeout: 5_000 }))
            assert.isTrue(yield* coveredByPopup(page), `the popup is on top of the rows at ${viewport.name} width`)
            yield* paths.shoot(page, `thread-list/project-picker-${viewport.name}.png`)
            yield* closeView(page)
          }
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))
          yield* seeText(page, '#threads', 'Alpha task')

          // The keyboard alone: ArrowDown opens the View menu and walks to Project, ArrowRight opens it, Enter ticks one.
          // The pointer leaves the menu's place first: resting on a row with a submenu would open it and take the highlight.
          yield* Effect.promise(() => page.mouse.move(1270, 790))
          yield* Effect.promise(() => page.locator('#thread-filters').focus())
          yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
          yield* Effect.promise(() => page.locator('#thread-filters-menu').waitFor({ timeout: 5_000 }))
          yield* arrowTo(page, '[data-list-option="view:project"][data-highlighted]', 16)
          // The row is marked highlighted a moment before the kit moves the caret to it: ArrowRight goes to the caret's row.
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.getAttribute('data-list-option') === 'view:project', null, { timeout: 5_000, polling: 100 }),
          )
          yield* Effect.promise(() => page.keyboard.press('ArrowRight'))
          yield* placed(page).pipe(Effect.catchCause(() => Effect.die(new Error('ArrowRight on the highlighted Project row does not open its submenu'))))
          assert.isTrue(yield* coveredByPopup(page), 'the popup is on top at its centre and at every row')
          yield* arrowTo(page, `[data-project-option="${beta}"][data-highlighted]`, 6)
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          // A project is a tick (several can be): the menu stays for the next one, the list narrows at once.
          yield* Effect.promise(() => page.locator('#threads', { hasText: 'Alpha task' }).waitFor({ state: 'detached', timeout: 10_000 }))
          assert.isTrue(yield* Effect.promise(() => page.locator('#thread-project-menu').isVisible()), 'a tick keeps the submenu open')
          // Escape closes it, and the View button names the project and has the caret back.
          yield* closeView(page)
          yield* seeFocus(page, 'thread-filters')
          yield* seeText(page, '#thread-filters', beta.split('/').at(-1) ?? beta)

          // Unticking Beta and ticking Alpha swaps them.
          yield* openProjects(page)
          yield* Effect.promise(() => page.locator(`[data-project-option="${beta}"]`).click())
          yield* Effect.promise(() => page.locator(`[data-project-option="${alpha}"]`).click())
          yield* closeView(page)
          yield* seeText(page, '#thread-filters', alpha.split('/').at(-1) ?? alpha)
          yield* Effect.promise(() => page.locator('#threads', { hasText: 'Beta task' }).waitFor({ state: 'detached', timeout: 10_000 }))
          yield* seeText(page, '#threads', 'Alpha task')
          assert.include(decodeURIComponent(page.url()), `project=${alpha}`, 'the choice is in the address bar')

          yield* openProjects(page)
          yield* Effect.promise(() => page.locator('[data-project-option="all"]').click())
          yield* seeText(page, '#threads', 'Beta task')
          yield* seeText(page, '#thread-filters', 'All')
          assert.notInclude(page.url(), 'project=')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium.
      90_000,
    )
  })
})
