import { assert, describe, it } from '@effect/vitest'
import { jj, runChild } from '@notrecode/kernel-test/child'
import type { Locator, Page } from '@playwright/test'
import { Clock, Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, pressKey, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The VCS graph on the real dev app, at 1280 and 390 px, over a scratch jj repository shaped like a working
 * project: a trunk with a pushed `main` (so `main@origin` is a dashed remote bookmark), a merged side branch, a bookmark
 * on an open branch, two more workspaces whose working copies sit on the trunk, and this checkout's empty working copy.
 *
 * The panel kind asks for a rail tab (`rail: true`), so the left rail offers it on first load and the palette can
 * reveal it without caring which dock holds it. Every row
 * comes from `vcs.log` and every detail from `vcs.show`; the test reads only the DOM.
 *
 * Screenshots under `apps/web/artifacts/vcs-history/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** The scratch project: its revisions are the ones the panel must draw. */
const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-history-' })
  const project = path.join(parent, 'Atlas')
  const remote = path.join(parent, 'remote.git')
  const now = yield* Clock.currentTimeMillis
  const atAge = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
  const commit = (options: { readonly file: string; readonly message: string; readonly minutes: number }) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(project, options.file), `${options.message}\n`)
      yield* jj({ args: ['describe', '-m', options.message], cwd: project })
      yield* jj({ args: ['metaedit', '--author-timestamp', atAge(options.minutes)], cwd: project })
      yield* jj({ args: ['new'], cwd: project })
    })
  yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
  yield* runChild({ command: 'git', args: ['init', '--bare', '-b', 'main', remote], cwd: parent })
  yield* jj({ args: ['git', 'init'], cwd: project })
  yield* commit({ file: 'README.md', message: 'docs: the project readme', minutes: 3_720 })
  yield* commit({ file: 'src/app.ts', message: 'feat(app): the first screen', minutes: 1_620 })
  yield* commit({ file: 'src/list.ts', message: 'feat(list): rows with lanes and badges', minutes: 330 })
  // A side branch off `feat(app)`, merged back into the trunk.
  yield* jj({ args: ['new', 'description(substring:"feat(app)")', '-m', 'fix(list): keep rows one line'], cwd: project, env: { JJ_TIMESTAMP: atAge(210) } })
  yield* fs.writeFileString(path.join(project, 'src/row.ts'), 'row\n')
  yield* jj({ args: ['bookmark', 'create', 'r3-c7-rail', '-r', '@'], cwd: project })
  yield* jj({ args: ['new', 'r3-c7-rail', 'description(substring:"feat(list)")', '-m', 'merge: the rail fix'], cwd: project, env: { JJ_TIMESTAMP: atAge(90) } })
  yield* jj({ args: ['new'], cwd: project })
  yield* commit({ file: 'src/graph.ts', message: 'feat(graph): lanes that turn once', minutes: 38 })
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
  // Two more workspaces, each with an empty working copy on the trunk.
  for (const name of ['web-ux', 'agent-web-ux-c8-views']) {
    yield* jj({ args: ['workspace', 'add', '--name', name, '-r', 'main', path.join(parent, name)], cwd: project })
  }

  return project
})

/** Waits for an element to be drawn, bounded: a step that never arrives names its selector. */
const attachedWithin = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** The palette, open and holding one row: a cold dev server answers the shortcut only once its shell is up. */
const paletteWith = (page: Page, row: { readonly query: string; readonly value: string }) =>
  Effect.gen(function* () {
    const selector = `#palette-list [data-value="${row.value}"]`
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!(yield* attachedWithin(page, '#palette-input', 20_000))) {
        yield* pressKey(page, `${modKey}+k`)
        continue
      }
      yield* fill(page, '#palette-input', row.query)
      if (yield* attachedWithin(page, selector, 20_000)) return selector
    }
    yield* seeVisible(page, selector, 60_000)

    return selector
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
          const { paths, openAt, pageErrors } = yield* openSession('[]', { devArgs: ['--project', project] })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'vcs-history'), { recursive: true })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/')
            yield* seeAttached(page, '#connection[data-status="connected"]')
            const phone = viewport.width < 768
            if (!phone) {
              // The kind asked for a place in the left rail: the first load offers it a tab there, named for no one tool.
              yield* seeVisible(page, '[data-wb-rail="left"] [data-wb-rail-item]:has-text("VCS")', 60_000)
            }

            const selector = yield* paletteWith(page, { query: 'Open VCS graph', value: 'action:panel.open:vcs-history' })
            yield* Effect.promise(() => page.locator(selector).first().click())
            yield* seeVisible(page, `${graphPanel} [data-vcs-rows]`, 60_000)
            yield* seeVisible(page, `${graphPanel} [data-vcs-source="server-project"]:has-text("Atlas")`)
            const panel = page.locator(graphPanel).first()
            if (!phone) {
              // Match the reference graph's ~630 px dock without resizing the browser viewport.
              const splitter = page.getByRole('separator', { name: 'Resize the left sidebar' })
              for (let step = 0; step < 6; step += 1) yield* Effect.promise(() => splitter.press('Shift+ArrowRight'))
              assert.isAtLeast(yield* Effect.promise(() => panel.evaluate(node => node.getBoundingClientRect().width)), 600)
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
            }

            if (phone) {
              // A phone keeps every row a 44 px target and never pans sideways.
              const heights = yield* Effect.promise(() =>
                panel.locator('[data-vcs-revision] > button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height)),
              )
              assert.isAtLeast(Math.min(...heights), 44)
              const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
              assert.isAtMost(overflow, 0)
            }
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports' palette open of a lazy island chunk.
      240_000,
    )
  })
})
