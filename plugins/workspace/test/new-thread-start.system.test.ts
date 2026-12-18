import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, notreCli, openSession, platform, press, seeAttached, seeText, seeVisible } from '@notrecode/web-plugin/testing'
import { coldLoad, desktop, git, makeFolders, phone, placed, Threads, Workspaces } from './new-thread-folders.ts'

/**
 * Owner round 13 (R13-I): the new-thread page says where a thread will work, as t3code's run context and DSH's own
 * workspace do. Under the composer the start bar holds the folder, where it works (in the folder, or a new worktree from
 * a branch) and the machine it runs on. Picking a git folder and New worktree, then sending, starts the thread in a
 * fresh worktree of that repository; the pick is remembered for the folder.
 *
 * Screenshots under `plugins/workspace/artifacts/` and `new-thread-r17/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

describe('web: where a new thread works', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'picks a git folder and New worktree from a branch: the thread runs in a fresh worktree of that repository',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, server } = yield* makeFolders
          const session = yield* openSession(JSON.stringify([{ text: ['Working in the worktree.'] }]), {
            devArgs: ['--project', server],
            lastFolder: '',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/?view=threads', coldLoad)
          yield* seeAttached(page, '#connection[data-status="connected"]')

          // The empty page offers the three choices under the composer, and assumes no folder: not the server's own.
          const row = '[data-part="start-bar-row"]'
          yield* seeVisible(page, `${row} [data-project-chip]`, 15_000)
          yield* seeText(page, row, 'No folder')
          yield* seeText(page, row, 'In the folder')
          yield* seeText(page, row, 'This machine')
          yield* session.paths.shoot(page, 'new-thread-r13/desktop-01-empty-page.png')

          // The folder: the git repository.
          yield* Effect.promise(() => page.locator(`${row} [data-project-chip]`).click())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
          yield* seeVisible(page, `${row} [data-project-chip="${project}"]`, 10_000)

          // Where: its menu offers New worktree from the branches; the release branch is picked.
          const where = `${row} button[data-start-where]`
          yield* seeVisible(page, where, 10_000)
          yield* Effect.promise(() => page.locator(where).click())
          yield* Effect.promise(() => page.waitForFunction(placed, 'thread-start-where-popup', { timeout: 10_000 }))
          yield* seeText(page, '#thread-start-where-popup', 'New worktree from')
          yield* seeVisible(page, '[data-where-option="base:release"]', 10_000)
          yield* session.paths.shoot(page, 'new-thread-r13/desktop-02-where-menu.png')
          yield* Effect.promise(() => page.locator('[data-where-option="base:release"]').click())
          yield* seeText(page, where, 'New worktree · release')
          yield* session.paths.shoot(page, 'new-thread-r13/desktop-03-new-worktree.png')

          yield* fill(page, '#message-draft', 'Work on the release')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Working in the worktree.')

          const threads = Schema.decodeUnknownSync(Threads)(JSON.parse(yield* notreCli(session.home, ['threads', 'list', '--json'])))
          const thread = threads.threads.find(entry => entry.project === project)
          assert.isDefined(thread, 'the thread records the git folder')
          const workspaces = Schema.decodeUnknownSync(Workspaces)(JSON.parse(yield* notreCli(session.home, ['workspaces', 'list', '--json'])))
          const workspace = workspaces.find(entry => entry.thread === thread?.id)
          assert.isDefined(workspace, 'the thread has its own workspace')
          assert.strictEqual(workspace?.project, project)
          assert.strictEqual(workspace?.base, 'release')
          assert.strictEqual(workspace?.vcs, 'git')
          assert.include(yield* git(project, ['worktree', 'list']), workspace?.path ?? '(none)', 'a fresh worktree of that repository')

          // The pick is remembered for the folder: a new thread there starts in a new worktree again.
          const options = JSON.parse(yield* notreCli(session.home, ['workspaces', 'start-options', '--project', project, '--json']))
          assert.strictEqual(options.mode, 'workspace')
          assert.strictEqual(options.base, 'release')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, git worktree creation, a scripted turn and three CLI reads. Its first load waits out a cold dev server.
      180_000,
    )

    it.effect(
      'the where menu searches, groups and filters the branches, and an existing worktree starts the thread there',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, server, tree } = yield* makeFolders
          const session = yield* openSession(JSON.stringify([{ text: ['Working in the fix worktree.'] }]), {
            devArgs: ['--project', server],
            lastFolder: '',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r17'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/?view=threads', coldLoad)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          const row = '[data-part="start-bar-row"]'
          yield* seeVisible(page, `${row} [data-project-chip]`, 15_000)
          yield* Effect.promise(() => page.locator(`${row} [data-project-chip]`).click())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
          yield* seeVisible(page, `${row} [data-project-chip="${project}"]`, 10_000)

          // Opening puts the caret in the search (Raycast, Linear): three groups, each branch with its last commit.
          const where = `${row} button[data-start-where]`
          yield* Effect.promise(() => page.locator(where).click())
          yield* Effect.promise(() => page.waitForFunction(placed, 'thread-start-where-popup', { timeout: 10_000 }))
          yield* Effect.promise(() => page.waitForFunction(() => document.activeElement?.id === 'thread-start-where-search', undefined, { timeout: 10_000 }))
          yield* seeText(page, '[data-where-group="folder"]', 'In the folder')
          yield* seeText(page, '[data-where-group="workspaces"]', 'Existing worktrees')
          yield* seeText(page, `[data-where-option="workspace:${tree}"]`, 'Notrecode Test · docs: the readme')
          yield* seeText(page, '[data-where-group="bases"]', 'New worktree from')
          yield* seeText(page, '[data-where-option="base:release"]', 'Notrecode Test · docs: the readme')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-where-option="base:origin/main"]').count()), 0, 'Local hides the remote branches')
          yield* session.paths.shoot(page, 'new-thread-r17/desktop-01-where-combobox.png')

          // Remote swaps the local branches for origin's, and the caret stays in the search.
          yield* Effect.promise(() => page.locator('[data-where-refs="remote"]').click())
          yield* seeVisible(page, '[data-where-option="base:origin/main"]', 10_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-where-option="base:release"]').count()), 0)
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id)), 'thread-start-where-search')
          yield* session.paths.shoot(page, 'new-thread-r17/desktop-02-remote.png')
          yield* Effect.promise(() => page.locator('[data-where-refs="local"]').click())

          // Keyboard only: typing narrows the list, Enter picks the first match, the existing worktree.
          yield* Effect.promise(() => page.keyboard.type('fix'))
          yield* seeVisible(page, `[data-where-option="workspace:${tree}"][data-highlighted]`, 10_000)
          yield* session.paths.shoot(page, 'new-thread-r17/desktop-03-search.png')
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* seeVisible(page, `${row} [data-project-chip="${tree}"]`, 10_000)
          yield* seeText(page, where, 'In the folder')

          yield* fill(page, '#message-draft', 'Finish the fix')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Working in the fix worktree.')
          const threads = Schema.decodeUnknownSync(Threads)(JSON.parse(yield* notreCli(session.home, ['threads', 'list', '--json'])))
          assert.deepStrictEqual(
            threads.threads.map(entry => entry.project),
            [tree],
            'the thread works in the existing worktree',
          )
          const workspaces = Schema.decodeUnknownSync(Workspaces)(JSON.parse(yield* notreCli(session.home, ['workspaces', 'list', '--json'])))
          assert.deepStrictEqual(workspaces, [], 'no new worktree was made')

          // The phone's sheet: the same groups, 44 px rows and scope buttons a thumb can hit.
          const phonePage = yield* session.open(phone)
          yield* Effect.promise(() => phonePage.locator('[data-wb-root][data-phone]').waitFor({ timeout: 15_000 }))
          // The phone keeps the folder chip in the start bar under the composer.
          yield* Effect.promise(() => phonePage.locator(`${row} [data-project-chip]`).tap())
          yield* Effect.promise(() => phonePage.locator(`[data-folder-option="pick:${project}"]`).tap())
          yield* Effect.promise(() => phonePage.locator(`${row} button[data-start-where]`).tap())
          yield* seeVisible(phonePage, `[data-where-option="workspace:${tree}"]`, 10_000)
          const scope = yield* Effect.promise(() => phonePage.locator('[data-where-refs="remote"]').boundingBox())
          assert.isAtLeast(scope?.height ?? 0, 40, 'the scope switch is thumb-sized')
          const entry = yield* Effect.promise(() => phonePage.locator('[data-where-option="base:release"]').boundingBox())
          assert.isAtLeast(entry?.height ?? 0, 44, 'a row is a 44 px target')
          yield* session.paths.shoot(phonePage, 'new-thread-r17/phone-01-where-sheet.png')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium at two sizes, a scripted turn and four CLI calls. Its first load waits out a cold dev server.
      180_000,
    )
  })
})
