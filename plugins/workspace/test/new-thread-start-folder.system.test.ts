import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openFolds } from '@notrecode/web-testing/folds'
import { fill, notreCli, openSession, platform, press, seeAttached, seeText, seeVisible } from '@notrecode/web-plugin/testing'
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
          const session = yield* openSession(JSON.stringify(turns), {
            devArgs: ['--project', server],
            lastFolder: '',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          const page = yield* session.openAt(desktop, '/?view=threads', coldLoad)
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
      // Justified: one dev process, Chromium, two scripted turns with tool calls and three CLI calls. Its first load waits out a cold dev server.
      180_000,
    )

    it.effect(
      'on a phone the start bar sits under the composer and its menus are bottom sheets',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { project, server } = yield* makeFolders
          const session = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]), {
            devArgs: ['--project', server],
            lastFolder: '',
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* fs.makeDirectory(path.join(session.paths.artifacts, 'new-thread-r13'), { recursive: true })
          yield* notreCli(session.home, ['projects', 'add', project])
          yield* notreCli(session.home, ['workspaces', 'start-default', 'workspace', '--project', project])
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
      // Justified: one dev process, Chromium and two CLI writes. Its first load waits out a cold dev server.
      180_000,
    )
  })
})
