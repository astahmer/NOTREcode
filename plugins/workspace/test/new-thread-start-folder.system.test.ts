import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openFolds } from '@notrecode/web-testing/folds'
import { fill, liveTimeout, openLiveSession, platform, press, seeAttached, seeText, seeVisible } from '@notrecode/web-plugin/testing'
import { coldLoad, desktop, makeFolders, phone, Threads } from './new-thread-folders.ts'

/** The new-thread page's folder pick: a plain chat's first file tool asks for one, and a phone picks it in a sheet. */

describe('web: where a new thread works', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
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
          const session = yield* openLiveSession(JSON.stringify(turns), {
            devArgs: ['--project', server],
            lastFolder: '',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* session.invoke('projects.add', { path: project })
          const page = yield* session.openAt(desktop, '/?view=threads', coldLoad)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeText(page, '[data-part="start-bar-row"]', 'No folder')
          yield* fill(page, '#message-draft', 'What does the readme say?')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'I need a folder for that.')
          const threads = Schema.decodeUnknownSync(Threads)(yield* session.invoke('threads.list', {}))
          const thread = threads.threads[0]
          assert.isDefined(thread)
          assert.isNull(thread?.project ?? null, 'a plain chat records no folder, not the server’s own')
          // The tool's answer names the way out: the thread's own folder chip, the page command and the CLI.
          yield* openFolds(page)
          yield* Effect.promise(() => page.locator('[data-part="tool-head"]').first().click())
          yield* seeText(page, '[data-tool-body="fs.read"]', 'Pick a folder for this thread')
          // Pick a folder: the refused row's button opens the thread's folder picker (threads.setProject), and the next
          // turn reads the file there.
          const picker = '#composer-card [aria-label="Pick a folder for this thread"]'
          yield* seeVisible(page, picker, 10_000).pipe(
            // PFB1: distinguish a missing chip from one folded into More actions. A menu entry
            // never satisfies the inline visibility assertion, even when it works.
            Effect.tapCause(() =>
              Effect.tryPromise(async () => {
                const state = await page.evaluate(selector => {
                  const card = document.querySelector('#composer-card')
                  const chip = card?.querySelector('[data-project-chip]')
                  return {
                    viewport: window.innerWidth,
                    composer: card?.clientWidth,
                    matches: document.querySelectorAll(selector).length,
                    chip: chip?.tagName ?? 'absent',
                    visible: chip?.checkVisibility({ visibilityProperty: true }) ?? false,
                  }
                }, picker)
                const more = page.locator('#composer-card [aria-label="More actions"]')
                const menu = page.locator('[data-composer-more]:visible')
                if (!(await menu.isVisible()) && (await more.isVisible())) {
                  await more.evaluateAll(buttons => {
                    if (buttons[0] instanceof HTMLButtonElement) buttons[0].click()
                  })
                }
                const folder = menu.locator('[data-more-entry="page:folder"]')
                return { ...state, menuOpen: await menu.isVisible(), folderInMenu: await folder.isVisible() }
              }).pipe(
                Effect.matchEffect({
                  onFailure: error => Effect.logError('Folder picker inspection failed', error),
                  onSuccess: state => Effect.logError('Folder picker visibility', state),
                }),
              ),
            ),
          )
          yield* seeVisible(page, '[data-folder-ask]', 10_000)
          yield* session.paths.shoot(page, 'new-thread-r13/desktop-04-plain-chat-pick-folder.png')
          yield* Effect.promise(() => page.locator('[data-folder-ask]').first().click())
          yield* Effect.promise(() => page.locator(`[data-folder-option="pick:${project}"]`).click())
          yield* seeVisible(page, `#composer-card [data-project-chip="${project}"]`, 10_000)
          const after = Schema.decodeUnknownSync(Threads)(yield* session.invoke('threads.list', {}))
          assert.strictEqual(after.threads.find(entry => entry.id === thread?.id)?.project, project, 'the same thread now works in the folder')
          yield* fill(page, '#message-draft', 'Now read it')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Read the readme.')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'on a phone the start bar picks the folder and where the thread runs, by taps',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, server } = yield* makeFolders
          const session = yield* openLiveSession(JSON.stringify([{ text: ['Hi.'] }]), {
            devArgs: ['--project', server],
            lastFolder: '',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* session.invoke('projects.add', { path: project })
          yield* session.invoke('workspaces.startDefault', { project, mode: 'workspace' })
          const page = yield* session.open(phone, coldLoad)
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
          yield* session.paths.shoot(page, 'new-thread-r13/phone-02-where-sheet.png')
          yield* Effect.promise(() => page.locator('[data-where-option="mode:folder"]').tap())
          yield* seeText(page, `${row} button[data-start-where]`, 'In the folder')
          assert.deepStrictEqual(session.pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
