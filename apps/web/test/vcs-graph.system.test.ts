import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, platform, pressKey, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The VCS graph on a plain git project (owner round 12: "it should just work with git & no jj"), on the real dev app at
 * 1280 and 390 px. The scratch project has a trunk with a pushed `main` (an `origin/main` remote branch), a merged
 * feature branch, a tag, and uncommitted work: a modified file, a staged one and an untracked one. The panel reads it
 * through git alone: a `git` badge, the uncommitted changes as the top row, refs as badges, a commit's files and a
 * file's patch; on desktop, Set branch… creates a branch from the row menu and a dragged branch moves only after the
 * inline confirm.
 *
 * Screenshots under `apps/web/artifacts/vcs-graph/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

/** Runs git in the scratch project, dying with its stderr: the test asserts on the panel, not on git's exit code. */
const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(runChild({ command: 'git', args: ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], cwd, env: identity }), run =>
    run.exitCode === 0 ? Effect.succeed(run.stdout.trim()) : Effect.die(new Error(`git ${args.join(' ')} failed in ${cwd}: ${run.stderr}`)),
  )

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-graph-' })
  const project = path.join(parent, 'app')
  yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
  yield* git(project, ['init', '-b', 'main'])
  const commit = (file: string, message: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(project, file), `${message}\n`)
      yield* git(project, ['add', '-A'])
      yield* git(project, ['commit', '--no-verify', '-m', message])
    })
  yield* commit('README.md', 'docs: the project readme')
  yield* commit('src/app.ts', 'feat(app): the first screen')
  yield* git(project, ['tag', 'v0.1'])
  // A feature branch, merged back into the trunk.
  yield* git(project, ['checkout', '-b', 'list-rows'])
  yield* commit('src/list.ts', 'feat(list): rows with lanes and badges')
  yield* git(project, ['checkout', 'main'])
  yield* commit('src/graph.ts', 'feat(graph): lanes that turn once')
  yield* git(project, ['merge', '--no-ff', '--no-edit', '-m', 'merge: the list rows', 'list-rows'])
  yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  // Uncommitted work: a modified file, a staged new one and an untracked one.
  yield* fs.writeFileString(path.join(project, 'src/app.ts'), 'feat(app): the first screen\nexport const title = "notrecode"\n')
  yield* fs.writeFileString(path.join(project, 'src/staged.ts'), 'export const staged = true\n')
  yield* git(project, ['add', 'src/staged.ts'])
  yield* fs.writeFileString(path.join(project, 'NOTES.md'), 'notes\n')

  return project
})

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

const panelIn = (scope: string) => `${scope} #vcs-history-panel[data-vcs="git"]`

