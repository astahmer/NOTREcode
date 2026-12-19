import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Thread } from '@notrecode/threads/contracts'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ThreadRow } from '@notrecode/threads/ui/thread-list'
import { listOption, openSession, openThreads, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * VISION §10.17: two projects whose folder name is the same must still read as two groups. A person with `/work/alpha/web`
 * and `/work/beta/web` sees one header saying `web` twice, so neither group can be told from the other — on a phone, where
 * the list is the only panel, the two headers are the whole map. Only the groups whose folder name collides grow a parent
 * segment, and only as far as they must: `/work/notrecode` stays `notrecode`.
 *
 * The group's key never changes with its label: it is still the raw path, which is what a collapse remembers and what
 * `data-project` carries, so folding one group leaves the other open.
 */

const thread = (id: string, project: string | null, updatedAt: number): Thread => ({
  id,
  title: id,
  project,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const labelsOf = (projects: ReadonlyArray<string | null>): ReadonlyArray<string> =>
  ThreadRow.projectGroups(
    projects.map((project, index) => thread(`t${String(index)}`, project, index)),
    [],
  ).map(group => group.label)

describe('two project folders with the same name', () => {
  it('grows a parent segment on exactly the groups whose folder name collides', () => {
    const groups = ThreadRow.projectGroups(
      [thread('a', '/work/alpha/web', 3), thread('b', '/work/beta/web', 2), thread('c', '/work/notrecode', 1), thread('d', null, 4)],
      [],
    )
    assert.deepStrictEqual(
      groups.map(group => group.label),
      ['alpha/web', 'beta/web', 'notrecode', 'No project'],
      'the two `web` folders are told apart, the unique folder keeps its name, and the projectless label is unchanged',
    )
    assert.deepStrictEqual(
      groups.map(group => group.key),
      ['/work/alpha/web', '/work/beta/web', '/work/notrecode', ''],
      'a label never renames the key a collapse remembers',
    )
  })

  it('keeps a folder name that nobody shares short', () => {
    assert.deepStrictEqual(labelsOf(['/work/alpha/web', '/work/notrecode']), ['web', 'notrecode'])
    assert.strictEqual(ThreadRow.projectLabel('/work/alpha/web'), 'web', 'one path on its own is still named by its folder')
  })

  it('adds one more parent only while the labels still collide', () => {
    // Groups come back in key order, so the labels do too.
    assert.deepStrictEqual(labelsOf(['/work/alpha/web', '/repo/alpha/web']), ['repo/alpha/web', 'work/alpha/web'])
    assert.deepStrictEqual(
      labelsOf(['/home/ana/work/alpha/web', '/srv/work/alpha/web', '/work/alpha/web']),
      ['ana/work/alpha/web', 'srv/work/alpha/web', 'work/alpha/web'],
      'three paths sharing every parent they have in common still get three labels',
    )
  })
})

/** The scratch folders the two threads are recorded against: both named `web`, under different parents. */
const sameNamedProjects = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-labels-web-' })
  const alpha = path.join(root, 'work', 'alpha', 'web')
  const beta = path.join(root, 'work', 'beta', 'web')
  for (const directory of [alpha, beta]) yield* fs.makeDirectory(directory, { recursive: true })

  return { alpha, beta }
})

const Created = Schema.Struct({ id: Schema.String })

/**
 * The app's own door, as the page's connection calls it: a fixture is written through an operation, never through input.
 * Each thread gets one message: a thread nothing was sent in is filed in the folded Empty drafts group, not its project.
 */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (title: string, project: string) =>
      invokeOperation({ server, token, operation: 'threads.create', input: { title, project } }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))),
        Effect.tap(created =>
          invokeOperation({ server, token, operation: 'messages.send', input: { thread: created.id, parts: [{ _tag: 'Text', text: title }] } }),
        ),
      )
  })

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/**
 * A group's header button, found by the key it carries: the raw path, which this change leaves alone. It shares its row
 * with the header's New thread and Remove actions (75aae6941), so it is the row's fold toggle.
 */
const headerSelector = (project: string) => `#threads [data-project="${project}"] > div > button[aria-controls]`
const headerOf = (page: Page, project: string) => page.locator(headerSelector(project))

/** The folder name a header draws after the project's mark: the label carries the raw path as its tip. */
const labelOf = (page: Page, project: string) => Effect.promise(() => headerOf(page, project).locator(`span[data-tip="${project}"]`).innerText())

const expanded = (page: Page, project: string) => Effect.promise(() => headerOf(page, project).getAttribute('aria-expanded'))

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

/** The evidence directory for this feature, made once per run that captures. */
const evidenceDirectory = (paths: { readonly artifacts: string }) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(paths.artifacts, 'g2-project-labels'), { recursive: true })
  })

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

