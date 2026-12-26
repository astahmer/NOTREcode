import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { fill, paletteRow, platform, runPageCommand, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The Memory and Skills islands keep nothing shareable to themselves: the search over the notes, the search over the
 * skills and the skill whose instructions are open are places the address bar names (`url-state.ts`), so a reload lands
 * on them and Back/Forward walk them. A draft does not: the note being typed stays out of the URL.
 *
 * This drives the real page (`url-state-views.test.ts` drives the same islands' updates in-process, and
 * `islands.system.test.ts` draws them on real folders) so what fails here is a browser's own reload and history rather
 * than a model's.
 */

const script = JSON.stringify([{ text: ['Nothing to run here.'] }])
/** The desktop viewport: the address bar is the subject, and a phone's Settings list and section are one at a time. */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** One address-bar field of a panel view as it stands (`p.memory.p3.q` or the panel-less `p.memory.q`). */
const param = (page: Page, plugin: string, name: string) =>
  Effect.sync(() => {
    const search = new URL(page.url()).searchParams
    const pattern = new RegExp(`^p\\.${plugin}\\.(?:p\\d+\\.)?${name}$`, 'u')
    const key = [...search.keys()].find(candidate => pattern.test(candidate))

    return key === undefined ? null : search.get(key)
  })

/** Waits until the address bar carries `wanted` for one field: an island writes it from its own message pipeline. */
const wrote = (page: Page, plugin: string, name: string, wanted: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([prefix, field, value]: readonly [string, string, string]) => {
        const pattern = new RegExp(`^p\\.${prefix}\\.(?:p\\d+\\.)?${field}$`, 'u')
        return [...new URL(globalThis.location.href).searchParams].some(([key, current]) => pattern.test(key) && current === value)
      },
      [plugin, name, wanted] as const,
      { timeout: 10_000 },
    ),
  )

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 30_000 }))

/** The page after a reload on a panel that stays open: the layout store reopened it, so its island draws it again. */
const reopenedPanel = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* connected(page)
    yield* Effect.promise(() => page.locator(selector).waitFor({ state: 'attached', timeout: 30_000 }))
  })

/** The panel the address bar says is in front, by its id on this device. */
const panelInUrl = (page: Page) => Effect.sync(() => new URL(page.url()).searchParams.get('panel') ?? '')

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).click())
const value = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).inputValue())
const drawn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/** Waits until exactly `wanted` elements match: a search's answer settles in the DOM rather than at a fixed moment. */
const drawnAs = (page: Page, selector: string, wanted: number) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([name, count]: readonly [string, number]) => globalThis.document.querySelectorAll(name).length === count,
      [selector, wanted] as const,
      { timeout: 10_000 },
    ),
  )
/** The layout save lands after a debounce; reload once it has, so the panel returns under the same id. */
const reload = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('[data-wb-root][data-wb-saved="true"]').waitFor({ state: 'attached', timeout: 20_000 }))
    yield* Effect.promise(() => page.reload())
  })

/** One installed skill folder under the scratch home: the frontmatter `skills.list` reads, then its instructions. */
const writeSkill = (options: { readonly home: string; readonly name: string; readonly description: string; readonly body: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = path.join(options.home, 'skills', options.name)
    yield* fs.makeDirectory(folder, { recursive: true })
    yield* fs.writeFileString(path.join(folder, 'SKILL.md'), `---\nname: ${options.name}\ndescription: ${options.description}\n---\n\n${options.body}\n`)
  })

