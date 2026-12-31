import { assert, describe, it } from '@effect/vitest'
import { jj, runChild } from '@notrecode/kernel-test/child'
import type { Locator, Page } from '@playwright/test'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { openSession, paletteRow, platform, pressKey, seeAttached, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The VCS graph on the real dev app, at 1280 and 390 px, over a scratch jj repository shaped like a working
 * project: a trunk with a pushed `main` (so `main@origin` is a dashed remote bookmark), a merged side branch, a bookmark
 * on an open branch, two more workspaces whose working copies sit on the trunk, and this checkout's empty working copy.
 *
 * The panel kind asks for a rail tab (`rail: true`), so the left rail offers it on first load and the palette can
 * reveal it without caring which dock holds it. Every row
 * comes from `vcs.log` and every detail from `vcs.show`; the test reads only the DOM.
 *
 * Screenshots under `plugins/workspace/artifacts/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

/**
 * Both widths in both colour schemes: a row's actions sit on the row's own surface, which each scheme paints differently.
 * `deep` marks the two viewports that drive the whole panel: they write to the scratch repository once, so a second page
 * over the same repository reads it instead of repeating a drag, a rebase or an abandon.
 */
const viewports: ReadonlyArray<Viewport & { readonly deep?: boolean }> = [
  { name: 'desktop', width: 1280, height: 900, deep: true },
  { name: 'desktop-dark', width: 1280, height: 900, colorScheme: 'dark' },
  { name: 'phone', width: 390, height: 844, touch: true, deep: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

/** The scratch project: its revisions are the ones the panel must draw. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-history-' })
  const project = path.join(parent, 'Atlas')
  const remote = path.join(parent, 'remote.git')
  const now = yield* Clock.currentTimeMillis
  const atAge = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
  // A second, invented author on a few revisions, so the avatars show that they tell people apart.
  const other = 'Mira Okafor <mira@example.invalid>'
  const commit = (options: { readonly file: string; readonly message: string; readonly minutes: number; readonly author?: string }) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(project, options.file), `${options.message}\n`)
      yield* jj({ args: ['describe', '-m', options.message], cwd: project })
      const author = options.author === undefined ? [] : ['--author', options.author]
      yield* jj({ args: ['metaedit', '--author-timestamp', atAge(options.minutes), ...author], cwd: project })
      yield* jj({ args: ['new'], cwd: project })
    })
  yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
  yield* runChild({ command: 'git', args: ['init', '--bare', '-b', 'main', remote], cwd: parent })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* commit({ file: 'README.md', message: 'docs: the project readme', minutes: 3_720 })
  yield* commit({ file: 'src/app.ts', message: 'feat(app): the first screen', minutes: 1_620, author: other })
  yield* commit({ file: 'src/list.ts', message: 'feat(list): rows with lanes and badges', minutes: 330, author: other })
  // A side branch off `feat(app)`, merged back into the trunk.
  yield* jj({ args: ['new', 'description(substring:"feat(app)")', '-m', 'fix(list): keep rows one line'], cwd: project, env: { JJ_TIMESTAMP: atAge(210) } })
  yield* fs.writeFileString(path.join(project, 'src/row.ts'), 'row\n')
  yield* jj({ args: ['bookmark', 'create', 'r3-c7-rail', '-r', '@'], cwd: project })
  yield* jj({ args: ['new', 'r3-c7-rail', 'description(substring:"feat(list)")', '-m', 'merge: the rail fix'], cwd: project, env: { JJ_TIMESTAMP: atAge(90) } })
  yield* jj({ args: ['new'], cwd: project })
  yield* commit({ file: 'src/graph.ts', message: 'feat(graph): lanes that turn once', minutes: 38, author: other })
  yield* jj({ args: ['bookmark', 'create', 'main', '-r', '@-'], cwd: project })
  yield* jj({ args: ['git', 'remote', 'add', 'origin', remote], cwd: project })
  yield* jj({ args: ['git', 'export'], cwd: project })
  const store = (yield* fs.readFileString(path.join(project, '.jj', 'repo', 'store', 'git_target'))).trim()
  const objects = path.join(path.resolve(project, '.jj', 'repo', 'store', store), 'objects')
  yield* fs.writeFileString(path.join(remote, 'objects', 'info', 'alternates'), `${objects}\n`)
  const trunk = yield* jj({ args: ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'], cwd: project })
  const remoteRef = yield* runChild({ command: 'git', args: ['--git-dir', remote, 'update-ref', 'refs/heads/main', trunk], cwd: project })
  assert.strictEqual(remoteRef.exitCode, 0, remoteRef.stderr)
  yield* jj({ args: ['git', 'fetch', '--remote', 'origin'], cwd: project })
  // An open branch on top of the trunk, not merged yet.
  yield* jj({ args: ['new', 'main', '-m', 'docs(plans): the history panel'], cwd: project, env: { JJ_TIMESTAMP: atAge(12) } })
  yield* fs.writeFileString(path.join(project, 'PLAN.md'), 'plan\n')
  yield* jj({ args: ['bookmark', 'create', 'sb-5-chip-menu', '-r', '@'], cwd: project })
  yield* jj({ args: ['new', 'main'], cwd: project })
  // Two revisions above the trunk that no workspace works in: the bar's test abandons both, in one press. They are the
  // only rows that pass removes, so the passes after it read the rest of the graph unchanged.
  for (const scratch of [
    { message: 'chore(scratch): a revision the bar abandons', bookmark: 'sb-6-bar-actions', file: 'SCRATCH.md', minutes: 6 },
    { message: 'chore(scratch): a second revision the bar abandons', bookmark: 'sb-7-bar-actions', file: 'SCRATCH2.md', minutes: 4 },
  ]) {
    yield* jj({ args: ['new', 'main', '-m', scratch.message], cwd: project, env: { JJ_TIMESTAMP: atAge(scratch.minutes) } })
    // A bookmark, as the work view lists the revisions above the trunk that carry one.
    yield* jj({ args: ['bookmark', 'create', scratch.bookmark, '-r', '@'], cwd: project })
    yield* fs.writeFileString(path.join(project, scratch.file), 'scratch\n')
  }
  yield* jj({ args: ['new', 'main'], cwd: project })
  // Two more workspaces, each with an empty working copy on the trunk.
  for (const name of ['web-ux', 'agent-web-ux-c8-views']) {
    yield* jj({ args: ['workspace', 'add', '--name', name, '-r', 'main', path.join(parent, name)], cwd: project })
  }

  return project
})

/** Owner round 13: the landmarks are one target picker; its menu lists them, and a pick selects that revision. */
const goToTrunk = (page: Page, panel: Locator) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => panel.locator('[data-vcs-target]').click())
    yield* Effect.promise(() => page.locator('[data-vcs-landmark="trunk"]').click())
    // The menu closes before anything else is pressed: a right-click while it fades lands on it.
    yield* Effect.promise(() => page.locator('[data-vcs-landmark="trunk"]').waitFor({ state: 'hidden', timeout: 5_000 }))
  })

const graphPanel = '#vcs-history-panel[data-vcs="jj"]'

describe('VCS graph on jj', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the rail offers it, the palette opens it, and its rows, landmarks and details come from the repository',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { paths, openAt, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', project],
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'vcs-history'), { recursive: true })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/')
            yield* seeAttached(page, '#connection[data-status="connected"]')
            const phone = viewport.width < 768
            if (!phone) {
              // The kind asked for a place in the left rail: the first load offers it a tab there, named for no one tool.
              yield* seeVisible(page, '[data-wb-rail="left"] [data-wb-rail-item]:has-text("VCS")', 60_000)
            }

            yield* paletteRow({ page, query: 'Open VCS graph', value: 'action:panel.open:vcs-history' })
            yield* seeVisible(page, `${graphPanel} [data-vcs-rows]`, 60_000)
            yield* seeVisible(page, `${graphPanel} [data-vcs-source="server-project"]:has-text("Atlas")`)
            const panel = page.locator(graphPanel).first()
            if (!phone) {
              // Match the reference graph's ~630 px dock without resizing the browser viewport.
              const splitter = page.getByRole('separator', { name: 'Resize the left sidebar' })
              for (let step = 0; step < 6; step += 1) yield* Effect.promise(() => splitter.press('Shift+ArrowRight'))
              // The panel is drawn a press or two after the dock's width changes: read it once the last press is drawn.
              yield* Effect.promise(() =>
                page.waitForFunction(selector => (document.querySelector(selector)?.getBoundingClientRect().width ?? 0) >= 600, graphPanel, { timeout: 5_000 }),
              )
              assert.isAtLeast(yield* Effect.promise(() => panel.evaluate(node => node.getBoundingClientRect().width)), 600)
            }

            // The other scheme and width read the same repository as the first page: the whole view, one revision's
            // details and a row's actions, and nothing that writes (see `viewports`).
            if (viewport.deep !== true) {
              const more = panel.getByRole('button', { name: 'More repository actions' })
              const emptySetting = page.getByRole('menuitemcheckbox', { name: 'Hide empty revisions' })
              yield* Effect.promise(() => more.click())
              yield* Effect.promise(() => emptySetting.click())
              yield* seeVisible(page, `${graphPanel} [data-workspace="web-ux"]`)
              if (!(yield* Effect.promise(() => page.locator('[role="menu"][aria-label="Repository actions"]').isVisible())))
                yield* Effect.promise(() => more.click())
              yield* Effect.promise(() => more.click())
              yield* Effect.promise(() => page.locator('[role="menu"][aria-label="Repository actions"]').waitFor({ state: 'hidden', timeout: 5_000 }))
              if (phone) {
                yield* Effect.promise(() => more.click())
                yield* Effect.promise(() => page.getByRole('menuitem', { name: 'Show landed revisions' }).click())
              } else {
                yield* Effect.promise(() => page.mouse.move(400, 800))
                yield* Effect.promise(() => panel.locator('[data-vcs-action="landed"]').click())
                yield* Effect.promise(() => page.mouse.move(400, 800))
              }
              yield* seeAttached(page, `${graphPanel} [data-vcs-action="landed"][aria-pressed="true"]`)
              yield* seeVisible(page, `${graphPanel} [data-vcs-revision]:has-text("feat(app): the first screen")`)
              yield* paths.shoot(page, `vcs-history/${viewport.name}-01-rows.png`)
              if (!phone) {
                // The actions sit on the row's own surface, which each scheme paints: both are captured. This page runs
                // after the first one wrote, so it hovers this checkout's own working copy, which no guard refuses.
                const hovered = panel.locator('[data-vcs-revision]:has([data-working-copy="true"])').first()
                yield* Effect.promise(() => hovered.locator(':scope > button').hover())
                assert.strictEqual(
                  yield* Effect.promise(() => hovered.locator('[data-vcs-quick-bar]').evaluate(node => getComputedStyle(node).visibility)),
                  'visible',
                )
                yield* paths.shoot(page, `vcs-history/${viewport.name}-01-hover.png`)
                // The bar over a selection: a plain click, then Shift to mark the row below it.
                yield* Effect.promise(() => hovered.locator(':scope > button').click())
                yield* Effect.promise(() =>
                  panel
                    .locator('[data-vcs-revision]')
                    .nth(1)
                    .locator(':scope > button')
                    .click({ modifiers: ['Shift'] }),
                )
                yield* seeVisible(page, `${graphPanel} [data-vcs-marks]`, 5_000)
                yield* paths.shoot(page, `vcs-history/${viewport.name}-02-marks.png`)
                yield* Effect.promise(() => page.mouse.move(400, 800))
              }
              yield* goToTrunk(page, panel)
              yield* seeVisible(page, `${graphPanel} [data-vcs-file="src/graph.ts"]`, 30_000)
              yield* paths.shoot(page, `vcs-history/${viewport.name}-02-details.png`)
              if (phone) {
                const heights = yield* Effect.promise(() =>
                  panel.locator('[data-vcs-revision] > button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height)),
                )
                assert.isAtLeast(Math.min(...heights), 44)
                const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
                assert.isAtMost(overflow, 0)
              }
              yield* Effect.promise(() => page.close())
              continue
            }

            // Owner round 12: the tab keeps the kind's title; the header's badge says jj reads this repository.
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-vcs-kind]').innerText()), 'jj')
            if (!phone)
              assert.isFalse(
                yield* Effect.promise(() =>
                  page.evaluate(() => [...document.querySelectorAll('[data-wb-center] [data-wb-tab]')].some(tab => tab.textContent?.includes('Jujutsu'))),
                ),
                'no tab is renamed after the tool',
              )
            // Owner round 8: empty revisions are hidden by default, the current one kept: the other workspaces' fresh heads
            // are not rows until the toggle shows them.
            // ⋯ holds the setting on every width: a checked "Hide empty revisions".
            const more = panel.getByRole('button', { name: 'More repository actions' })
            const emptySetting = page.getByRole('menuitemcheckbox', { name: 'Hide empty revisions' })
            yield* Effect.promise(() => more.click())
            assert.strictEqual(yield* Effect.promise(() => emptySetting.getAttribute('aria-checked')), 'true')
            yield* Effect.promise(() => more.click())
            yield* Effect.promise(() => page.locator('[role="menu"][aria-label="Repository actions"]').waitFor({ state: 'hidden', timeout: 5_000 }))
            // Off ⋯, so its focus ring does not mark the captures.
            yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-workspace="default"]').count()), 1, 'the current one stays')
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-workspace="web-ux"]').count()), 0, 'an empty head is hidden')
            yield* paths.shoot(page, `vcs-history/${viewport.name}-00-hidden-empty.png`)
            // Landed revisions are hidden by default (VisualJJ's work-in-progress view: every change an ancestor of the
            // trunk is done): the trunk's ancestors below its head are not rows until Show landed lists them.
            yield* seeAttached(page, `${graphPanel} [data-vcs-action="landed"][aria-pressed="false"]`)
            assert.strictEqual(
              yield* Effect.promise(() => panel.locator('[data-vcs-revision]', { hasText: 'feat(app): the first screen' }).count()),
              0,
              'a revision the trunk already holds is hidden',
            )
            yield* paths.shoot(page, `vcs-history/${viewport.name}-00-hidden-landed.png`)
            if (phone) {
              // DSH's phone header: the picker, Refresh (the action people press most) and ⋯, on one row.
              const toolbar = yield* Effect.promise(() =>
                panel
                  .locator('[data-vcs-action="more"], [data-vcs-action="refresh"], [data-select-field="vcs-history-root"]')
                  .evaluateAll(buttons => buttons.map(button => ({ top: button.getBoundingClientRect().top, height: button.getBoundingClientRect().height }))),
              )
              assert.lengthOf(toolbar, 3)
              const hidden = yield* Effect.promise(() =>
                panel
                  .locator('[data-vcs-kind], [data-vcs-action="fetch"], [data-vcs-action="landed"]')
                  .evaluateAll(nodes => nodes.map(node => getComputedStyle(node).display)),
              )
              assert.deepStrictEqual(hidden, ['none', 'none', 'none'], 'the tool badge, Show landed and the writes wait in ⋯')
              assert.isAtMost(
                Math.max(...toolbar.map(button => button.top)) - Math.min(...toolbar.map(button => button.top)),
                1,
                'repository actions fit beside the picker',
              )
              assert.isAtLeast(Math.min(...toolbar.map(button => button.height)), 44)
              yield* Effect.promise(() => more.click())
              yield* seeVisible(page, '[role="menu"][aria-label="Repository actions"]')
              yield* Effect.promise(() => page.getByRole('menuitem', { name: 'Push' }).click())
              yield* seeVisible(page, `${graphPanel} [data-vcs-action="cancel-push"]`)
              yield* Effect.promise(() => panel.locator('[data-vcs-action="cancel-push"]').click())
            }
            yield* Effect.promise(() => more.click())
            yield* Effect.promise(() => emptySetting.click())
            yield* seeVisible(page, `${graphPanel} [data-workspace="web-ux"]`)
            // A setting's entry keeps the menu open, so the check is read where it was pressed.
            if (!(yield* Effect.promise(() => page.locator('[role="menu"][aria-label="Repository actions"]').isVisible())))
              yield* Effect.promise(() => more.click())
            assert.strictEqual(yield* Effect.promise(() => emptySetting.getAttribute('aria-checked')), 'false')
            yield* Effect.promise(() => more.click())
            yield* Effect.promise(() => page.locator('[role="menu"][aria-label="Repository actions"]').waitFor({ state: 'hidden', timeout: 5_000 }))
            if (!phone) yield* Effect.promise(() => page.mouse.move(400, 800))
            // Show landed: the trunk's ancestors come back, so the graph tells the whole story again.
            if (phone) {
              yield* Effect.promise(() => panel.getByRole('button', { name: 'More repository actions' }).click())
              yield* Effect.promise(() => page.getByRole('menuitem', { name: 'Show landed revisions' }).click())
            } else {
              yield* Effect.promise(() => panel.locator('[data-vcs-action="landed"]').click())
              // Off the toggle, so its tooltip does not cover the capture.
              yield* Effect.promise(() => page.mouse.move(400, 800))
            }
            yield* seeAttached(page, `${graphPanel} [data-vcs-action="landed"][aria-pressed="true"]`)
            yield* seeVisible(page, `${graphPanel} [data-vcs-revision]:has-text("feat(app): the first screen")`)
            yield* seeVisible(page, `${graphPanel} [data-workspace="web-ux"]`)
            // Every revision of the view is a row: the trunk, the merge and its side, the open branch, three working copies.
            const rows = yield* Effect.promise(() => panel.locator('[data-vcs-revision]').count())
            assert.isAtLeast(rows, 9)
            for (const workspace of ['default', 'web-ux', 'agent-web-ux-c8-views'])
              assert.strictEqual(yield* Effect.promise(() => panel.locator(`[data-workspace="${workspace}"]`).count()), 1, workspace)
            // Owner round 11: `main`, `main@git` and `main@origin` on one revision are one badge, marked as on origin.
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-bookmark="main"][data-remotes="origin"]').count()), 1)
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-bookmark="main@origin"], [data-bookmark="main@git"]').count()), 0)
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-bookmark="r3-c7-rail"]').count()), 1)
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-bookmark="sb-5-chip-menu"]').count()), 1)
            // An empty working copy reads as jj log and DSH write it, an italic "(empty)"; every row has its age and its id.
            assert.include(yield* Effect.promise(() => panel.locator('[data-working-copy="true"] [data-description]').innerText()), '(empty)')
            assert.strictEqual(
              yield* Effect.promise(() => panel.locator('[data-working-copy="true"] [data-vcs-empty]').evaluate(node => getComputedStyle(node).fontStyle)),
              'italic',
            )
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-age]').count()), rows)
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-change-id]').count()), rows)
            // DSH's row: the change id at the end, its unique prefix at the strongest weight a label takes (600, DESIGN.md
            // "Principles" 3 and 4); a workspace chip filled with its lane's colour.
            const id = yield* Effect.promise(() =>
              panel.locator('[data-working-copy="true"] [data-change-id]').evaluate(node => ({
                text: node.textContent ?? '',
                bold: node.firstElementChild?.textContent ?? '',
                weight: node.firstElementChild === null ? '' : getComputedStyle(node.firstElementChild).fontWeight,
              })),
            )
            assert.isAtLeast(id.bold.length, 1)
            assert.isTrue(id.text.startsWith(id.bold), JSON.stringify(id))
            assert.strictEqual(Number(id.weight), 600)
            const chip = yield* Effect.promise(() => panel.locator('[data-workspace="default"]').evaluate(node => getComputedStyle(node).backgroundColor))
            assert.notInclude(['rgba(0, 0, 0, 0)', 'transparent'], chip, 'the workspace chip is filled')
            // A merge draws lanes: some row needs more than one.
            const widest = yield* Effect.promise(() =>
              panel.locator('[data-graph-lanes]').evaluateAll(cells => Math.max(...cells.map(cell => Number(cell.getAttribute('data-graph-lanes'))))),
            )
            assert.isAtLeast(widest, 2)
            yield* paths.shoot(page, `vcs-history/${viewport.name}-01-rows.png`)

            // Who wrote each revision (ask00075, owner: "make that easy to toggle off if needed, from this panel"): the
            // chips row's person button says what the next press does, and a press hides every mark without a read.
            const person = panel.locator('[data-vcs-action="avatars"]')
            assert.strictEqual(yield* Effect.promise(() => person.getAttribute('aria-pressed')), 'true')
            assert.strictEqual(yield* Effect.promise(() => person.getAttribute('aria-label')), 'Hide contributor avatars')
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-vcs-author]').count()), rows)
            yield* Effect.promise(() => person.click())
            yield* seeAttached(page, `${graphPanel} [data-vcs-action="avatars"][aria-pressed="false"][aria-label="Show contributor avatars"]`)
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-vcs-author]').count()), 0)
            if (!phone) yield* Effect.promise(() => page.mouse.move(400, 800))
            yield* paths.shoot(page, `vcs-history/${viewport.name}-01-rows-avatars-off.png`)
            yield* Effect.promise(() => person.click())
            yield* seeAttached(page, `${graphPanel} [data-vcs-action="avatars"][aria-pressed="true"]`)
            assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-vcs-author]').count()), rows)
            if (!phone) yield* Effect.promise(() => page.mouse.move(400, 800))

            // Arrow keys move focus within the history, then Enter opens only the focused revision.
            const options = panel.getByRole('option')
            yield* Effect.promise(() => options.first().focus())
            yield* pressKey(page, 'ArrowDown')
            yield* Effect.promise(() => options.nth(1).and(panel.locator(':focus')).waitFor({ timeout: 5_000 }))
            assert.strictEqual(yield* Effect.promise(() => options.nth(1).getAttribute('aria-selected')), 'false', 'Down does not open a revision')
            yield* pressKey(page, 'ArrowUp')
            yield* Effect.promise(() => options.first().and(panel.locator(':focus')).waitFor({ timeout: 5_000 }))
            yield* pressKey(page, 'Enter')
            yield* Effect.promise(() => options.first().and(panel.locator('[aria-selected="true"]')).waitFor({ timeout: 5_000 }))

            const ageEdges = yield* Effect.promise(() => panel.locator('[data-age]').evaluateAll(ages => ages.map(age => age.getBoundingClientRect().right)))
            assert.isAtMost(Math.max(...ageEdges) - Math.min(...ageEdges), 1, 'ages align regardless of lane and chip widths')

            // The trunk landmark, picked from the target picker, selects `main` and reads its files with `vcs.show`.
            yield* goToTrunk(page, panel)
            yield* seeVisible(page, `${graphPanel} [data-vcs-file="src/graph.ts"]`, 30_000)
            assert.include(yield* Effect.promise(() => panel.locator('[data-vcs-description]').innerText()), 'feat(graph): lanes that turn once')
            yield* paths.shoot(page, `vcs-history/${viewport.name}-02-details.png`)
            // Owner round 8 (item 4): a file's counts come with the details, its patch only once its row is opened.
            assert.match(yield* Effect.promise(() => panel.locator('[data-vcs-file="src/graph.ts"] [data-vcs-counts]').innerText()), /^\+\d+ -\d+$/u)
            yield* Effect.promise(() => panel.locator('[data-vcs-file="src/graph.ts"] > button').click())
            yield* seeVisible(page, `${graphPanel} [data-vcs-patch="Patch of src/graph.ts"] [data-line="add"]`, 30_000)
            yield* paths.shoot(page, `vcs-history/${viewport.name}-03-patch.png`)
            if (!phone) {
              // Owner round 8 (item 3): DSH's right-click menu. Set bookmark… names the trunk's revision, jj writes it.
              yield* goToTrunk(page, panel)
              const trunk = panel.locator('[data-vcs-revision] > button[aria-selected="true"]').first()
              const at = yield* Effect.promise(async () => {
                const box = await trunk.boundingBox()
                return { x: Math.round((box?.x ?? 0) + 120), y: Math.round((box?.y ?? 0) + (box?.height ?? 0) / 2) }
              })
              yield* Effect.promise(() => page.mouse.click(at.x, at.y, { button: 'right' }))
              yield* seeVisible(page, '[data-vcs-row-menu] [data-vcs-menu-item="bookmark"]')
              // It opens at the pointer, once its positioner has measured where that is.
              const menuBox = yield* Effect.promise(async () => {
                const menu = page.locator('[data-vcs-row-menu]:not([data-vcs-row-menu=""])')
                await page
                  .waitForFunction(
                    () => {
                      const popup = document.querySelector('[data-vcs-row-menu]:not([data-vcs-row-menu=""])')?.getBoundingClientRect()
                      return popup !== undefined && popup.top > 0
                    },
                    undefined,
                    { timeout: 5_000 },
                  )
                  .catch(() => undefined)
                return await menu.boundingBox()
              })
              assert.isAtMost(Math.abs((menuBox?.x ?? 0) - at.x), 24, 'the menu opens at the pointer, horizontally')
              assert.isAtMost(Math.abs((menuBox?.y ?? 0) - at.y), 24, 'the menu opens at the pointer, vertically')
              yield* paths.shoot(page, `vcs-history/${viewport.name}-04-row-menu.png`)
              yield* Effect.promise(() => page.locator('[data-vcs-row-menu] [data-vcs-menu-item="bookmark"]').click())
              yield* Effect.promise(() => panel.locator('[data-vcs-draft="bookmark"] input').fill('picked-by-menu'))
              yield* Effect.promise(() => panel.locator('[data-vcs-action="save-draft"]').click())
              yield* seeVisible(page, `${graphPanel} [data-bookmark="picked-by-menu"]`, 30_000)
              // Owner round 8 (item 3) and round 11: a bookmark dragged onto another revision asks under that row, in
              // words, and moves there (`vcs.bookmark.set`) only once confirmed.
              // Collapse the open patch so both ends of the drag fit without scrolling mid-gesture.
              yield* Effect.promise(() => trunk.click())
              const destination = panel.locator('[data-vcs-revision]', { hasText: 'feat(app): the first screen' }).first()
              yield* Effect.promise(() => panel.locator('[data-bookmark="picked-by-menu"]').dragTo(destination))
              const bookmarkCard = `${graphPanel} [data-vcs-revision]:has-text("feat(app): the first screen") [data-vcs-confirm-rewrite="bookmark"]`
              yield* seeVisible(page, bookmarkCard, 30_000)
              assert.match(yield* Effect.promise(() => page.locator(bookmarkCard).innerText()), /Move bookmark “picked-by-menu”/u)
              yield* paths.shoot(page, `vcs-history/${viewport.name}-05-confirm-bookmark.png`)
              yield* Effect.promise(() => page.locator(`${bookmarkCard} [data-vcs-action="confirm-rewrite"]`).click())
              yield* seeVisible(page, `${graphPanel} [data-vcs-revision]:has-text("feat(app): the first screen") [data-bookmark="picked-by-menu"]`, 30_000)
              yield* paths.shoot(page, `vcs-history/${viewport.name}-06-dragged-bookmark.png`)

              // A revision dragged onto another: the card names the branch that moves; Cancel and Escape leave the
              // history as it was, the verb rebases (`jj rebase -b`).
              const onWebUx = () =>
                jj({ args: ['log', '--ignore-working-copy', '--no-graph', '-r', 'parents(sb-5-chip-menu) & web-ux@', '-T', 'change_id'], cwd: project })
              const branch = panel.locator('[data-vcs-revision]', { hasText: 'docs(plans): the history panel' }).first()
              const target = panel.locator('[data-vcs-revision]:has([data-workspace="web-ux"])').first()
              const rebaseCard = `${graphPanel} [data-vcs-revision]:has([data-workspace="web-ux"]) [data-vcs-confirm-rewrite="rebase"]`
              yield* Effect.promise(() => branch.locator(':scope > button').dragTo(target))
              yield* seeVisible(page, rebaseCard, 30_000)
              assert.match(
                yield* Effect.promise(() => page.locator(rebaseCard).innerText()),
                /Rebase branch[\s\S]*docs\(plans\): the history panel[\s\S]*Jujutsu will rebase/u,
              )
              yield* paths.shoot(page, `vcs-history/${viewport.name}-07-confirm-rebase.png`)
              yield* Effect.promise(() => page.locator(`${rebaseCard} [data-vcs-action="cancel-rewrite"]`).click())
              yield* Effect.promise(() => page.locator(rebaseCard).waitFor({ state: 'detached', timeout: 10_000 }))
              yield* Effect.promise(() => branch.locator(':scope > button').dragTo(target))
              yield* seeVisible(page, `${rebaseCard} [data-vcs-action="confirm-rewrite"]:focus`, 30_000)
              yield* pressKey(page, 'Escape')
              yield* Effect.promise(() => page.locator(rebaseCard).waitFor({ state: 'detached', timeout: 10_000 }))
              assert.strictEqual(yield* onWebUx(), '', 'nothing moved before the confirm')
              yield* Effect.promise(() => branch.locator(':scope > button').dragTo(target))
              yield* Effect.promise(() => page.locator(`${rebaseCard} [data-vcs-action="confirm-rewrite"]`).click())
              yield* seeVisible(page, `${graphPanel} [data-vcs-notice]:has-text("Rebased")`, 30_000)
              assert.notStrictEqual(yield* onWebUx(), '', 'the branch now sits on web-ux')

              // Owner ask00082: a row's own actions (jj-view) sit on the row's box, so showing them moves nothing.
              yield* goToTrunk(page, panel)
              const barOf = (row: ReturnType<typeof panel.locator>) => row.locator('[data-vcs-quick-bar]')
              const trunkRow = panel.locator('[data-vcs-revision]:has([data-bookmark="main"][data-remotes="origin"])').first()
              const mutableRow = panel.locator('[data-vcs-revision]', { hasText: 'docs(plans): the history panel' }).first()
              // The two revisions that may leave, and that one pass alone removes: a phone reads this repository after it.
              const scratchOne = panel.locator('[data-vcs-revision]', { hasText: 'chore(scratch): a revision the bar abandons' }).first()
              const scratchTwo = panel.locator('[data-vcs-revision]', { hasText: 'chore(scratch): a second revision the bar abandons' }).first()
              if (phone) {
                // No hover on a phone: the row's bar waits for a wider pane, so its menu stays the way in.
                assert.strictEqual(
                  yield* Effect.promise(() => barOf(mutableRow).evaluate(node => getComputedStyle(node).display)),
                  'none',
                  'a phone reads the row, not a bar over it',
                )
                // And the menu says why it dims the rewrites, in the same words the row bar would have written.
                yield* Effect.promise(() => trunkRow.locator(':scope > button').click({ button: 'right' }))
                const refusedItem = page.locator('[role="menuitem"]', { hasText: 'Abandon… (jj protects it)' })
                yield* seeVisible(page, '[role="menuitem"]', 10_000)
                assert.strictEqual(yield* Effect.promise(() => refusedItem.count()), 1, 'the menu names the reason')
                assert.strictEqual(yield* Effect.promise(() => refusedItem.getAttribute('data-disabled')), 'true')
                for (const label of ['Describe…', 'Edit this change', 'Rebase branch onto…']) {
                  const item = page.locator('[role="menuitem"]', { hasText: `${label} (jj protects it)` })
                  assert.strictEqual(yield* Effect.promise(() => item.getAttribute('data-disabled')), 'true')
                }
                assert.strictEqual(
                  yield* Effect.promise(() => page.locator('[role="menuitem"]', { hasText: 'New change here' }).getAttribute('data-disabled')),
                  null,
                )
                yield* paths.shoot(page, `vcs-history/${viewport.name}-13-menu-reason.png`)
                yield* pressKey(page, 'Escape')
                yield* Effect.promise(() => page.locator('[role="menuitem"]').first().waitFor({ state: 'detached', timeout: 5_000 }))
              } else {
                const heights = () =>
                  panel.locator('[data-vcs-revision] > button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height))
                const before = yield* Effect.promise(heights)
                // How much of the bar shows: `0` hidden, `1` shown. The mechanism (transparent and inert, never
                // `visibility: hidden`, which would take it out of the tab order) is the panel's business, not the test's.
                const tone = (node: Element) => getComputedStyle(node).opacity
                yield* Effect.promise(() => page.mouse.move(400, 800))
                assert.strictEqual(yield* Effect.promise(() => barOf(mutableRow).evaluate(tone)), '0')
                yield* Effect.promise(() => mutableRow.locator(':scope > button').hover())
                assert.strictEqual(yield* Effect.promise(() => barOf(mutableRow).evaluate(tone)), '1')
                assert.deepStrictEqual(yield* Effect.promise(heights), before, 'the actions take no room: no row changes height')
                yield* paths.shoot(page, `vcs-history/${viewport.name}-08-hover-actions.png`)
                // The trunk's row: jj never rewrites it, so the two rewrites are not offered and the reason is written.
                yield* Effect.promise(() => trunkRow.locator(':scope > button').hover())
                yield* seeVisible(page, `${graphPanel} [data-vcs-revision]:has([data-bookmark="main"]) [data-vcs-quick-reason]`, 5_000)
                assert.include(yield* Effect.promise(() => trunkRow.locator('[data-vcs-quick-reason]').innerText()), 'jj protects it')
                assert.strictEqual(yield* Effect.promise(() => trunkRow.locator('[data-vcs-quick="abandon"]').count()), 0)
                assert.strictEqual(yield* Effect.promise(() => trunkRow.locator('[data-vcs-quick="describe"]').count()), 0)
                assert.strictEqual(yield* Effect.promise(() => trunkRow.locator('[data-vcs-quick="new"]').count()), 1)

                // Reaching for an icon does not make it vanish: the pointer leaves the row's button for the bar, presses
                // the verb for real, and the form the menu asks for opens under the row.
                const draft = `${graphPanel} [data-vcs-draft="describe"]`
                const describeIcon = mutableRow.locator('[data-vcs-quick="describe"]')
                yield* Effect.promise(() => mutableRow.locator(':scope > button').hover())
                yield* Effect.promise(() => describeIcon.hover())
                assert.strictEqual(yield* Effect.promise(() => barOf(mutableRow).evaluate(tone)), '1', 'reaching for an icon keeps it shown')
                yield* Effect.promise(() => describeIcon.click())
                yield* seeVisible(page, draft, 5_000)
                yield* Effect.promise(() => panel.locator('[data-vcs-action="cancel-draft"]').click())
                yield* Effect.promise(() => page.locator(draft).waitFor({ state: 'detached', timeout: 5_000 }))
                // A mouse click that opens a revision takes the focus with it, and the row gives its age and id back
                // (`:focus-visible`, never `:focus`): the bar is none of the keyboard's business until it asks.
                yield* Effect.promise(() => mutableRow.locator(':scope > button').click())
                yield* seeVisible(page, `${graphPanel} [data-vcs-detail]`, 15_000)
                // Off the row: the pointer was the only thing holding the bar there, and a click's focus must not.
                yield* Effect.promise(() => page.mouse.move(400, 800))
                assert.strictEqual(yield* Effect.promise(() => barOf(mutableRow).evaluate(tone)), '0')
                assert.strictEqual(
                  yield* Effect.promise(() => mutableRow.locator('[data-age]').evaluate(node => getComputedStyle(node).opacity)),
                  '1',
                  'a click that opens a revision gives its age and id back',
                )
                // The keyboard reaches the same two verbs: Tab from the open row lands on its first icon, which shows
                // itself and the row's age going, and Enter opens the same form.
                yield* pressKey(page, 'Tab')
                assert.strictEqual(
                  yield* Effect.promise(() => page.evaluate(() => document.activeElement?.getAttribute('data-vcs-quick') ?? '')),
                  'describe',
                  'Tab moves from the row into its own bar',
                )
                assert.strictEqual(yield* Effect.promise(() => barOf(mutableRow).evaluate(tone)), '1', 'the focus in an icon keeps it shown')
                yield* pressKey(page, 'Enter')
                yield* seeVisible(page, draft, 5_000)
                yield* Effect.promise(() => panel.locator('[data-vcs-action="cancel-draft"]').click())
                yield* Effect.promise(() => page.locator(draft).waitFor({ state: 'detached', timeout: 5_000 }))
                // Back to the trunk, so the captures and the bar below start from the same row they did before.
                yield* goToTrunk(page, panel)
              }

              // Shift and Cmd mark revisions; the bar says how many and keeps a verb off it when one of them is refused.
              yield* Effect.promise(() => trunkRow.locator(':scope > button').click({ modifiers: ['Meta'] }))
              yield* seeVisible(page, `${graphPanel} [data-vcs-marks="1"]`, 5_000)
              assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="abandon"]').count()), 0)
              assert.include(
                (yield* Effect.promise(() => panel.locator('[data-vcs-marks-reason]').textContent())) ?? '',
                'feat(graph): lanes that turn once”: jj protects it',
              )
              yield* paths.shoot(page, `vcs-history/${viewport.name}-09-marks-refused.png`)
              // Shift marks the range from the open branch down to the trunk, which the guard refuses: the bar counts
              // both and keeps the verb off them.
              yield* Effect.promise(() => mutableRow.locator(':scope > button').click())
              yield* Effect.promise(() => trunkRow.locator(':scope > button').click({ modifiers: ['Shift'] }))
              yield* seeVisible(page, `${graphPanel} [data-vcs-marks]`, 5_000)
              assert.isAtLeast(
                Number(yield* Effect.promise(() => panel.locator('[data-vcs-marks]').getAttribute('data-vcs-marks'))),
                2,
                'Shift marks every row between the open revision and the trunk',
              )
              assert.strictEqual(yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="abandon"]').count()), 0)
              assert.include(
                (yield* Effect.promise(() => panel.locator('[data-vcs-marks-reason]').textContent())) ?? '',
                'feat(graph): lanes that turn once”: jj protects it',
              )
              yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="clear"]').click())
              yield* Effect.promise(() => panel.locator('[data-vcs-marks]').waitFor({ state: 'detached', timeout: 5_000 }))
              if (!phone) {
                // Two revisions that may leave, marked one by one with Cmd: the bar offers the verb, the card asks in
                // words over exactly them, and the trunk and the open branch stay untouched.
                const markCount = () => panel.locator('[data-vcs-marks]').getAttribute('data-vcs-marks')
                yield* Effect.promise(() => scratchOne.locator(':scope > button').click({ modifiers: ['Meta'] }))
                assert.strictEqual(yield* Effect.promise(markCount), '1', 'Cmd marks the one pressed')
                yield* Effect.promise(() => scratchTwo.locator(':scope > button').click({ modifiers: ['Meta'] }))
                assert.strictEqual(yield* Effect.promise(markCount), '2', 'Cmd marks the second one too')
                const refused = yield* Effect.promise(() => panel.locator('[data-vcs-marks-reason]').allInnerTexts())
                assert.deepStrictEqual(refused, [], `neither marked revision is refused: ${refused.join(' ')}`)
                assert.match(yield* Effect.promise(() => panel.locator('[data-vcs-marks] > span').first().innerText()), /^\d+ revisions?$/u)
                yield* paths.shoot(page, `vcs-history/${viewport.name}-10-marks.png`)
                // The bar's second verb: Describe… opens its form in the bar over the same marks; Cancel keeps them.
                yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="describe"]').click())
                yield* seeVisible(page, `${graphPanel} [data-vcs-describe-set="2"]`, 5_000)
                yield* paths.shoot(page, `vcs-history/${viewport.name}-14-describe-set.png`)
                yield* Effect.promise(() => panel.locator('[data-vcs-action="cancel-describe-set"]').click())
                yield* Effect.promise(() => panel.locator('[data-vcs-describe-set]').waitFor({ state: 'detached', timeout: 5_000 }))
                assert.strictEqual(yield* Effect.promise(markCount), '2', 'Cancel keeps the marks')
                // The bar's verb asks first, in words, over exactly the marked revisions.
                const markedCount = Number(yield* Effect.promise(markCount))
                yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="abandon"]').click())
                yield* seeVisible(page, `${graphPanel} [data-vcs-confirm-abandon-set="${markedCount}"]`, 5_000)
                assert.strictEqual(
                  yield* Effect.promise(() => panel.locator('[data-vcs-confirm-abandon-set] li').count()),
                  markedCount,
                  'the card lists every revision that will leave',
                )
                yield* paths.shoot(page, `vcs-history/${viewport.name}-11-confirm-abandon-set.png`)
                yield* Effect.promise(() => panel.locator('[data-vcs-confirm-abandon-set] [data-vcs-action="confirm-abandon-set"]').click())
                yield* seeVisible(page, `${graphPanel} [data-vcs-notice]:has-text("abandoned")`, 30_000)
                // Both marked revisions left the history; the trunk and the open branch are still there.
                for (const row of [scratchOne, scratchTwo]) yield* Effect.promise(() => row.waitFor({ state: 'detached', timeout: 15_000 }))
                yield* seeVisible(page, `${graphPanel} [data-vcs-revision]:has([data-bookmark="main"][data-remotes="origin"])`, 15_000)
                yield* seeVisible(page, `${graphPanel} [data-vcs-revision]:has([data-bookmark="sb-5-chip-menu"])`, 15_000)
                yield* paths.shoot(page, `vcs-history/${viewport.name}-12-abandoned.png`)
              }
            }

            if (phone && viewport.deep === true) {
              // A touch has no Shift or Cmd: ⋯ Select revisions turns a tap into a mark until Done (work item a7kd3m2p).
              // The desktop pass abandoned the scratch revisions, so the open branch is the one a phone may rewrite.
              yield* Effect.promise(() => panel.locator('[data-vcs-action="more"]').click())
              yield* Effect.promise(() => page.locator('[data-vcs-menu-action="select"]').click())
              yield* seeVisible(page, `${graphPanel} [data-vcs-marks="0"]`, 5_000)
              const openBranch = panel.locator('[data-vcs-revision]', { hasText: 'docs(plans): the history panel' }).first()
              yield* Effect.promise(() => openBranch.locator(':scope > button').tap())
              yield* seeVisible(page, `${graphPanel} [data-vcs-marks="1"]`, 5_000)
              const targets = yield* Effect.promise(() =>
                panel.locator('[data-vcs-marks] button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height)),
              )
              assert.isAtLeast(Math.min(...targets), 44, 'the bar’s verbs are 44 px targets on a phone')
              yield* paths.shoot(page, `vcs-history/${viewport.name}-15-select-mode.png`)
              yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="describe"]').click())
              yield* seeVisible(page, `${graphPanel} [data-vcs-describe-set="1"]`, 5_000)
              yield* paths.shoot(page, `vcs-history/${viewport.name}-14-describe-set.png`)
              yield* Effect.promise(() => panel.locator('[data-vcs-action="cancel-describe-set"]').click())
              yield* Effect.promise(() => panel.locator('[data-vcs-marks-action="clear"]').click())
              yield* Effect.promise(() => panel.locator('[data-vcs-marks]').waitFor({ state: 'detached', timeout: 5_000 }))
            }

            if (phone) {
              // A phone keeps every row a 44 px target and never pans sideways.
              const heights = yield* Effect.promise(() =>
                panel.locator('[data-vcs-revision] > button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height)),
              )
              assert.isAtLeast(Math.min(...heights), 44)
              const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
              assert.isAtMost(overflow, 0)
              // The chips row's three controls keep their one line and their 44 px targets at 390 px and at 360 px.
              for (const width of [390, 360]) {
                if (width !== 390) yield* Effect.promise(() => page.setViewportSize({ width, height: 800 }))
                // The frame the resize painted in.
                yield* Effect.promise(() => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined))))))
                const line = yield* Effect.promise(() =>
                  panel.locator('[data-vcs-action="filter"], [data-vcs-action="avatars"], [data-vcs-action="search"]').evaluateAll(buttons =>
                    buttons.map(button => {
                      const box = button.getBoundingClientRect()
                      return { top: box.top, width: box.width, height: box.height }
                    }),
                  ),
                )
                assert.lengthOf(line, 3)
                assert.isAtMost(
                  Math.max(...line.map(button => button.top)) - Math.min(...line.map(button => button.top)),
                  1,
                  `the chips row fits one line at ${width} px`,
                )
                assert.isAtLeast(Math.min(...line.map(button => button.width)), 44)
                assert.isAtLeast(Math.min(...line.map(button => button.height)), 44)
                const panned = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
                assert.isAtMost(panned, 0, `the panel never pans sideways at ${width} px`)
              }
            }
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then four viewports (both widths, light and dark) of a
      // palette open of a lazy island chunk.
      300_000,
    )
  })
})
