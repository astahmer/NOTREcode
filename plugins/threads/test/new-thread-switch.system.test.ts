import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, notreCli, openSession, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

const artifacts = `${import.meta.dirname}/../artifacts`

/**
 * The first message of a new thread switches to the thread at once: `threads.create` does no workspace work, and the
 * first turn's `agent.run` provisions the workspace inside the thread, so the setup wait (a gate file the test releases
 * only after it saw the thread view) never holds the switch.
 *
 * Screenshots under `plugins/threads/artifacts/new-thread-switch/` (desktop and phone) with `NOTRECODE_SCREENSHOTS=1`.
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

const Workspaces = Schema.Array(Schema.Struct({ thread: Schema.String, project: Schema.String, path: Schema.String, base: Schema.String, vcs: Schema.String }))

/** A git repository `app` with one commit and a workspace recipe whose setup waits on the gate file beside it. */
const makeFolders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-switch-' }))
  const project = path.join(parent, 'app')
  const gate = path.join(parent, 'gate')
  yield* fs.makeDirectory(path.join(project, '.notrecode'), { recursive: true })
  yield* git(project, ['init', '-b', 'main'])
  yield* fs.writeFileString(path.join(project, 'README.md'), 'the app\n')
  yield* fs.writeFileString(path.join(project, '.notrecode', 'workspace.json'), JSON.stringify({ setup: [`until [ -f '${gate}' ]; do sleep 0.05; done`] }))
  yield* git(project, ['add', '-A'])
  yield* git(project, ['commit', '--no-verify', '-m', 'docs: the readme'])
  yield* git(project, ['branch', 'release'])
  // A failed assertion before the gate is written must still end the setup command's wait.
  yield* Effect.addFinalizer(() => fs.writeFileString(gate, 'open\n').pipe(Effect.ignore))
  // A thread's worktree goes beside its project: remove it with the folders even when the test fails first.
  yield* Effect.addFinalizer(() => fs.remove(`${project}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))

  return { project, gate }
})

/** A start bar menu is placed once the kit wrote its anchor's size on the positioner. */
const placed = (id: string) => {
  const popup = document.getElementById(id)
  return popup !== null && popup.parentElement !== null && popup.parentElement.style.getPropertyValue('--anchor-width') !== ''
}

describe('web: a new thread switches at once while its workspace is set up', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the first message switches to the thread while its workspace is set up, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, gate } = yield* makeFolders
          const session = yield* openSession(JSON.stringify([{ text: ['Set up and answering.'] }, { text: ['Phone answer.'] }]), {
            devArgs: ['--project', project],
            env: { NOTRECODE_TRUST_ALL: '1' },
            lastFolder: '',
            artifacts,
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-switch'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          yield* notreCli(session.home, ['config', 'set', 'workspace.autoWorkspace', 'true'])

          const row = '[data-part="start-bar-row"]'
          const passes = [
            { viewport: desktop, written: 'Hello from the desktop.', answer: 'Set up and answering.' },
            { viewport: phone, written: 'Hello from the phone.', answer: 'Phone answer.' },
          ] as const
          for (const pass of passes) {
            yield* fs.remove(gate, { force: true }).pipe(Effect.ignore)
            const page = yield* session.open(pass.viewport)
            if (pass.viewport.touch === true) {
              // A phone keeps the folder chip in the start bar, beside the Where button its pick fills.
              yield* Effect.promise(() => page.locator(`${row} [data-project-chip]`).tap())
              yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).tap())
              yield* seeVisible(page, `${row} button[data-start-where]`, 15_000)
            } else {
              yield* seeVisible(page, `${row} [data-project-chip]`, 15_000)
              yield* Effect.promise(() => page.locator(`${row} [data-project-chip]`).click())
              yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
              yield* seeVisible(page, `${row} [data-project-chip="${project}"]`, 10_000)
            }

            yield* fill(page, '#message-draft', pass.written)
            yield* press(page, '#message-draft', 'Enter')
            // The gate is closed: the workspace setup is still running, yet the thread view is already open.
            yield* Effect.promise(() => page.waitForURL(/[?&]thread=/, { timeout: 10_000 }))
            yield* seeText(page, '#messages', pass.written)
            assert.strictEqual(yield* Effect.promise(() => page.locator(row).count()), 0, 'the thread view replaced the start page')
            yield* session.paths.shoot(page, `new-thread-switch/${pass.viewport.name}-01-setting-up.png`)

            // Releasing the gate lets setup finish and the turn answer in the thread.
            yield* fs.writeFileString(gate, 'open\n')
            yield* seeText(page, '#messages', pass.answer)
            const threadId = new URL(yield* Effect.sync(() => page.url())).searchParams.get('thread') ?? ''
            assert.notStrictEqual(threadId, '')
            const workspaces = Schema.decodeUnknownSync(Workspaces)(JSON.parse(yield* notreCli(session.home, ['workspaces', 'list', '--json'])))
            const workspace = workspaces.find(entry => entry.thread === threadId)
            assert.isDefined(workspace, 'the thread has its workspace once its first turn ran')
            assert.strictEqual(workspace?.project, project)
            assert.strictEqual(workspace?.vcs, 'git')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium at two sizes, a real git worktree per viewport with a gate wait and four CLI calls.
      180_000,
    )

    it.effect(
      'starting a thread in a new worktree switches to the thread while the worktree is set up',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, gate } = yield* makeFolders
          const session = yield* openSession(JSON.stringify([{ text: ['Worktree ready.'] }]), {
            devArgs: ['--project', project],
            env: { NOTRECODE_TRUST_ALL: '1' },
            lastFolder: '',
            artifacts,
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-switch'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])

          const row = '[data-part="start-bar-row"]'
          const page = yield* session.open(desktop)
          yield* seeVisible(page, `${row} [data-project-chip]`, 15_000)
          yield* Effect.promise(() => page.locator(`${row} [data-project-chip]`).click())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
          yield* seeVisible(page, `${row} [data-project-chip="${project}"]`, 10_000)

          // Where: a new worktree from the release branch.
          const where = `${row} button[data-start-where]`
          yield* seeVisible(page, where, 10_000)
          yield* Effect.promise(() => page.locator(where).click())
          yield* Effect.promise(() => page.waitForFunction(placed, 'thread-start-where-popup', { timeout: 10_000 }))
          yield* seeVisible(page, '[data-where-option="base:release"]', 10_000)
          yield* Effect.promise(() => page.locator('[data-where-option="base:release"]').click())
          yield* seeText(page, where, 'New worktree · release')

          yield* fill(page, '#message-draft', 'Work on the release')
          yield* press(page, '#message-draft', 'Enter')
          // The gate is closed: the worktree setup is still running, yet the thread view is already open.
          yield* Effect.promise(() => page.waitForURL(/[?&]thread=/, { timeout: 10_000 }))
          yield* seeText(page, '#messages', 'Work on the release')
          assert.strictEqual(yield* Effect.promise(() => page.locator(row).count()), 0, 'the thread view replaced the start page')
          yield* session.paths.shoot(page, 'new-thread-switch/desktop-02-new-worktree.png')

          // Releasing the gate lets setup finish and the turn answer in the thread.
          yield* fs.writeFileString(gate, 'open\n')
          yield* seeText(page, '#messages', 'Worktree ready.')
          const threadId = new URL(yield* Effect.sync(() => page.url())).searchParams.get('thread') ?? ''
          assert.notStrictEqual(threadId, '')
          const workspaces = Schema.decodeUnknownSync(Workspaces)(JSON.parse(yield* notreCli(session.home, ['workspaces', 'list', '--json'])))
          const workspace = workspaces.find(entry => entry.thread === threadId)
          assert.isDefined(workspace, 'the thread has its worktree once its first turn ran')
          assert.strictEqual(workspace?.project, project)
          assert.strictEqual(workspace?.base, 'release')
          assert.strictEqual(workspace?.vcs, 'git')
          assert.include(yield* git(project, ['worktree', 'list']), workspace?.path ?? '(none)', 'a fresh worktree of that repository')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, a real git worktree with a gate wait and two CLI calls.
      120_000,
    )
  })
})
