import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { fill, notreCli, openSession, platform, press, pressKey, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round 13: the VCS graph detects the repository of the folder a thread runs in — "if the current folder is a
 * git/jj repo and if yes if either it is a git worktree/jj workspace or the root" — on a server started without
 * `--project`. A thread is started in a git folder from the composer's folder chip; the VCS graph then reads that
 * repository, names the tool and the checkout, offers the folders as repositories (a linked worktree reads as one),
 * and its head row is one quiet target picker. The tab says VCS graph, never Jujutsu.
 *
 * Screenshots under `apps/web/artifacts/vcs-r13/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 900 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(runChild({ command: 'git', args: ['-c', 'commit.gpgsign=false', ...args], cwd, env: identity }), run =>
    run.exitCode === 0 ? Effect.succeed(run.stdout.trim()) : Effect.die(new Error(`git ${args.join(' ')} failed in ${cwd}: ${run.stderr}`)),
  )

/** A git repository `app` with a pushed-looking `main` and a linked worktree `app-feature` on its own branch. */
const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-vcs-r13-' }))
  const project = path.join(parent, 'app')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* git(project, ['init', '-b', 'main'])
  for (const [file, message] of [
    ['README.md', 'docs: the project readme'],
    ['app.ts', 'feat(app): the first screen'],
  ] as const) {
    yield* fs.writeFileString(path.join(project, file), `${message}\n`)
    yield* git(project, ['add', '-A'])
    yield* git(project, ['commit', '--no-verify', '-m', message])
  }
  yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  const worktree = path.join(parent, 'app-feature')
  yield* git(project, ['worktree', 'add', '-b', 'feature', worktree])
  yield* fs.writeFileString(path.join(worktree, 'feature.ts'), 'feature\n')
  yield* git(worktree, ['add', '-A'])
  yield* git(worktree, ['commit', '--no-verify', '-m', 'feat: the feature branch'])

  return { project, worktree }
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

const panel = '#vcs-history-panel[data-vcs="git"]'

describe('VCS graph of a thread folder', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a server without --project: a thread started in a git folder, its graph, the worktree in the picker, the target picker',
      () =>
        Effect.gen(function* () {
          const { project, worktree } = yield* makeRepository
          const session = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]))
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(session.paths.artifacts, 'vcs-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', worktree])
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/')
          yield* seeAttached(page, '#connection[data-status="connected"]')

          // The start bar's folder chip starts the thread in the git folder.
          const chip = page.locator('[data-part="start-bar-row"] [data-project-chip]')
          yield* Effect.promise(() => chip.waitFor({ state: 'visible', timeout: 15_000 }))
          yield* Effect.promise(() => chip.click())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
          yield* seeVisible(page, `[data-part="start-bar-row"] [data-project-chip="${project}"]`, 10_000)
          yield* fill(page, '#message-draft', 'Hello from the app folder')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')

          // The rail offers the graph under its kind's title, and the palette opens it on the folder used last.
          yield* seeVisible(page, '[data-wb-rail="left"] [data-wb-rail-item]:has-text("VCS")', 60_000)
          const selector = yield* paletteWith(page, { query: 'Open VCS graph', value: 'action:panel.open:vcs-history' })
          yield* Effect.promise(() => page.locator(selector).first().click())
          yield* seeVisible(page, `${panel}[data-vcs-root="${project}"] [data-vcs-rows]`, 60_000)
          const graph = page.locator(panel).first()
          assert.strictEqual(yield* Effect.promise(() => graph.locator('[data-vcs-kind]').innerText()), 'git')
          assert.strictEqual(yield* Effect.promise(() => graph.locator('[data-vcs-kind]').getAttribute('data-vcs-checkout')), 'root')
          assert.isFalse(
            yield* Effect.promise(() =>
              page.evaluate(() => [...document.querySelectorAll('[data-wb-tab], [data-wb-rail-item]')].some(tab => tab.textContent?.includes('Jujutsu'))),
            ),
            'no tab or rail item is named after one tool',
          )
          yield* session.paths.shoot(page, 'vcs-r13/desktop-01-thread-folder.png')

          // The head row: one quiet target picker; its menu lists the landmarks and a pick selects that revision.
          yield* Effect.promise(() => graph.locator('[data-vcs-target]').click())
          yield* seeVisible(page, '[data-vcs-landmark="trunk"]')
          // The kit places the menu under its trigger once it measured it: shoot it there, not at the viewport's corner.
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => {
                const item = document.querySelector('[data-vcs-landmark="trunk"]')?.getBoundingClientRect()
                const trigger = document.querySelector('[data-vcs-target]')?.getBoundingClientRect()
                return item !== undefined && trigger !== undefined && item.top >= trigger.bottom
              },
              null,
              { timeout: 5_000 },
            ),
          )
          yield* session.paths.shoot(page, 'vcs-r13/desktop-02-target-picker.png')
          yield* Effect.promise(() => page.locator('[data-vcs-landmark="trunk"]').click())
          // Here the trunk is also the checkout's own revision: the picker names the landmark picked.
          yield* seeVisible(page, `${panel} [data-vcs-target="trunk"]`, 10_000)
          yield* seeVisible(page, `${panel} [data-vcs-revision]:has-text("feat(app): the first screen") > button[aria-selected="true"]`, 10_000)
          yield* seeVisible(page, `${panel} [data-vcs-file="app.ts"]`, 30_000)

          // The worktree, picked as a repository: the same repository, read from its checkout, named as one.
          yield* Effect.promise(() => graph.locator('[data-select-field="vcs-history-root"]').click())
          yield* Effect.promise(() => page.locator(`[data-select-option="vcs-history-root"][data-value="${worktree}"]`).click())
          yield* seeVisible(page, `${panel}[data-vcs-root="${worktree}"] [data-vcs-kind][data-vcs-checkout="worktree"]`, 30_000)
          assert.include(yield* Effect.promise(() => graph.locator('[data-select-field="vcs-history-root"]').innerText()), 'app · app-feature')
          yield* seeText(page, panel, 'feat: the feature branch')
          yield* session.paths.shoot(page, 'vcs-r13/desktop-03-worktree.png')

          // A phone: the graph at 390 px (the phone layout draws the panel anew, on the folder used last); every target 44 px.
          yield* Effect.promise(() => page.setViewportSize({ width: phone.width, height: phone.height }))
          yield* seeVisible(page, `${panel} [data-vcs-target]`, 30_000)
          const target = yield* Effect.promise(() => graph.locator('[data-vcs-target]').boundingBox())
          assert.isAtLeast(target?.height ?? 0, 44)
          const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
          assert.isAtMost(overflow, 0)
          yield* session.paths.shoot(page, 'vcs-r13/phone-01-graph.png')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, a scripted turn, two CLI writes and the lazy panel chunk.
      240_000,
    )
  })
})
