import { assert, describe, it } from '@effect/vitest'
import { IntegrationEntry, isSettled } from '@notrecode/integration-queue/contracts'
import type { Page } from '@playwright/test'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, openSession, platform, pressKey, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * The Workspaces landing board on the real app (owner round 50, after DSH's Workspaces page): two real JJ projects, one
 * collapsible section each with its counts and its Land all ready, one row per thread workspace with its state, and at
 * 390 px every control a 44 px target with nothing panning sideways. Land all ready lands the project's ready workspaces
 * behind its confirmation. No provider keys: the scripted model answers and nothing else runs. The screenshots are the
 * contact sheet's `after` column (`apps/web/artifacts/r50-land/`).
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([{ text: ['Nothing to run here.'] }])
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const phone = (viewport: Viewport) => viewport.width < 768

/** A real JJ repository named `name`, deep enough that a workspace path is longer than a phone's row. */
const makeProject = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-workspaces-board-' })
    const project = path.join(root, 'projects', 'a-quite-long-project-directory-name', name)
    yield* fs.makeDirectory(project, { recursive: true })
    yield* jj({ args: ['git', 'init'], cwd: project })
    yield* fs.writeFileString(path.join(project, 'notes.txt'), 'hello world\n')
    yield* jj({ args: ['describe', '-m', 'base'], cwd: project })
    yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@'], cwd: project })
    yield* jj({ args: ['new'], cwd: project })

    return project
  })

const Created = Schema.Struct({ id: Schema.String })
const CreatedWorkspace = Schema.Struct({ path: Schema.String })

/** What each thread does in its workspace: described work (ready), work with no description (needs you), or nothing. */
type Work = 'described' | 'undescribed' | 'none'

/** The fixture, through the app's own operations: titled threads on both projects, one workspace each. */
const fixture = (options: {
  readonly page: Page
  readonly projects: ReadonlyArray<{ readonly path: string; readonly threads: ReadonlyArray<readonly [string, Work]> }>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const server = yield* Effect.promise(() => options.page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => options.page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    const call = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
    const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)
    const threads = new Map<string, string>()
    for (const project of options.projects)
      for (const [title, work] of project.threads) {
        const thread = (yield* decode(Created, yield* call('threads.create', { title, project: project.path }))).id
        const workspace = yield* decode(CreatedWorkspace, yield* call('workspaces.create', { thread, project: project.path }))
        if (work !== 'none') yield* fs.writeFileString(path.join(workspace.path, `${thread.slice(0, 8)}.txt`), `${title}\n`)
        // The board shows what jj last recorded: an agent's next jj command records its edit, as this one does.
        if (work === 'undescribed') yield* jj({ args: ['status'], cwd: workspace.path })
        if (work === 'described') yield* call('workspaces.snapshot', { thread, message: title })
        threads.set(title, thread)
      }

    return { threads, call }
  })

/** Opens the palette by keyboard and runs the row `query` names, waiting for it to arrive. */
const openFromPalette = (page: Page, query: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* Effect.promise(async () => {
      const row = page.locator('#palette-list [role="option"]', { hasText: query }).first()
      await row.waitFor({ timeout: 0 })
      await row.click()
    })
  })

const clickSelector = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())
const seeGone = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).waitFor({ state: 'detached', timeout: 0 }))
const matching = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/** How far the board and the page under it pan sideways: both 0 at 390 px. */
const overflow = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(target => {
      const element = document.querySelector(target)
      return {
        board: element === null ? -1 : element.scrollWidth - element.clientWidth,
        page: document.documentElement.scrollWidth - window.innerWidth,
      }
    }, selector),
  )

// Small controls extend their hit area with ::after. Check where a tap lands across both axes.
const seeTouchTarget = (page: Page, selector: string) =>
  Effect.gen(function* () {
    const misses = yield* Effect.promise(() =>
      page
        .locator(selector)
        .first()
        .evaluate(control => {
          control.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
          const box = control.getBoundingClientRect()
          const x = box.left + box.width / 2
          const y = box.top + box.height / 2
          return [
            [x - 21.5, y],
            [x + 21.5, y],
            [x, y - 21.5],
            [x, y + 21.5],
          ].filter(([left, top]) => !control.contains(document.elementFromPoint(left ?? x, top ?? y)))
        }),
    )
    assert.deepStrictEqual(misses, [], `${selector} keeps a 44 px target on a phone`)
  })

