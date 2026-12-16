import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openFolds } from './fixtures/folds.ts'
import { fill, notreCli, openSession, platform, press, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round 13 (R13-I): the new-thread page says where a thread will work, as t3code's run context and DSH's own
 * workspace do. Under the composer the start bar holds the folder, where it works (in the folder, or a new worktree from
 * a branch) and the machine it runs on. Picking a git folder and New worktree, then sending, starts the thread in a
 * fresh worktree of that repository; the pick is remembered for the folder.
 *
 * Screenshots under `apps/web/artifacts/new-thread-r13/` and `new-thread-r17/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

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

/**
 * A git repository `app` with `main`, a `release` branch, a remote-tracking `origin/main` and a `fix` worktree beside it,
 * next to the server's own folder (no repository).
 */
const makeFolders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-start-r13-' }))
  const project = path.join(parent, 'app')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* git(project, ['init', '-b', 'main'])
  yield* fs.writeFileString(path.join(project, 'README.md'), 'the app\n')
  yield* git(project, ['add', '-A'])
  yield* git(project, ['commit', '--no-verify', '-m', 'docs: the readme'])
  yield* git(project, ['branch', 'release'])
  yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  const tree = path.join(parent, 'app-trees', 'fix')
  yield* git(project, ['worktree', 'add', '-b', 'fix', tree])
  const server = path.join(parent, 'server-root')
  yield* fs.makeDirectory(server, { recursive: true })
  // A thread's worktree goes beside its project: remove it with the folders even when the test fails first.
  yield* Effect.addFinalizer(() => fs.remove(`${project}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))

  return { project, server, tree }
})

const Workspaces = Schema.Array(Schema.Struct({ thread: Schema.String, project: Schema.String, path: Schema.String, base: Schema.String, vcs: Schema.String }))
const Threads = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, project: Schema.NullOr(Schema.String) })) })

/** A start bar menu is placed once the kit wrote its anchor's size on the positioner. */
const placed = (id: string) => {
  const popup = document.getElementById(id)
  return popup !== null && popup.parentElement !== null && popup.parentElement.style.getPropertyValue('--anchor-width') !== ''
}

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
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/?view=threads')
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
      // Justified: one dev process, Chromium, git worktree creation, a scripted turn and three CLI reads.
      120_000,
    )

    it.effect(
      "a plain chat's first file tool asks for a folder, and Pick a folder gives it one without starting over",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, server } = yield* makeFolders
          const turns = [
            { toolCalls: [{ id: 'c1', name: 'fs_read', params: { path: 'README.md' } }] },
            { text: ['I need a folder for that.'] },
            { toolCalls: [{ id: 'c2', name: 'fs_read', params: { path: 'README.md' } }] },
            { text: ['Read the readme.'] },
          ]
          const session = yield* openSession(JSON.stringify(turns), { devArgs: ['--project', server], lastFolder: '' })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/?view=threads')
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeText(page, '[data-part="start-bar-row"]', 'No folder')
          yield* fill(page, '#message-draft', 'What does the readme say?')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'I need a folder for that.')
          const threads = Schema.decodeUnknownSync(Threads)(JSON.parse(yield* notreCli(session.home, ['threads', 'list', '--json'])))
          const thread = threads.threads[0]
          assert.isDefined(thread)
          assert.isNull(thread?.project ?? null, 'a plain chat records no folder, not the server’s own')
          // The tool's answer names the way out: the thread's own folder chip, the page command and the CLI.
          yield* openFolds(page)
          yield* Effect.promise(() => page.locator('[data-part="tool-head"]').first().click())
          yield* seeText(page, '[data-tool-body="fs.read"]', 'Pick a folder for this thread')
          // Pick a folder: the refused row's button opens the thread's folder picker (threads.setProject), and the next
          // turn reads the file there.
          yield* seeVisible(page, '#composer-card [aria-label="Pick a folder for this thread"]', 10_000)
          yield* seeVisible(page, '[data-folder-ask]', 10_000)
          yield* session.paths.shoot(page, 'new-thread-r13/desktop-04-plain-chat-pick-folder.png')
          yield* Effect.promise(() => page.locator('[data-folder-ask]').first().click())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
          yield* seeVisible(page, `#composer-card [data-project-chip="${project}"]`, 10_000)
          const after = Schema.decodeUnknownSync(Threads)(JSON.parse(yield* notreCli(session.home, ['threads', 'list', '--json'])))
          assert.strictEqual(after.threads.find(entry => entry.id === thread?.id)?.project, project, 'the same thread now works in the folder')
          yield* fill(page, '#message-draft', 'Now read it')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Read the readme.')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, two scripted turns with tool calls and three CLI calls.
      120_000,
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
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r17'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/?view=threads')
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
      // Justified: one dev process, Chromium at two sizes, a scripted turn and four CLI calls.
      120_000,
    )

    it.effect(
      'on a phone the start bar sits under the composer and its menus are bottom sheets',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, server } = yield* makeFolders
          const session = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), { devArgs: ['--project', server], lastFolder: '' })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          yield* notreCli(session.home, ['workspaces', 'start-default', 'workspace', '--project', project])
          const page = yield* session.open(phone)
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor({ timeout: 15_000 }))
          const row = '[data-part="start-bar-row"]'
          // The folder chip sits in the start bar under the composer on a phone, beside In the folder and This machine.
          yield* seeVisible(page, `${row} [data-project-chip]`, 10_000)
          yield* session.paths.shoot(page, 'new-thread-r13/phone-01-empty-page.png')
          yield* Effect.promise(() => page.locator(`${row} [data-project-chip]`).tap())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).tap())
          // The remembered pick: this folder's new threads start in a new worktree.
          yield* seeText(page, `${row} button[data-start-where]`, 'New worktree · main')
          yield* Effect.promise(() => page.locator(`${row} button[data-start-where]`).tap())
          yield* seeVisible(page, '[data-where-option="mode:folder"]', 10_000)
          const box = yield* Effect.promise(() => page.locator('#thread-start-where-popup').boundingBox())
          assert.isNotNull(box)
          assert.strictEqual(Math.round((box?.x ?? -1) + (box?.width ?? 0)), phone.width, 'the sheet spans the phone’s width')
          const target = yield* Effect.promise(() => page.locator('[data-where-option="mode:folder"]').boundingBox())
          assert.isAtLeast(target?.height ?? 0, 44, 'a row is a 44 px target')
          yield* session.paths.shoot(page, 'new-thread-r13/phone-02-where-sheet.png')
          yield* Effect.promise(() => page.locator('[data-where-option="mode:folder"]').tap())
          yield* seeText(page, `${row} button[data-start-where]`, 'In the folder')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium and two CLI writes.
      90_000,
    )
  })
})