describe('the Memory and Skills islands put their search and their open item in the address bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a reload lands on the Memory search, the Skills search and the open skill, and Back/Forward walk them',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, home } = yield* openLiveSession(script)
          // Two real skill folders, so a search has something to hide: one name and description say `alpha`, the other
          // `beta`, and nothing else is installed in this scratch home.
          yield* writeSkill({ home, name: 'alpha-writer', description: 'How to write the alpha notes.', body: 'Write the alpha notes first.' })
          yield* writeSkill({ home, name: 'beta-reader', description: 'How to read the beta notes.', body: 'Read the beta notes last.' })
          const page = yield* open(desktop)

          yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'memory' } })
          yield* seeAttached(page, '#memory-panel')

          // One real note through the panel's own form, so the search below ranks something the reload must find again.
          yield* fill(page, '#memory-text', 'The release notes live in docs/release-notes.md.')
          yield* click(page, '[data-memory-form] [data-action="add"]')
          yield* seeAttached(page, '[data-note-list]')

          // The search is a place the address bar names.
          yield* fill(page, '#memory-search', 'release')
          yield* click(page, '[data-memory-search] [data-action="search"]')
          yield* seeAttached(page, '[data-search-hit]')
          assert.strictEqual(yield* param(page, 'memory', 'q'), 'release', 'the Memory search is in the address bar')

          // A note being typed is a draft: it stays out of the URL, and a reload starts the form empty.
          yield* fill(page, '#memory-text', 'a draft that must not come back from a link')
          yield* reload(page)
          yield* reopenedPanel(page, '#memory-panel')
          assert.strictEqual(yield* value(page, '#memory-search'), 'release', 'the reload restored the Memory search')
          // The hits are that search's answer, so they arrive after it: wait on them, then count what came back.
          yield* seeAttached(page, '[data-search-hit]')
          assert.strictEqual(yield* drawn(page, '[data-search-hit]'), 1, 'the reload ran that search again: its one hit is drawn')
          assert.strictEqual(yield* value(page, '#memory-text'), '', 'the note draft stayed out of the URL')

          // Back is the place before the section opened; Forward returns to it with the search it names.
          yield* Effect.promise(() => page.goBack())
          assert.isNull(yield* param(page, 'memory', 'q'), 'Back moved the address bar off the Memory search')
          yield* Effect.promise(() => page.goForward())
          assert.strictEqual(yield* param(page, 'memory', 'q'), 'release', 'Forward returned to the URL that names the search')
          // The section a popstate reopens is the shell's business; the boot that reads the URL is what lands here.
          yield* reload(page)
          yield* reopenedPanel(page, '#memory-panel')
          assert.strictEqual(yield* value(page, '#memory-search'), 'release', 'the Forward reload restored the Memory search')
          yield* seeAttached(page, '[data-search-hit]')
          assert.strictEqual(yield* drawn(page, '[data-search-hit]'), 1, 'and ran that search again')

          const memoryPanel = yield* panelInUrl(page)

          // Skills: both real folders are listed, and a search narrows the list by name and description.
          yield* paletteRow({ page, query: 'Skills', value: 'action:panel.open:skills' })
          yield* seeAttached(page, '#skills-panel')
          yield* seeAttached(page, '[data-skill-list]')
          yield* drawnAs(page, '[data-skill="alpha-writer"]', 1)
          yield* drawnAs(page, '[data-skill="beta-reader"]', 1)
          yield* fill(page, '#skills-search', 'alpha')
          yield* wrote(page, 'skills', 'q', 'alpha')
          assert.strictEqual(yield* param(page, 'skills', 'q'), 'alpha', 'the Skills search is in the address bar')
          yield* drawnAs(page, '[data-skill="beta-reader"]', 0)
          assert.strictEqual(yield* drawn(page, '[data-skill="beta-reader"]'), 0, 'a search hides the rows it does not match')
          assert.strictEqual(yield* drawn(page, '[data-skill="alpha-writer"]'), 1, 'a search keeps the row it matches')

          // The reload lands on the same narrowed list.
          yield* reload(page)
          yield* reopenedPanel(page, '#skills-panel')
          assert.strictEqual(yield* value(page, '#skills-search'), 'alpha', 'the reload restored the Skills search')
          yield* seeAttached(page, '[data-skill-list]')
          yield* drawnAs(page, '[data-skill="alpha-writer"]', 1)
          assert.strictEqual(yield* drawn(page, '[data-skill="alpha-writer"]'), 1, 'the reload kept the row the search matches')
          assert.strictEqual(yield* drawn(page, '[data-skill="beta-reader"]'), 0, 'the reload kept the list narrowed')

          // An open skill is a place too: opening its row puts it in the address bar, and the reload draws its instructions again.
          yield* click(page, '[data-skill-open="alpha-writer"]')
          yield* seeAttached(page, '[data-skill-detail="alpha-writer"]')
          yield* wrote(page, 'skills', 'skill', 'alpha-writer')
          assert.strictEqual(yield* param(page, 'skills', 'skill'), 'alpha-writer', 'the open skill is in the address bar')
          yield* reload(page)
          yield* reopenedPanel(page, '#skills-panel')
          yield* seeAttached(page, '[data-skill-detail="alpha-writer"]')
          // The reload reads that skill again: its instructions arrive after the panel.
          yield* seeText(page, '[data-skill-detail="alpha-writer"]', 'Write the alpha notes first.')

          // Back closes the open skill and keeps the search; Forward opens it again.
          yield* Effect.promise(() => page.goBack())
          assert.isNull(yield* param(page, 'skills', 'skill'), 'Back moved the address bar off the open skill')
          yield* drawnAs(page, '[data-skill-detail]', 0)
          assert.strictEqual(yield* drawn(page, '[data-skill-detail]'), 0, 'Back closed the skill it named')
          assert.strictEqual(yield* param(page, 'skills', 'q'), 'alpha', 'Back kept the search')
          yield* Effect.promise(() => page.goForward())
          yield* seeAttached(page, '[data-skill-detail="alpha-writer"]')

          // A link from another device names the sender's panel ids: the one it gives Skills is Memory's here.
          const skillsPanel = yield* panelInUrl(page)
          assert.notStrictEqual(skillsPanel, memoryPanel, 'the two panels have their own ids')
          const link = `${new URL(page.url()).origin}/?panel=${memoryPanel}&view=skills&p.skills.${memoryPanel}.q=beta`
          yield* Effect.promise(() => page.goto(link))
          yield* reopenedPanel(page, '#skills-panel')
          yield* drawnAs(page, '[data-skill="alpha-writer"]', 0)
          yield* drawnAs(page, '[data-skill="beta-reader"]', 1)
          assert.strictEqual(yield* value(page, '#skills-search'), 'beta', 'the panel the link lands on has the search the link carries')
          assert.strictEqual(new URL(page.url()).searchParams.get(`p.skills.${skillsPanel}.q`), 'beta', 'and the address bar names it under that panel')

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors: each island reads and writes its own place')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