describe('the Workspaces landing board on the real app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows each project as a section with its counts, folds one, filters by state, and lands a project’s ready work',
      () =>
        Effect.gen(function* () {
          const notrecode = yield* makeProject('notrecode')
          const dshfiles = yield* makeProject('dshfiles')
          const { open, pageErrors, paths } = yield* openSession(script, { devArgs: ['--project', notrecode] })
          let setup: Effect.Success<ReturnType<typeof fixture>> | undefined
          const section = (project: string) => `[data-project="${project}"]`

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            setup ??= yield* fixture({
              page,
              projects: [
                {
                  path: notrecode,
                  threads: [
                    ['Fix the login redirect after sign-in', 'described'],
                    ['Add the landing board to Workspaces', 'described'],
                    ['Rename the queue panel', 'undescribed'],
                    ['Settings search experiment', 'none'],
                  ],
                },
                {
                  path: dshfiles,
                  threads: [
                    ['Port the Usage page', 'described'],
                    ['Theme tokens audit', 'undescribed'],
                  ],
                },
              ],
            })
            const { threads, call } = setup
            const shoot = (name: string) => paths.shoot(page, `r50-land/${name}-${viewport.name === 'phone' ? '390' : '1280'}.png`)

            yield* openFromPalette(page, 'Open Workspaces')
            yield* seeAttached(page, '#workspaces-board')
            yield* seeAttached(page, section(notrecode))
            yield* seeAttached(page, section(dshfiles))
            // The section header carries the project's counts and its Land all ready.
            yield* seeText(page, `${section(notrecode)} [data-project-counts]`, '2 ready')
            yield* seeText(page, `${section(notrecode)} [data-project-counts]`, '1 needs you')
            yield* seeText(page, `${section(notrecode)} [data-action="land-all"]`, 'Land all ready (2)')
            yield* seeText(page, `[data-workspace="${threads.get('Rename the queue panel')}"]`, 'needs a description')
            yield* shoot('after')

            if (phone(viewport)) {
              const ready = `[data-workspace="${threads.get('Fix the login redirect after sign-in')}"]`
              yield* Effect.forEach(
                [
                  `${section(notrecode)} [data-action="toggle-project"]`,
                  `${section(notrecode)} [data-action="land-all"]`,
                  `${ready} [data-action="land"]`,
                  `${ready} [data-action="review"]`,
                  `${ready} [data-action="menu"]`,
                  '#workspaces-filters [data-filter="ready"]',
                ],
                selector => seeTouchTarget(page, selector),
                { discard: true },
              )
              const panned = yield* overflow(page, '#workspaces-board')
              assert.isAtMost(panned.board, 0, `the board wraps its rows (it overflows by ${panned.board} px)`)
              assert.isAtMost(panned.page, 0, `the page does not pan sideways (it overflows by ${panned.page} px)`)
            }

            // Fold dshfiles: its header and counts stay, its rows go; the filter keeps only ready rows.
            yield* clickSelector(page, `${section(dshfiles)} [data-action="toggle-project"]`)
            assert.strictEqual(yield* matching(page, `${section(dshfiles)} [data-workspace]`), 0, 'a folded project draws no row')
            yield* seeText(page, `${section(dshfiles)} [data-project-counts]`, '1 ready')
            yield* clickSelector(page, '#workspaces-filters [data-filter="ready"]')
            assert.strictEqual(yield* matching(page, `${section(notrecode)} [data-workspace]`), 2, 'Ready keeps the two ready rows')
            yield* shoot('after-folded-ready')
            yield* clickSelector(page, '#workspaces-filters [data-filter=""]')
            assert.strictEqual(yield* matching(page, `${section(notrecode)} [data-workspace]`), 4, 'All restores every row of the open project')
            yield* clickSelector(page, `${section(dshfiles)} [data-action="toggle-project"]`)

            // Last, on the phone: Confirming Land all ready queues the listed work. Refresh after both entries settle.
            if (phone(viewport)) {
              yield* clickSelector(page, `${section(notrecode)} [data-action="land-all"]`)
              yield* seeAttached(page, '#page-dialog')
              yield* seeText(page, '#page-dialog', 'Land 2 ready workspaces of notrecode?')
              yield* seeText(page, '#page-dialog', 'Add the landing board to Workspaces')
              yield* shoot('after-land-all-confirm')
              yield* clickSelector(page, '#page-dialog-confirm')
              yield* seeGone(page, '#page-dialog')
              yield* seeText(page, '#workspaces-notice', 'Queued 2 workspaces for landing.')
              const entries = yield* call('integrations.list', {}).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(IntegrationEntry)))),
                Effect.repeat({ until: rows => rows.length === 2 && rows.every(row => isSettled(row.status)), schedule: Schedule.spaced('250 millis') }),
                Effect.timeout('60 seconds'),
              )
              assert.deepStrictEqual(
                entries.map(row => row.status),
                ['landed', 'landed'],
                entries.map(row => row.note).join(' '),
              )
              yield* clickSelector(page, '#workspaces-filters [data-action="refresh"]')
              yield* seeText(page, `${section(notrecode)} [data-project-counts]`, '3 done')
            }

            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors: the board mounts, reads and writes its own state')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, creates six JJ workspaces in two projects and walks them at
      // two viewports, landing two: measured ~60 s.
      180_000,
    )
  })
})