describe('two project folders with the same name in the thread list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws both headers apart at 1280 and 390 px, and folding one leaves the other open',
      () =>
        Effect.gen(function* () {
          const { alpha, beta } = yield* sameNamedProjects
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          yield* evidenceDirectory(paths)

          const page = yield* open(desktop)
          // The project headers are the list's other grouping (DSH's state sections are the default).
          yield* listOption(page, 'group:project')
          yield* ready(page)
          // Two threads, one per `/web` folder, recorded through the app's own `threads.create`.
          const create = yield* door(page)
          const first = yield* create('Alpha web', alpha)
          const second = yield* create('Beta web', beta)
          assert.notStrictEqual(first.id, second.id, 'two threads, not one')
          yield* Effect.promise(() => page.reload())
          yield* ready(page)

          for (const scheme of ['light', 'dark'] as const) {
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: scheme }))
            yield* seeVisible(page, `#threads [data-project="${alpha}"]`)
            yield* seeVisible(page, `#threads [data-project="${beta}"]`)
            yield* seeText(page, `#threads [data-project="${alpha}"]`, 'Alpha web')
            yield* seeText(page, `#threads [data-project="${beta}"]`, 'Beta web')
            const [alphaLabel, betaLabel] = [yield* labelOf(page, alpha), yield* labelOf(page, beta)]
            assert.notStrictEqual(alphaLabel, betaLabel, 'the two headers read differently with no hover')
            assert.include(alphaLabel, 'alpha', 'the distinguishing parent is the one the header shows')
            assert.include(betaLabel, 'beta', 'each group keeps only the suffix it needs')
            // Each header leads with its project's mark (a favicon, or a two-letter badge for a folder without one).
            yield* seeAttached(page, `${headerSelector(alpha)} [data-project-mark]`)
            yield* seeAttached(page, `${headerSelector(beta)} [data-project-mark]`)
            yield* paths.shoot(page, `g2-project-labels/01-desktop-${scheme}-groups.png`)
          }

          // The View menu's Project submenu lists both `web` folders by name, each with the parent that tells it apart,
          // muted after it.
          yield* Effect.promise(() => page.locator('#thread-filters').click())
          yield* Effect.promise(() => page.locator('[data-list-option="view:project"]').click())
          yield* seeText(page, '#thread-project-menu', '· alpha')
          yield* seeText(page, '#thread-project-menu', '· beta')
          yield* paths.shoot(page, 'g2-project-labels/01b-desktop-dark-filter.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('#thread-project-menu').waitFor({ state: 'hidden', timeout: 5_000 }))
          if (yield* Effect.promise(() => page.locator('#thread-filters-menu').isVisible())) yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('#thread-filters-menu').waitFor({ state: 'hidden', timeout: 5_000 }))

          yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height }))
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor({ timeout: 0 }))
          yield* openThreads(page, phone)

          for (const scheme of ['dark', 'light'] as const) {
            yield* Effect.promise(() => page.emulateMedia({ colorScheme: scheme }))
            const [alphaLabel, betaLabel] = [yield* labelOf(page, alpha), yield* labelOf(page, beta)]
            assert.notStrictEqual(alphaLabel, betaLabel, `the two headers still read apart at 390 px (${scheme})`)
            // The header is the fold control a thumb hits, and the whole map of two groups on a phone.
            for (const project of [alpha, beta]) {
              const box = yield* Effect.promise(() => headerOf(page, project).boundingBox())
              assert.isNotNull(box, 'a header is drawn before it is measured')
              assert.isAtLeast(Math.round(box.height), 44, 'the header keeps a 44 px target on a phone')
            }
            yield* paths.shoot(page, `g2-project-labels/02-phone-${scheme}-groups.png`)
          }

          // One collapsed group hides only its own rows: what keeps the two distinct is also what keeps them apart.
          yield* Effect.promise(() => headerOf(page, alpha).focus())
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* seeAttached(page, `${headerSelector(alpha)}[aria-expanded="false"]`)
          assert.strictEqual(yield* expanded(page, beta), 'true', 'the other group stays open')
          yield* Effect.promise(() => page.locator(`#threads [data-project="${alpha}"] [data-thread]`).waitFor({ state: 'detached', timeout: 5_000 }))
          yield* seeAttached(page, `#threads [data-project="${beta}"] [data-thread]`)
          yield* seeText(page, `#threads [data-project="${beta}"]`, 'Beta web')
          yield* paths.shoot(page, 'g2-project-labels/03-phone-light-collapsed.png')

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, one scripted turn, one reload and two viewports.
      180_000,
    )
  })
})