describe('VCS graph on git', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a plain git project: the git badge, uncommitted changes on top, refs as badges, a commit and its patch; a branch made and moved after the confirm',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { paths, openAt, pageErrors } = yield* openSession('[]', { devArgs: ['--project', project] })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'vcs-graph'), { recursive: true })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/')
            yield* seeAttached(page, '#connection[data-status="connected"]')
            const phone = viewport.width < 768
            if (!phone) yield* seeVisible(page, '[data-wb-rail="left"] [data-wb-rail-item]:has-text("VCS")', 60_000)

            const selector = yield* paletteWith(page, { query: 'Open VCS graph', value: 'action:panel.open:vcs-history' })
            yield* Effect.promise(() => page.locator(selector).first().click())
            // The kind has a tab in the left rail (vcs-history.system.test.ts): the palette opens that one, not a centre copy.
            const scope = 'body'
            // No thread is focused: the graph falls back to the server's own project (2204a914) and says so in its source chip.
            yield* seeVisible(page, `${scope} #vcs-history-panel [data-vcs-source="server-project"] [data-select-field="vcs-history-root"]`, 60_000)
            yield* paths.shoot(page, `vcs-graph/${viewport.name}-00-no-thread.png`)
            yield* Effect.promise(() => page.locator(`${scope} #vcs-history-panel [data-select-field="vcs-history-root"]`).first().click())
            yield* Effect.promise(() => page.locator('[data-select-option="vcs-history-root"][data-value$="/app"]').first().click())
            const inPanel = (inner: string) => `${panelIn(scope)} ${inner}`
            yield* seeVisible(page, inPanel('[data-vcs-rows]'), 60_000)
            const panel = page.locator(panelIn(scope)).first()
            const text = (inner: string) => Effect.promise(() => panel.locator(inner).first().innerText())
            const count = (inner: string) => Effect.promise(() => panel.locator(inner).count())

            // VisualJJ's work-in-progress view: every commit main already holds is hidden, so Show landed lists the whole
            // history again (on a phone it is the ⋯ menu's item).
            if (phone) {
              yield* Effect.promise(() => panel.getByRole('button', { name: 'More repository actions' }).click())
              yield* Effect.promise(() => page.getByRole('menuitem', { name: 'Show landed revisions' }).click())
            } else yield* Effect.promise(() => panel.locator('[data-vcs-action="landed"]').click())
            yield* seeAttached(page, inPanel('[data-vcs-action="landed"][aria-pressed="true"]'))
            // The toggle flips before the wider log arrives: the tag on a landed commit says it has.
            yield* seeAttached(page, inPanel('[data-tag="v0.1"]'))

            assert.strictEqual(yield* text('[data-vcs-kind]'), 'git')
            assert.strictEqual(yield* count('[data-vcs-action="undo"]'), 0, 'git has no Undo, and it is not drawn dimmed')
            // The uncommitted changes are the first row, the working copy, on top of the merge.
            const first = panel.locator('[data-vcs-revision]').first()
            assert.strictEqual(yield* Effect.promise(() => first.getAttribute('data-vcs-revision')), '@')
            assert.include(yield* Effect.promise(() => first.innerText()), 'Uncommitted changes')
            assert.strictEqual(yield* Effect.promise(() => first.locator('[data-working-copy="true"]').count()), 1)
            assert.isAtLeast(yield* count('[data-vcs-revision]'), 6)
            // Refs: `main` with the remote that holds it, the merged branch, the tag.
            assert.strictEqual(yield* count('[data-bookmark="main"][data-remotes="origin"]'), 1)
            assert.strictEqual(yield* count('[data-bookmark="list-rows"]'), 1)
            assert.strictEqual(yield* count('[data-tag="v0.1"]'), 1)
            const widest = yield* Effect.promise(() =>
              panel.locator('[data-graph-lanes]').evaluateAll(cells => Math.max(...cells.map(cell => Number(cell.getAttribute('data-graph-lanes'))))),
            )
            assert.isAtLeast(widest, 2, 'the merge draws two lanes')
            yield* paths.shoot(page, `vcs-graph/${viewport.name}-01-rows.png`)

            // The uncommitted row opens on its files: modified, staged and untracked, each with its counts.
            yield* Effect.promise(() => first.locator(':scope > button').click())
            yield* seeVisible(page, inPanel('[data-vcs-file="NOTES.md"]'), 30_000)
            assert.strictEqual(yield* text('[data-vcs-file="src/app.ts"] [data-vcs-counts]'), '+1 -0')
            assert.strictEqual(yield* count('[data-vcs-file="src/staged.ts"]'), 1)
            yield* Effect.promise(() => panel.locator('[data-vcs-file="NOTES.md"] > button').click())
            yield* seeVisible(page, inPanel('[data-vcs-patch="Patch of NOTES.md"] [data-line="add"]'), 30_000)
            yield* paths.shoot(page, `vcs-graph/${viewport.name}-02-uncommitted.png`)

            // A commit: its whole message, its files and one file's patch.
            const commitRow = panel.locator('[data-vcs-revision]', { hasText: 'feat(list): rows with lanes and badges' }).first()
            yield* Effect.promise(() => commitRow.locator(':scope > button').click())
            yield* seeVisible(page, inPanel('[data-vcs-file="src/list.ts"]'), 30_000)
            assert.include(yield* text('[data-vcs-description]'), 'feat(list): rows with lanes and badges')
            assert.strictEqual(yield* text('[data-vcs-file="src/list.ts"] [data-vcs-counts]'), '+1 -0')
            yield* Effect.promise(() => panel.locator('[data-vcs-file="src/list.ts"] > button').click())
            yield* seeVisible(page, inPanel('[data-vcs-patch="Patch of src/list.ts"] [data-line="add"]'), 30_000)
            yield* paths.shoot(page, `vcs-graph/${viewport.name}-03-patch.png`)

            if (!phone) {
              // Set branch… from the row menu: the form under the row, then git makes the branch.
              const readme = panel.locator('[data-vcs-revision]', { hasText: 'docs: the project readme' }).first()
              yield* Effect.promise(() => readme.locator(':scope > button').click({ button: 'right', position: { x: 160, y: 10 } }))
              yield* seeVisible(page, '[data-vcs-row-menu] [data-vcs-menu-item="bookmark"]')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-vcs-row-menu] [data-vcs-menu-item="rebase"]').count()), 0)
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-vcs-row-menu] [data-vcs-menu-item="bookmark"]').innerText()), 'Set branch…')
              yield* paths.shoot(page, `vcs-graph/${viewport.name}-04-row-menu.png`)
              yield* Effect.promise(() => page.locator('[data-vcs-row-menu] [data-vcs-menu-item="bookmark"]').click())
              yield* Effect.promise(() => panel.locator('[data-vcs-draft="bookmark"] input').fill('release-prep'))
              yield* paths.shoot(page, `vcs-graph/${viewport.name}-05-branch-form.png`)
              yield* Effect.promise(() => panel.locator('[data-vcs-action="save-draft"]').click())
              yield* seeVisible(page, inPanel('[data-vcs-revision]:has-text("docs: the project readme") [data-bookmark="release-prep"]'), 30_000)
              const readmeCommit = yield* git(project, ['rev-parse', 'HEAD~3'])
              assert.strictEqual(yield* git(project, ['rev-parse', 'release-prep']), readmeCommit)

              // The branch dragged onto another commit asks under that row in git's words, and moves only once confirmed.
              const destination = panel.locator('[data-vcs-revision]', { hasText: 'feat(graph): lanes that turn once' }).first()
              yield* Effect.promise(() => panel.locator('[data-bookmark="release-prep"]').dragTo(destination))
              const card = inPanel('[data-vcs-revision]:has-text("feat(graph): lanes that turn once") [data-vcs-confirm-rewrite="bookmark"]')
              yield* seeVisible(page, card, 30_000)
              assert.match(yield* Effect.promise(() => page.locator(card).innerText()), /Move branch “release-prep”[\s\S]*forwards[\s\S]*git branch --force/u)
              assert.strictEqual(yield* git(project, ['rev-parse', 'release-prep']), readmeCommit, 'nothing moved before the confirm')
              yield* paths.shoot(page, `vcs-graph/${viewport.name}-06-confirm-branch.png`)
              yield* Effect.promise(() => page.locator(`${card} [data-vcs-action="confirm-rewrite"]`).click())
              yield* seeVisible(page, inPanel('[data-vcs-revision]:has-text("feat(graph): lanes that turn once") [data-bookmark="release-prep"]'), 30_000)
              assert.strictEqual(yield* git(project, ['rev-parse', 'release-prep']), yield* git(project, ['rev-parse', 'HEAD^1']))
            }

            if (phone) {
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
